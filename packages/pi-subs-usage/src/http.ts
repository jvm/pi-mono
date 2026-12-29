import { ENDPOINTS, type UsageRequest } from "./auth.js";
import { object } from "./parse.js";
import { UsageError } from "./types.js";

export const MAX_RESPONSE_BYTES = 512 * 1024;
export const REQUEST_TIMEOUT_MS = 10_000;
export const CODEX_RESETS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
export const ZAI_RESETS_URLS = {
  zai: "https://api.z.ai/api/biz/customer-package-reset/list?targetType=PERSONAL",
  "zai-coding-cn": "https://open.bigmodel.cn/api/biz/customer-package-reset/list?targetType=PERSONAL",
} as const;

/** Bound even a host auth resolver that does not accept cancellation. Late results are discarded. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new UsageError("request failed"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function fetchUsageJson(
  request: UsageRequest,
  signal: AbortSignal,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<unknown> {
  if (request.url !== ENDPOINTS[request.provider]) throw new UsageError("custom endpoint unsupported");
  if (request.provider === "radius") return fetchRadiusMembership(request, signal, fetcher);
  return getJson(request.url, request.headers, signal, fetcher);
}

/**
 * Radius reports one organization membership whose seats can belong to other
 * members. The identity read says who the caller is and which organization to
 * read. Both use the resolved Pi bearer and share the poll's abort deadline.
 */
async function fetchRadiusMembership(
  request: UsageRequest,
  signal: AbortSignal,
  fetcher: typeof fetch,
): Promise<unknown> {
  const context = await getJson(request.url, request.headers, signal, fetcher);
  const id = object(object(context).organization).id;
  // The ID becomes part of a URL, so reject anything that could change the path.
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new UsageError("invalid quota data");
  const url = new URL(`/v1/organizations/${id}/billing/membership`, request.url).href;
  return { membership: await getJson(url, request.headers, signal, fetcher), context };
}

export async function fetchResetCredits(request: UsageRequest, signal: AbortSignal): Promise<unknown> {
  if (request.url !== ENDPOINTS[request.provider]) throw new UsageError("custom endpoint unsupported");
  if (request.provider === "openai-codex") {
    return getJson(CODEX_RESETS_URL, request.headers, signal, globalThis.fetch);
  }
  if (request.provider === "zai" || request.provider === "zai-coding-cn") {
    // The regional inventory API takes the bare plan key, not the quota route's Bearer prefix.
    const key = /^Bearer (\S+)$/.exec(request.headers.Authorization)?.[1];
    if (!key) throw new UsageError("auth required");
    return getJson(ZAI_RESETS_URLS[request.provider], { Accept: "application/json", Authorization: key }, signal, globalThis.fetch);
  }
  throw new UsageError("custom endpoint unsupported");
}

async function getJson(url: string, headers: UsageRequest["headers"], signal: AbortSignal, fetcher: typeof fetch): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetcher(url, {
    method: "GET", headers, redirect: "error", cache: "no-store", signal,
  });
  const cancel = async () => { await response.body?.cancel().catch(() => undefined); };
  if (!response.ok) {
    await cancel();
    if (response.status === 401 || response.status === 403) throw new UsageError("access denied");
    if (response.status === 429) throw new UsageError("rate limited");
    throw new UsageError("request failed");
  }
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body) {
    await cancel();
    throw new UsageError("invalid quota data");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await abortable(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new UsageError("invalid quota data");
      chunks.push(value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new UsageError("invalid quota data");
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
