import { AsyncLocalStorage } from "node:async_hooks";
import { DEFAULT_TIMEOUT_MS, MAX_RESPONSE_BYTES } from "./limits.js";
import { normalizeUrlInput } from "./urls.js";
import { redactText } from "./output.js";
import { AdmissionError, coordinate, requestScope } from "./coordinator.js";

const MAX_CHARS = 50_000;
const MAX_LINES = 2_000;

/** Only operational transport failures may become per-query failure data. */
export class ProviderRequestError extends Error {
  constructor(message: string, readonly reason?: string, readonly retryAfterMs?: number) { super(message); }
}

// Keep policy local to the originating tool, including concurrent sessions.
export const dispatchPolicy = new AsyncLocalStorage<{ scope: string; authorize: () => void; diagnostic?: (data: object) => void }>();

export function diagnostic(data: object) {
  try { dispatchPolicy.getStore()?.diagnostic?.(data); } catch { /* optional observer */ }
}

function retryDelay(headers: Headers) {
  const retry = headers.get("retry-after");
  if (!retry) return;
  const ms = /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
  return Number.isFinite(ms) ? Math.min(86_400_000, Math.max(0, Math.ceil(ms))) : undefined;
}

async function failure(res: Response) {
  // Classify only; never interpolate provider error bodies or headers into errors.
  const body = await readBoundedText(res, 16384).catch(() => "");
  const reason = /unsafe_content|prompt_injection|unsafe_page/i.test(body) ? "unsafe_content"
    : res.status === 403 || res.status === 451 ? "policy"
    : /no_relevant_content/i.test(body) ? "no_relevant_content"
    : /page_not_found/i.test(body) ? "page_not_found"
    : /unsupported|not_supported/i.test(body) ? "unsupported"
    : /page_unavailable/i.test(body) ? "page_unavailable"
    : /no_match/i.test(body) ? "no_match"
    : /lockdown_cache_miss|no_cached_data/i.test(body) ? "cache_miss"
    : res.status === 402 || /insufficient.credits|credit.balance/i.test(body) ? "credits"
    : /daily|per.day/i.test(body) ? "daily_quota"
    : /quota/i.test(body) ? "quota"
    : res.status === 429 ? "throttled"
    : res.status === 401 ? "authentication" : res.status >= 500 ? "unavailable" : undefined;
  return new ProviderRequestError(`Provider request failed (HTTP ${res.status}).`, reason, retryDelay(res.headers));
}

export function pageFailure(url: string, error: unknown) {
  if (!(error instanceof ProviderRequestError)) throw error;
  return { url, requestedUrl: url, error: error.message, details: { reason: error.reason, retryAfterMs: error.retryAfterMs } };
}

export function truncateText(text: string, maxChars = MAX_CHARS): string {
  const lines = text.split(/\r?\n/);
  const lineLimited = lines.length > MAX_LINES ? lines.slice(0, MAX_LINES).join("\n") + "\n[truncated: line limit]" : text;
  return lineLimited.length > maxChars ? lineLimited.slice(0, maxChars) + "\n[truncated: size limit]" : lineLimited;
}

async function withResponseTimeout<T>(url: string, init: RequestInit & { timeoutMs?: number },
  consume: (res: Response) => Promise<T>, dispatched: () => void): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = init.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const { timeoutMs: _timeoutMs, ...rest } = init;
  try {
    signal.throwIfAborted();
    // All destinations are fixed provider endpoints. Never forward API keys,
    // query bodies, or URLs through a provider-controlled redirect.
    const authorize = dispatchPolicy.getStore()?.authorize;
    return await coordinate(requestScope(url, rest.headers), signal, async cooldown => {
      authorize?.();
      let response: Response;
      dispatched();
      try { response = await fetch(url, { ...rest, signal, redirect: "error" }); }
      catch (error) {
        if (signal.aborted) throw error;
        // Redirect/policy failures must not be presented as a completed search.
        if (error instanceof TypeError && !/redirect/i.test(String(error.cause ?? error.message))) {
          throw new ProviderRequestError("Provider network request failed.", "unavailable");
        }
        throw error;
      }
      if (response.status === 429) cooldown(retryDelay(response.headers) ?? 0);
      const result = await consume(response);
      signal.throwIfAborted();
      return result;
    });
  } catch (error) {
    if (init.signal?.aborted) {
      if (init.signal.reason?.name === "TimeoutError") throw new ProviderRequestError("Query deadline exceeded.","timeout");
      throw new Error("Web tool cancelled.");
    }
    if (controller.signal.aborted) throw new ProviderRequestError(`Request timed out after ${timeoutMs}ms`, "timeout");
    if (error instanceof AdmissionError) throw new ProviderRequestError(error.message);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function requestJson<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}, observe?: (headers: Headers) => void): Promise<T> {
  const { text, headers } = await requestText(url, init);
  observe?.(headers);
  if (!text) return undefined as T;
  try {
    const data = JSON.parse(text);
    const costDollars = data?.costDollars?.total;
    const credits = data?.creditsUsed ?? data?.data?.creditsUsed ?? data?.data?.metadata?.creditsUsed;
    const tokens = data?.usage?.total_tokens ?? data?.usage?.totalTokens;
    if ([costDollars, credits, tokens].some(Number.isFinite)) diagnostic({ origin: new URL(url).origin,
      ...Object.fromEntries(Object.entries({costDollars, credits, tokens}).filter(([,n]) => Number.isFinite(n) && n >= 0)) });
    return data as T;
  }
  catch { throw new Error("Provider returned invalid JSON."); }
}

/** Keep both text and JSON deadlines active until the bounded body is consumed. */
export async function requestText(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<{ text: string; headers: Headers }> {
  const start = performance.now();
  let status: number | undefined, bytes = 0, dispatched = false;
  try {
    return await withResponseTimeout(url, init, async res => {
      status = res.status;
      if (!res.ok) throw await failure(res);
      const text = await readBoundedText(res);
      bytes = Buffer.byteLength(text);
      return { text, headers: res.headers };
    }, () => { dispatched = true; });
  } finally {
    if (dispatched) diagnostic({ origin: new URL(url).origin, status, bytes, durationMs: Math.round(performance.now()-start) });
  }
}

async function readBoundedText(res: Response, maxBytes = MAX_RESPONSE_BYTES): Promise<string> {
  const tooLarge = () => new Error(`Provider response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let bytes = 0;
  try {
    while (true) {
      // Reading a response can fail after fetch has already returned headers.
      // Classify only the body read, not size checks, decoding or JSON parsing.
      // withResponseTimeout still gives caller cancellation/deadlines precedence.
      const { done, value } = await reader.read().catch(() => {
        throw new ProviderRequestError("Provider response body could not be read.");
      });
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw tooLarge();
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function asSnippet(value: unknown, secrets: readonly string[] = []): string | undefined {
  const text = asText(value);
  return text ? redactText(text, secrets).slice(0, 1000) : undefined;
}

export function asText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (Array.isArray(value)) return value.filter(Boolean).map((item) => typeof item === "string" ? item : JSON.stringify(item)).join("\n") || undefined;
  if (typeof value === "string") return value || undefined;
  return JSON.stringify(value);
}

export function withoutContent(value: any): Record<string, unknown> {
  const { text: _text, content: _content, markdown: _markdown, html: _html, summary: _summary, highlights: _highlights, ...metadata } = value ?? {};
  return metadata;
}

export function normalizeUrls(input: { url?: string; urls?: string[] }, maxCount?: number): string[] {
  return normalizeUrlInput(input, maxCount);
}

export async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
