import { createHmac, randomBytes } from "node:crypto";
import { fetchCache, type CachedPage } from "./cache.js";
import { DEFAULT_FETCH_LIMIT, MAX_FETCH_LINKS, MAX_LIMIT, MAX_OFFSET, MAX_URL_LENGTH, MULTI_FETCH_LIMIT, MAX_FIND_TERM, MAX_FIND_MATCHES, FIND_CONTEXT } from "./limits.js";
import { publicPageError, redactOutput, redactText } from "./output.js";
import { checkOptions, fetchOptions } from "./options.js";
import { validateSnapshot } from "./search.js";
import { focused, sourceId } from "./evidence.js";
import { safePrefix } from "./limits.js";
import { createFetchProvider } from "./providers/index.js";
import { exaFetchMaxAgeHours } from "./providers/exa-contract.js";
import { mapFetchResults } from "./providers/fallback.js";
import type { FetchProviderName, WebFetchResult, WebKitConfig } from "./types.js";
import { canonicalWebUrl, normalizeWebUrl } from "./urls.js";
import { parseInteger } from "./validation.js";
import { shareFetch } from "./coordinator.js";
import { dispatchPolicy, pageFailure, ProviderRequestError } from "./http.js";

export type FetchProgressEvent = { status: "current" | "done" | "error"; url: string; note?: string; error?: string };

// Cache identities are process-local, not password verifiers. A random HMAC
// key keeps account fingerprints stable only for this in-memory cache and
// prevents offline guessing from an accidentally disclosed fingerprint.
const cacheScopeKey = randomBytes(32);

function validateFetch(provider: FetchProviderName, p: Record<string,any>, urls: string[], config: WebKitConfig) {
  checkOptions(fetchOptions(provider),p);
  if ("validators" in p || "urlSignals" in p) throw new Error("Internal fetch options are not supported.");
  if (p.maxAgeMs != null && (p.ttl != null || p.maxAge != null || p.maxAgeHours != null))
    throw new Error("Use maxAgeMs or one provider freshness option, not both.");
  if (p.question && (urls.length !== 1 || p.offset != null || p.limit != null || p.find != null ||
    p.providerOffset != null || p.format && p.format !== "markdown" || p.links || p.imageLinks || p.richImageLinks ||
    p.verbosity || p.linkStyle || p.includeSections || p.excludeSections || p.subpages || p.conditional))
    throw new Error("question requires one Markdown URL without range, find or full-page options.");
  if (!p.question && (p.passageLimit || p.passageCharacters || p.includeFullPageText)) throw new Error("Passage options require question.");
  if (provider === "context7" && urls.length !== 1) throw new Error("Context7 fetch requires one URL.");
  if (p.conditional && (urls.length !== 1 || p.ttl !== 0 && p.maxAgeMs !== 0))
    throw new Error("Conditional TinyFish fetch requires one URL with ttl:0 or maxAgeMs:0.");
  if (p.conditional && /\.(?:pdf|csv)$/i.test(new URL(urls[0]).pathname))
    throw new Error("Conditional TinyFish reads do not support PDF or CSV downloads.");
  if (provider === "firecrawl") {
    if (p.product && (p.pdf || p.question || p.format || p.redactPII)) throw new Error("Product extraction requires a standalone product request.");
    if ((p.cacheOnly || p.lockdown) && (p.refresh || p.maxAge != null || p.maxAgeMs != null || p.storeInCache))
      throw new Error("Cache-only Firecrawl cannot request a fresh scrape or cache writes.");
    if (p.redactPII && (p.question || p.format && p.format !== "markdown")) throw new Error("PII redaction requires Markdown.");
  }
  if (provider === "exa") {
    validateSnapshot(p,config);
    if (p.snapshotAsOf && urls.length !== 1) throw new Error("Snapshot fetch requires one URL.");
    if (p.subpages && urls.length !== 1 || p.subpageTarget && !p.subpages) throw new Error("Use subpages with a single URL.");
  }
}

