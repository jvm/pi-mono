import type { FetchInput, FetchProvider, FetchProviderName, WebFetchResult, WebKitConfig } from "../types.js";
import { urlsMatch } from "../urls.js";
import { FirecrawlProvider } from "./firecrawl.js";
import { MarkdownNewProvider } from "./markdown-new.js";
import { TinyFishProvider } from "./tinyfish.js";
import { exaFetchMaxAgeHours } from "./exa-contract.js";
import { ProviderRequestError } from "../http.js";

type FetchPage = WebFetchResult["results"][number];

export function isMissingExaCrawlResult(page: FetchPage | undefined): boolean {
  return !page || !!page.error || typeof page.content !== "string" || !page.content.trim();
}

function refusal(details?: FetchPage["details"]): string | undefined {
  const reason = details?.reason;
  if (reason === "policy" || reason === "unsafe_content" || reason === "login_required" || reason === "bot_blocked") return reason;
  if (details?.statusCode === 401 || details?.statusCode === 403 || details?.statusCode === 451) return "policy";
}

export async function applyExaFetchFallbacks(
  config: WebKitConfig,
  input: FetchInput,
  urls: string[],
  primary: WebFetchResult,
  signal?: AbortSignal,
): Promise<WebFetchResult> {
  const mappedPrimary = mapFetchResults(urls, primary);
  if (config.exaRegion === "eu" || input.question || input.snapshotAsOf || input.subpages || input.verbosity ||
    input.includeSections || input.excludeSections || input.linkStyle || input.links || input.imageLinks || input.richImageLinks)
    return primary;
  const results = urls.map(url => {
    const page = mappedPrimary.get(url);
    return isMissingExaCrawlResult(page)
      ? { url, requestedUrl: url, details:page?.details, error: page?.error || "No content returned by Exa." }
      : page!;
  });
  let missing = urls.filter((url, i) => isMissingExaCrawlResult(results[i]) && !refusal(results[i].details));
  if (missing.length === 0) return { ...primary, results };
  const hours = exaFetchMaxAgeHours(input);
  // Other backends cannot enforce Exa's cached-only policy.
  if (hours === -1) return { ...primary, results };
  const maxAgeMs = hours == null ? input.maxAgeMs : hours * 3_600_000;

  for (const { name, provider } of fallbackProviders(config)) {
    missing = missing.filter(url => !input.urlSignals?.get(url)?.aborted);
    if (missing.length === 0) break;
    signal?.throwIfAborted();
    // markdown.new exposes no freshness control. Do not weaken an explicit
    // freshness bound, including refresh:true, by silently using its defaults.
    if (name === "markdown_new" && maxAgeMs != null) continue;
    let fetched: WebFetchResult;
    try {
      fetched = await provider.fetch({ urls: missing, maxAgeMs, refresh: input.refresh, urlSignals: input.urlSignals }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ProviderRequestError)) throw error;
      if (!refusal({reason:error.reason})) continue;
      fetched = { provider:name, results:missing.map(url => ({ url, error:error.message, details:{reason:error.reason} })) };
    }
    const mapped = mapFetchResults(missing, fetched);
    missing = missing.filter((url) => {
      const item = mapped.get(url);
      const reason = refusal(item?.details);
      if (reason) {
        results[urls.indexOf(url)] = {
          url, requestedUrl:url, error:"Target page failed.", servedBy:name,
          details:{ ...item?.details, reason, fallbackReason:"missing_exa_content" },
        };
        return false;
      }
      if (!hasUsableContent(item)) return true;
      const index = urls.findIndex((candidate) => candidate === url);
      results[index] = {
        ...item,
        url: item.url,
        requestedUrl: url,
        servedBy: name,
        details: { ...item.details, fallbackReason:"missing_exa_content",
          freshness:maxAgeMs == null ? "provider_default" : name === "tinyfish" ? `ttl:${Math.floor(maxAgeMs/1000)}` : `maxAge:${maxAgeMs}` },
        metadata: {
          ...(isRecord(item?.metadata) ? item.metadata : {}),
          fallbackProvider: name,
          fallbackFrom: primary.provider,
          fetchedUrl: item?.url,
        },
      };
      return false;
    });
  }

  return { ...primary, results };
}

function fallbackProviders(config: WebKitConfig): Array<{ name: FetchProviderName; provider: FetchProvider }> {
  const providers: Array<{ name: FetchProviderName; provider: FetchProvider }> = [];
  if (config.apiKeys.tinyfish) providers.push({ name: "tinyfish", provider: new TinyFishProvider(config) });
  if (config.apiKeys.firecrawl && !config.firecrawlAnonymous) providers.push({ name: "firecrawl", provider: new FirecrawlProvider(config) });
  providers.push({ name: "markdown_new", provider: new MarkdownNewProvider(config) });
  return config.fallbackProviders?.flatMap(name => providers.filter(p => p.name === name)) ?? providers;
}

export function mapFetchResults(requested: string[], fetched: WebFetchResult): Map<string, FetchPage> {
  const out = new Map<string, FetchPage>();
  const remaining = [...(fetched.results ?? [])];
  for (const url of requested) {
    const index = remaining.findIndex((item) => urlsMatch(item.requestedUrl ?? item.url, url));
    if (index >= 0) out.set(url, remaining.splice(index, 1)[0]);
  }
  // Providers may not echo the requested URL. Assign each unmatched result at
  // most once, after exact matches. Never repurpose an explicitly bound result.
  for (const url of requested) {
    if (out.has(url)) continue;
    const index = remaining.findIndex(item => item.requestedUrl == null);
    if (index >= 0) out.set(url, remaining.splice(index, 1)[0]);
  }
  return out;
}

function hasUsableContent(item: FetchPage | undefined): item is FetchPage {
  return !!item && !item.error && typeof item.content === "string" && item.content.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
