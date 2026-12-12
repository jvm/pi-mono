import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const MiB = 1024 ** 2;
const formats: Record<string, string> = {
  ".mp4": "mov", ".m4a": "mov", ".wav": "wav", ".mp3": "mp3", ".ogg": "ogg", ".webm": "matroska",
};

export interface Metadata {
  duration_seconds: number;
  has_audio: boolean;
  width?: number;
  height?: number;
  source_fps?: number;
}

export async function snapshot(cwd: string, path: string, signal: AbortSignal) {
  const root = await realpath(cwd);
  const file = await realpath(resolve(root, path));
  const name = relative(root, file);
  const extension = extname(file).toLowerCase();
  const format = formats[extension];
  if (!format || isAbsolute(name) || name.startsWith("..") || /[\p{Cc}\p{Cf}]/u.test(name)) {
    throw new Error("Unsupported recording");
  }
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size > 64 * MiB) throw new Error("Invalid size");
    bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("Recording changed");
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const dir = await mkdtemp(join(tmpdir(), "pi-media-"));
  const dispose = () => rm(dir, { recursive: true, force: true });
  try {
    const input = join(dir, `clip${extension}`);
    await writeFile(input, bytes, { mode: 0o600, signal });
    const source = ["-protocol_whitelist", "file", "-f", format, "-i", input];
    async function decode(program: "ffprobe" | "ffmpeg", args: string[], maxBuffer: number) {
      for (const prefix of ["/usr/bin", "/opt/homebrew/bin", "/usr/local/bin"]) {
        try {
          const result = await run(join(prefix, program), ["-v", "error", ...args], {
            cwd: dir, env: { LC_ALL: "C" }, signal, encoding: "buffer", timeout: 15_000,
            killSignal: "SIGKILL", maxBuffer,
          });
          return result.stdout;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      throw new Error("FFmpeg unavailable");
    }
    const probe = JSON.parse((await decode("ffprobe", [
      ...source, "-show_entries", "format=duration:stream=codec_type,width,height,avg_frame_rate",
      "-of", "json",
    ], 64 * 1024)).toString());
    const duration = Number(probe.format.duration);
    const video = probe.streams.find((s: { codec_type: string }) => s.codec_type === "video");
    const hasAudio = probe.streams.some((s: { codec_type: string }) => s.codec_type === "audio");
    if (!(duration > 0 && duration <= (video ? 600 : 1200)) || (!video && !hasAudio)) throw new Error("Invalid recording");
    const metadata: Metadata = { duration_seconds: duration, has_audio: hasAudio };
    if (video) {
      const [n, d] = video.avg_frame_rate.split("/").map(Number);
      if (!(n / d > 0 && n / d <= 240 && video.width > 0 && video.height > 0 &&
        video.width * video.height <= 4096 * 2160)) throw new Error("Unsupported video");
      metadata.width = video.width;
      metadata.height = video.height;
      metadata.source_fps = n / d;
    }
    async function extract(start: number, output: string[], limit: number, mime: string) {
      const data = await decode("ffmpeg", [
        "-nostdin", "-threads", "1", "-noautorotate", "-ss", String(start), ...source, ...output, "pipe:1",
      ], limit);
      if (!data.length) throw new Error("No samples");
      return `data:${mime};base64,${data.toString("base64")}`;
    }
    return {
      name, bytes, extension, metadata, dispose,
      audio: (start = 0, seconds?: number) => decode("ffmpeg", [
        "-nostdin", "-threads", "1", "-ss", String(start), ...source, "-map", "0:a:0",
        ...(seconds == null ? [] : ["-t", String(seconds)]),
        "-vn", "-ac", "1", "-ar", "24000", "-f", "s16le", "pipe:1",
      ], 60 * MiB),
      frame: (start: number, filter: string) => extract(start, [
        "-map", "0:v:0", "-frames:v", "1", "-an", "-vf", filter, "-c:v", "mjpeg", "-f", "image2pipe",
      ], MiB, "image/jpeg"),
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export type Clip = Awaited<ReturnType<typeof snapshot>>;