function freshness(provider: FetchProviderName, p: Record<string,any>) {
  if (p.snapshotAsOf) return `snapshot:${p.snapshotAsOf}`;
  if (p.lockdown || p.cacheOnly) return "cache_only";
  if (provider === "context7" || provider === "markdown_new") return "provider_default";
  const age = p.refresh ? 0 : localCacheMaxAge(provider,p);
  if (provider === "exa") return `maxAgeHours:${exaFetchMaxAgeHours(p) ?? "default"}`;
  if (age == null) return "provider_default";
  return provider === "tinyfish" ? `ttl:${Math.floor(age/1000)}` : `maxAge:${age}`;
}

function provenance(page: CachedPage) {
  return { ...page.details, sourceId:sourceId(page.url),servedBy:page.servedBy ?? page.provider,fetchedAt:page.fetchedAt };
}

export async function fetchWithCache(providerName: FetchProviderName, params: Record<string, any>, urls: string[], signal: AbortSignal | undefined,
  config: WebKitConfig, onProgress?: (event: FetchProgressEvent) => void) {
  params = structuredClone(params);
  urls = [...urls];
  signal?.throwIfAborted();
  validateFetch(providerName,params,urls,config);
  if (providerName === "exa") exaFetchMaxAgeHours(params);
  const secrets = Object.values(config.apiKeys);
  const provider = createFetchProvider(config);
  const offset = parseInteger(params.offset, 0, "offset", 0, MAX_OFFSET);
  const limit = parseInteger(params.limit, urls.length > 1 ? MULTI_FETCH_LIMIT : DEFAULT_FETCH_LIMIT, "limit", 1, MAX_LIMIT);
  const refresh = params.refresh === true;
  const maxAgeMs = localCacheMaxAge(providerName, params);
  if (params.find !== undefined) {
    if (typeof params.find !== "string" || !params.find.length || params.find.length > MAX_FIND_TERM) throw new Error("Invalid find term.");
    if (params.offset !== undefined || params.limit !== undefined || params.refresh !== undefined) throw new Error("find cannot combine with offset, limit or refresh.");
    const from = parseInteger(params.findFrom, 0, "findFrom", 0, MAX_OFFSET);
    return { provider: providerName, results: urls.map(url => {
      const page = fetchCache.get(buildCacheKey(providerName, url, params, config));
      if (!page || (maxAgeMs != null && (maxAgeMs === 0 || Date.now() - page.fetchedAt > maxAgeMs))) {
        return { url, error: maxAgeMs === 0 ? "Zero age excludes cached pages; find never fetches." : "Cached content unavailable or expired; fetch this URL first." };
      }
      const content = redactText(page.content, secrets);
      // Escaping the complete term makes this a bounded literal, never caller regex.
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
      const pattern = new RegExp(params.find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), params.findCaseSensitive === false ? "giu" : "gu");
      pattern.lastIndex = from;
      const matches = [];
      let count = 0;
      let nextFrom: number | undefined;
      const max = Math.max(1, Math.floor(MAX_FIND_MATCHES / urls.length));
      for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
        // Unicode RegExp can rewind a start inside a surrogate pair. The
        // caller's continuation is still an exact UTF-16 lower bound.
        if (match.index < from) continue;
        count++;
        if (matches.length === max) { nextFrom ??= match.index; continue; }
        const start = Math.max(0, match.index - FIND_CONTEXT);
        const end = Math.min(content.length, match.index + match[0].length + FIND_CONTEXT);
        matches.push({ offset: match.index, length: match[0].length, excerptOffset: start, excerpt: content.slice(start, end) });
      }
      return { ...provenance(page),url, fetchedUrl: page.url, cached: true as const,
        find: { term: params.find, caseSensitive: params.findCaseSensitive !== false, units: "UTF-16" as const,
          from, scanned: content.length, count, omittedMatchCount: count - matches.length, matches,
          ...(nextFrom === undefined ? {} : { nextFrom }) } };
    }) };
  }
  if (params.findFrom !== undefined || params.findCaseSensitive !== undefined) throw new Error("Finder options require find.");
  const pages = new Map<string, { page?: CachedPage; cached: boolean; refreshed: boolean; error?: string; details?: Record<string,unknown> }>();
  let previous: CachedPage | undefined;
  const cacheKeys = new Map<string, string>();
  const missing: string[] = [];
  for (const url of urls) {
    const cacheKey = buildCacheKey(providerName, url, params, config);
    cacheKeys.set(url, cacheKey);
    const cached = fetchCache.get(cacheKey);
    if (params.conditional && !refresh && (cached?.validators?.etag || cached?.validators?.lastModified)) previous = cached;
    if (cached && !refresh && (maxAgeMs == null || (maxAgeMs > 0 && Date.now() - cached.fetchedAt <= maxAgeMs))) {
      pages.set(url, { page: cached, cached: true, refreshed: false });
      onProgress?.({ status: "done", url, note: "cached" });
    } else {
      missing.push(url);
    }
  }
  if (missing.length) {
    for (const url of missing) onProgress?.({ status: "current", url });
    // Collect newly owned misses in this microtask into one provider batch.
    // Sharing remains per URL, whereas HTTP admission counts provider requests.
    type ResponseItem = WebFetchResult["results"][number] | undefined;
    const pending: Array<{ url: string; signal: AbortSignal; resolve: (value: ResponseItem) => void; reject: (error: unknown) => void }> = [];
    const batch = (url: string, sharedSignal: AbortSignal): Promise<ResponseItem> => new Promise((resolve, reject) => {
      pending.push({ url, signal: sharedSignal, resolve, reject });
      if (pending.length !== 1) return;
      queueMicrotask(async () => {
        const eligible = pending.filter(item => !item.signal.aborted);
        for (const item of pending) if (item.signal.aborted) item.reject(new Error("Web tool cancelled."));
        const controller = new AbortController();
        const cancel = () => { if (eligible.every(item => item.signal.aborted)) controller.abort(); };
        for (const item of eligible) item.signal.addEventListener("abort", cancel, { once: true });
        try {
          cancel();
          controller.signal.throwIfAborted();
          const requested = eligible.map(item => item.url);
          const urlSignals = new Map(eligible.map(item => [item.url, item.signal]));
          const result = await provider.fetch({ ...params, url: undefined, urls: requested, urlSignals,
            validators:previous?.validators }, controller.signal).catch(error => {
            if (!(error instanceof ProviderRequestError)) throw error;
            return {provider:providerName,results:requested.map(url => pageFailure(url,error))};
          });
          controller.signal.throwIfAborted();
          const mapped = mapFetchResults(requested, result);
          for (const item of eligible) item.resolve(mapped.get(item.url));
        } catch (error) { for (const item of eligible) item.reject(error); }
        finally { for (const item of eligible) item.signal.removeEventListener("abort", cancel); }
      });
    });
    // Share in-flight requests only within the same live tool registration.
    const scope = dispatchPolicy.getStore()?.scope ?? "library";
    const fetched = await Promise.all(missing.map(url => {
      const cacheKey = cacheKeys.get(url)!;
      return shareFetch(cacheKey + `\0refresh:${refresh}\0${scope}\0${previous?.fetchedAt ?? ""}`, signal, async sharedSignal => {
        const item = await batch(url, sharedSignal);
        sharedSignal.throwIfAborted();
        // Compare and replace only once per flight. All waiters must receive
        // the same revalidated body, even after the cache entry is replaced.
        const revalidated = item?.notModified && previous && fetchCache.get(cacheKey) === previous
          ? fetchCache.set(cacheKey,{ ...previous, fetchedAt:Date.now(),details:{...previous.details,revalidated:true} })
          : undefined;
        return { requestedUrl:url, cacheKey, item, revalidated };
      });
    }));
    signal?.throwIfAborted();
    for (const { requestedUrl, cacheKey, item, revalidated } of fetched) {
      if (revalidated) {
        pages.set(requestedUrl,{ page:revalidated,cached:true,refreshed:false });
        onProgress?.({status:"done",url:requestedUrl,note:"revalidated"});
        continue;
      }
      const valid = params.question ? item?.passages?.length : typeof item?.content === "string" && item.content.trim();
      if (!item || item.error || !valid) {
        const error = publicPageError(item?.error ?? (params.question ? "No relevant passages returned." : "No content returned."));
        const details = item?.notModified ? {reason:"missing_cached_body"} : { ...item?.details, servedBy:item?.servedBy ?? providerName };
        pages.set(requestedUrl, { error, cached: false, refreshed: refresh, details });
        onProgress?.({ status: "error", url: requestedUrl, error });
        continue;
      }
      normalizeWebUrl(item.url || requestedUrl);
      const page = fetchCache.set(cacheKey, {
        provider: providerName, cacheKey, requestedUrl, url: item.url || requestedUrl, title: item.title,
        content: redactText(item.content ?? "", secrets), format: item.format ?? "markdown", fetchedAt: Date.now(),
        details:{...redactOutput(item.details,secrets),freshness:item.details?.freshness ?? freshness(providerName,params),
          extractionMethod:params.question ? "highlights" : params.product ? "product" : undefined},
        servedBy:item.servedBy,validators:item.validators,
        passages:redactOutput(item.passages,secrets),
        // Raw provider metadata is not used by range reads and must not occupy
        // the cache. Retain only validated link fields requested by the caller.
        ...(params.links === true ? linkFields(item.links, "links") : {}),
        ...(params.imageLinks === true ? linkFields(item.imageLinks, "imageLinks") : {}),
      });
      pages.set(requestedUrl, { page, cached: false, refreshed: refresh });
      onProgress?.({ status: "done", url: requestedUrl, note: `${page.content.length} chars` });
    }
  }
  return { provider: providerName, results: urls.map(url => {
    const entry = pages.get(url);
    if (!entry?.page) return { servedBy:providerName,...entry?.details,url,error: entry?.error ?? "No content returned." };
    if (params.question) {
      const page = entry.page;
      const full = params.includeFullPageText ? safePrefix(redactText(page.content,secrets),8000) : undefined;
      return { ...provenance(page),url,fetchedUrl:page.url,title:page.title,cached:entry.cached,refreshed:entry.refreshed,
        ...focused(redactOutput(page.passages ?? [],secrets),params.passageLimit ?? 10,params.passageCharacters ?? 4000),
        ...(full ? {fullPageText:full,fullPageTruncated:full.length<page.content.length} : {}) };
    }
    // Mask before range boundaries, including pages cached before a key change.
    return pageSlice({ ...entry.page, content: redactText(entry.page.content, secrets) }, offset, limit, entry.cached, entry.refreshed);
  }) };
}

