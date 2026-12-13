import { mapConcurrent, normalizeUrls, pageFailure, ProviderRequestError, requestJson } from "../http.js";
import { FETCH_CONCURRENCY } from "../limits.js";
import { fireSearch, failedTarget, validateFireSearch } from "./firecrawl-search.js";
import { passages } from "../evidence.js";
import { safeUrl, urlsMatch } from "../urls.js";
import type { FetchInput, FetchProvider, SearchInput, SearchProvider, WebKitConfig, WebFetchResult } from "../types.js";
import { requireKey } from "../config.js";

export class FirecrawlProvider implements SearchProvider, FetchProvider {
  private key: string;
  constructor(private config: WebKitConfig) { this.key = config.firecrawlAnonymous ? "" : requireKey(config, "firecrawl"); }
  private headers() { return { "content-type": "application/json", ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) }; }

  async search(input: SearchInput, signal?: AbortSignal) {
    validateFireSearch(input,this.config.firecrawlHosts);
    const result = await fireSearch(input,this.headers(),Object.values(this.config.apiKeys),signal);
    if (input.extraction === "pages" && result.results.length) {
      const selected = result.results.slice(0,input.pageLimit ?? 3);
      const pages = await this.fetch({ urls:selected.map(r => r.url) },signal);
      for (const row of selected) {
        const page = pages.results.find(p => urlsMatch(p.requestedUrl, row.url));
        if (page?.content && !page.error) Object.assign(row,{ content:page.content, fetchedUrl:page.url, evidence:"extracted", contentFormat:"markdown",passageLengths:undefined });
        else result.notices?.push({code:"EXTRACTION_FAILED",message:"Selected page unavailable; retained search evidence."});
      }
    }
    return result;
  }

  async fetch(input: FetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
    const urls = normalizeUrls(input);
    const results = await mapConcurrent(urls, FETCH_CONCURRENCY, async (url) => {
      if (this.config.firecrawlHosts && !this.config.firecrawlHosts.includes(new URL(url).hostname))
        return {url,requestedUrl:url,error:"Target page failed.",details:{reason:"policy"}};
      try {
        const format = input.format ?? "markdown";
        const formats: unknown[] = [input.question ? { type:"highlights",query:input.question } : input.product ? "product" : format];
        if (input.links) formats.push("links");
        if (input.imageLinks) formats.push("images");
        const data = await requestJson<any>("https://api.firecrawl.dev/v2/scrape", {
          method: "POST", headers: this.headers(), signal: input.urlSignals?.get(url) ?? signal, timeoutMs: 90000,
          body: JSON.stringify({
            url,
            formats,
            onlyMainContent: input.onlyMainContent ?? true,
            waitFor: input.waitFor,
            mobile: input.mobile,
            location: input.location,
            includeTags:input.includeTags,excludeTags:input.excludeTags,storeInCache:input.storeInCache,
            minAge:input.cacheOnly ? 1 : undefined,lockdown:input.lockdown,
            redactPII:input.redactPII,checkPromptInjection:input.checkPromptInjection,zeroDataRetention:input.zeroDataRetention,
            parsers:input.pdf ? [{ type:"pdf", ...input.pdf as object }] : undefined,
            maxAge: input.refresh === true ? 0 : input.maxAge ?? input.maxAgeMs,
          }),
        });
        const d = data.data ?? data;
        const m = d.metadata ?? {};
        const details = { statusCode:m.statusCode,cacheState:m.cacheState,cachedAt:m.cachedAt,
          numPages:m.numPages,totalPages:m.totalPages,warning:d.warning ? "Provider returned a scrape warning; checks may be incomplete." : undefined };
        if (data.success === false || data.error || failedTarget(d)) return { url,requestedUrl:url,error:"Target page failed.",details };
        const selected = input.product ? d.product : selectFirecrawlContent(d, format);
        const content = stringifyContent(selected);
        if (m.url != null && !safeUrl(m.url)) return { url,requestedUrl:url,error:"Target page failed.",details };
        const final = safeUrl(m.url) ?? safeUrl(d.url) ?? safeUrl(m.sourceURL) ?? url;
        if (this.config.firecrawlHosts && !this.config.firecrawlHosts.includes(new URL(final).hostname))
          return {url,requestedUrl:url,error:"Target page failed.",details:{reason:"policy"}};
        return { url:final, requestedUrl: url,
          content, format:input.product ? "json" as const : format, title: m.title, metadata: m, details, links:d.links, imageLinks:d.images,
          passages:input.question ? passages(d.highlights) : undefined };
      } catch (e) {
        if (e instanceof ProviderRequestError) return pageFailure(url,e);
        throw e;
      }
    });
    return { provider: "firecrawl" as const, results };
  }
}

function selectFirecrawlContent(data: any, format: string): unknown {
  switch (format) {
    case "html":
      return data.html;
    case "json":
      return data.json;
    default:
      return data.markdown;
  }
}

function stringifyContent(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  return value == null ? undefined : JSON.stringify(value, null, 2);
}
