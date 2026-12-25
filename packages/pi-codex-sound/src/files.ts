import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

const HOST = /^sdmnt[a-z0-9]+\.oaiusercontent\.com$/;
const NAME = /^(?:sound|music)-\d{1,3}(?:\.\d{1,2})?s-[a-f0-9]{12}\.(wav|dat|latents)$/;
const LIMITS = { wav: 116_000_000, state: 10 * 1024 * 1024 };

export interface SoundFile { kind: "wav" | "state"; name: string; size: number; url: string }

/** Raised with a message that is safe to show. Other errors can contain signed URLs. */
export class FileError extends Error {}

/** Yields body chunks, stops at the limit and releases the connection when the consumer stops early. */
export async function* readBounded(response: Response, limit: number): AsyncGenerator<Uint8Array> {
  if (!response.body) throw new Error("Missing body");
  const reader = response.body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      total += value.byteLength;
      if (total > limit) throw new Error("Response too large");
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function parseFile(block: Record<string, unknown>): SoundFile | undefined {
  if (block.type !== "resource_link") return undefined;
  const { name, size } = block;
  const url = (block._meta as Record<string, unknown> | undefined)?.["openai/downloadUrl"];
  const extension = typeof name === "string" ? NAME.exec(name)?.[1] : undefined;
  const kind = extension === "wav" ? "wav" : "state";
  if (!extension || typeof url !== "string" || !URL.canParse(url)
    || !Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > LIMITS[kind]) {
    throw new FileError("Sound returned an unexpected file description.");
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || !HOST.test(parsed.host)) {
    throw new FileError("Sound returned an unexpected download host.");
  }
  return { kind, name: name as string, size: size as number, url };
}

async function digest(path: string, size: number): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size !== size) throw new Error("Unexpected file");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ end: size, autoClose: false })) hash.update(chunk);
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

/** Publishes a complete file without replacing an existing path. */
async function publish(partial: string, path: string, size: number): Promise<void> {
  try {
    await link(partial, path).catch(error => {
      if (error.code === "EEXIST") throw error;
      // Some file systems do not support hard links.
      return copyFile(partial, path, constants.COPYFILE_EXCL);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const info = await lstat(path).catch(() => undefined);
    if (!info?.isFile() || info.size !== size ||
      await digest(path, size).catch(() => undefined) !== await digest(partial, size)) {
      throw new FileError(`A different file already exists at ${path}. Move it, then try again.`);
    }
  }
}

/** Saves one file. Accepts an identical existing file and never replaces a different one. */
export async function saveFile(file: SoundFile, directory: string, signal: AbortSignal): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, file.name);
  const partial = join(directory, `.${file.name}.${randomUUID()}.part`);
  try {
    const response = await fetch(file.url, { redirect: "error", signal });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw new FileError(`Download failed (HTTP ${response.status}).`);
    }
    const handle = await open(partial, "wx", 0o600);
    let written = 0;
    try {
      for await (const chunk of readBounded(response, file.size)) {
        await handle.writeFile(chunk);
        written += chunk.byteLength;
      }
    } finally {
      await handle.close();
    }
    if (written !== file.size) throw new FileError("Download was incomplete.");
    await publish(partial, path, written);
    return path;
  } catch (error) {
    throw error instanceof FileError ? error : new FileError("Download failed or stopped.");
  } finally {
    await rm(partial, { force: true }).catch(() => undefined);
  }
}