function linkFields(value: unknown, field: "links" | "imageLinks") {
  if (!Array.isArray(value)) return {};
  const links: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (links.length === MAX_FETCH_LINKS) break;
    if (typeof item !== "string") continue;
    try {
      normalizeWebUrl(item); // Reject credentials and non-HTTP(S) schemes.
      const url = new URL(item.trim()).toString(); // Preserve useful fragment links.
      if (url.length > MAX_URL_LENGTH || seen.has(url)) continue;
      seen.add(url);
      links.push(url);
    } catch { /* Invalid links count as omitted, never become model instructions. */ }
  }
  const omitted = value.length - links.length;
  return { [field]: links, ...(omitted ? { [field === "links" ? "omittedLinkCount" : "omittedImageLinkCount"]: omitted } : {}) };
}

function localCacheMaxAge(provider: FetchProviderName, params: Record<string, any>): number | undefined {
  if (params.maxAgeMs != null) return parseInteger(params.maxAgeMs, 0, "maxAgeMs", 0);
  if (provider === "exa" && typeof params.maxAgeHours === "number" && params.maxAgeHours >= 0) return params.maxAgeHours * 3_600_000;
  if (provider === "tinyfish" && typeof params.ttl === "number") return params.ttl * 1_000;
  if (provider === "firecrawl" && typeof params.maxAge === "number") return params.maxAge;
  return undefined;
}

