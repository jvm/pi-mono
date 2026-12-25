import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readBounded } from "./files.js";

const ENDPOINT = "https://chatgpt.com/backend-api/ps/mcp";
const PROVIDER = "openai-codex";
const LOGIN = `Run /login ${PROVIDER} with a paid ChatGPT plan.`;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/** The hosted server also exposes the account's other apps. Never call a name outside this list. */
export type SoundTool = "sound.generate_audio" | "sound.get_audio_result" | "sound.list_generations";
const ALLOWED: ReadonlySet<string> = new Set<SoundTool>([
  "sound.generate_audio", "sound.get_audio_result", "sound.list_generations",
]);

export interface SoundAuth { token: string; accountId: string }
export interface ToolReply { content: Record<string, unknown>[]; structured: unknown; isError: boolean }

/** The server did not accept the request, so no generation started. */
export class RejectedError extends Error {}

export async function resolveAuth(registry: ExtensionContext["modelRegistry"]): Promise<SoundAuth> {
  const resolved = await registry.getProviderAuth(PROVIDER).catch(() => {
    throw new RejectedError(`ChatGPT authentication failed. ${LOGIN}`);
  });
  const token = resolved?.auth.apiKey;
  if (!token || resolved.source !== "OAuth") throw new RejectedError(`Sound needs a ChatGPT login. ${LOGIN}`);
  const header = Object.entries(resolved.auth.headers ?? {})
    .find(([name]) => name.toLowerCase() === "chatgpt-account-id")?.[1];
  const accountId = header ?? accountFromToken(token);
  if (typeof accountId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(accountId)) {
    throw new RejectedError(`Cannot identify the ChatGPT account. ${LOGIN}`);
  }
  return { token, accountId };
}

function accountFromToken(token: string): unknown {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  } catch {
    return undefined;
  }
}

function statusMessage(status: number): string {
  if (status === 401) return `ChatGPT rejected the login. ${LOGIN}`;
  if (status === 403) return "ChatGPT denied access to Sound. Check your plan and workspace policy.";
  if (status === 429) return "Sound usage or rate limit reached.";
  return `Sound rejected the request (HTTP ${status}).`;
}

/** Sends one request. Never retries: a lost reply can still be a running generation. */
export async function callSound(auth: SoundAuth, name: SoundTool, args: Record<string, unknown>,
  signal: AbortSignal): Promise<ToolReply> {
  if (!ALLOWED.has(name)) throw new RejectedError("Unsupported Sound tool.");
  signal.throwIfAborted();
  const response = await fetch(ENDPOINT, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      authorization: `Bearer ${auth.token}`,
      "chatgpt-account-id": auth.accountId,
      originator: "pi",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    // A gateway error can hide an accepted request.
    if (response.status >= 500 || response.status === 408) throw new Error(`HTTP ${response.status}`);
    throw new RejectedError(statusMessage(response.status));
  }
  const sse = response.headers.get("content-type")?.includes("text/event-stream") ?? false;
  const message = await readReply(response, sse);
  if (message.error) {
    // Internal and gateway errors can occur after the tool has started.
    const { code } = message.error as { code?: unknown };
    if (code === -32600 || code === -32601 || code === -32602) {
      throw new RejectedError("Sound rejected the request. The service or its tools may have changed.");
    }
    throw new Error("Unknown Sound outcome");
  }
  const result = message.result as Record<string, unknown> | undefined;
  if (!result || !Array.isArray(result.content)) throw new Error("Malformed reply");
  return {
    content: result.content.filter(block => block && typeof block === "object"),
    structured: result.structuredContent,
    isError: result.isError === true,
  };
}

async function readReply(response: Response, sse: boolean): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of readBounded(response, MAX_RESPONSE_BYTES)) {
    buffer += decoder.decode(chunk, { stream: true });
    if (!sse) continue;
    // The stream can carry progress events first and can stay open after the reply.
    const events = buffer.split(/\r?\n\r?\n/);
    buffer = events.pop()!;
    for (const event of events) {
      const message = parseEvent(event);
      if (message?.id === 1) return message;
    }
  }
  buffer += decoder.decode();
  const last = sse ? parseEvent(buffer) : JSON.parse(buffer);
  if (last?.id !== 1) throw new Error("Missing reply");
  return last;
}

function parseEvent(event: string): Record<string, unknown> | undefined {
  const data = event.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5)).join("\n");
  return data.trim() ? JSON.parse(data) : undefined;
}