export function pageSlice(page: CachedPage, offset: number, limit: number, cached: boolean, refreshed: boolean) {
  const total = page.content.length;
  const content = page.content.slice(offset, offset + limit);
  return {
    ...provenance(page),
    url: page.requestedUrl ?? page.url, fetchedUrl: page.url, title: page.title, content, format: page.format, cached, refreshed,
    ...(page.links ? { links: page.links, omittedLinkCount: page.omittedLinkCount } : {}),
    ...(page.imageLinks ? { imageLinks: page.imageLinks, omittedImageLinkCount: page.omittedImageLinkCount } : {}),
    range: { offset, limit, returned: content.length, total, truncated: offset > 0 || offset + content.length < total,
      hasPrevious: offset > 0, hasNext: offset + content.length < total, nextOffset: offset + content.length < total ? offset + content.length : undefined },
  };
}

export function buildCacheKey(provider: FetchProviderName, url: string, params: Record<string, any>, config?: Partial<WebKitConfig>): string {
  const affecting: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(params).sort()) {
    if (!["url", "urls", "offset", "limit", "refresh", "find", "findFrom", "findCaseSensitive"].includes(key)) affecting[key] = params[key];
  }
  // refresh overrides cached-only Exa mode. Do not let that live/fallback
  // response populate the key used by a later genuinely cached-only call.
  if (provider === "exa" && params.refresh === true && params.maxAgeHours === -1) affecting.maxAgeHours = 0;
  for (const [key, value] of Object.entries(fetchConfigDefaults(provider, config))) if (affecting[key] === undefined) affecting[key] = value;
  return `${provider}\0${providerScope(provider, config)}\0${JSON.stringify(affecting)}\0${canonicalWebUrl(url)}`;
}

function fetchConfigDefaults(provider: FetchProviderName, config?: Partial<WebKitConfig>): Record<string, unknown> {
  if (provider === "markdown_new") return { method: config?.markdownNew?.method ?? "auto", retainImages: config?.markdownNew?.retainImages ?? false };
  if (provider === "firecrawl") return { onlyMainContent: true, format: "markdown" };
  // Exa may use any configured fallback; its cache must also follow their
  // account and extraction-default changes.
  if (provider === "exa") return { fallbackMarkdownNew: fetchConfigDefaults("markdown_new", config) };
  return {};
}

function providerScope(provider: FetchProviderName, config?: Partial<WebKitConfig>): string {
  const keys = config?.apiKeys;
  const key = provider === "exa" ? JSON.stringify([keys?.exa, keys?.tinyfish, keys?.firecrawl,config?.exaRegion,config?.fallbackProviders,config?.firecrawlAnonymous,config?.firecrawlHosts])
    : provider === "tinyfish" ? keys?.tinyfish : provider === "firecrawl" ? JSON.stringify([config?.firecrawlAnonymous,keys?.firecrawl,config?.firecrawlHosts])
    : provider === "context7" ? keys?.context7 : undefined;
  // codeql[js/insufficient-password-hash] Ephemeral keyed cache identity, never a stored password verifier; the random HMAC key stays in this process.
  return key ? `key:${createHmac("sha256", cacheScopeKey).update(key).digest("hex")}` : "default";
}
