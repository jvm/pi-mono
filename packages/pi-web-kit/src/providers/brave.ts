import { asSnippet, requestJson } from "../http.js";
import type { SearchInput, SearchProvider, WebKitConfig, WebSearchResult } from "../types.js";
import { domainFilter, safeUrl } from "../urls.js";
import { requireKey } from "../config.js";
import { checkOptions, searchOptions } from "../options.js";

export class BraveProvider implements SearchProvider {
  private key: string;
  constructor(private config: WebKitConfig) { this.key = requireKey(config, "brave"); }

  async search(input: SearchInput, signal?: AbortSignal): Promise<WebSearchResult> {
    checkOptions(searchOptions("brave"),input);
    const allowed = domainFilter(input.includeDomains,input.excludeDomains);
    const vertical = input.vertical ?? "context";
    const context = vertical === "context";
    if (!["context","web","images","news","videos"].includes(vertical)) throw new Error("Invalid Brave vertical.");
    const params: Record<string, string | number | boolean | string[]> = { q: boundedQuery(input.query) };
    if (context) {
      if (input.numResults) params.maximum_number_of_urls = input.numResults;
      if (input.candidateCount || input.numResults) params.count = Number(input.candidateCount ?? input.numResults);
      if (input.contextTokens) params.maximum_number_of_tokens = Math.max(1_024, Math.min(input.contextTokens, 32_768));
      if (typeof input.contextThresholdMode === "string") params.context_threshold_mode = input.contextThresholdMode;
      if (typeof input.maxTokensPerUrl === "number") params.maximum_number_of_tokens_per_url = input.maxTokensPerUrl;
      if (typeof input.goggles === "string" || Array.isArray(input.goggles)) params.goggles = input.goggles;
      for (const [field,key] of [["operators","operators"],["operatorsFallback","operators_fallback"],
        ["sourceMetadata","enable_source_metadata"],["fetchMetadata","include_fetch_metadata"]])
        if (typeof input[field] === "boolean") params[key] = input[field];
      if (input.local) params.enable_local = true;
    } else {
      params.count = Math.min(input.numResults ?? 10, vertical === "web" ? 20 : 50);
      if (input.page != null) params.offset = Number(input.page);
      if (vertical === "web") params.result_filter = "web";
      if (typeof input.extraSnippets === "boolean") params.extra_snippets = input.extraSnippets;
    }
    if (typeof input.country === "string") params.country = input.country;
    if (typeof input.searchLang === "string") params.search_lang = input.searchLang;
    if (typeof input.safesearch === "string") params.safesearch = input.safesearch;
    if (typeof input.freshness === "string") params.freshness = input.freshness;
    if (typeof input.spellcheck === "boolean") params.spellcheck = input.spellcheck;
    const url = new URL(`https://api.search.brave.com/res/v1/${context ? "llm/context" : `${vertical}/search`}`);
    for (const [name, value] of Object.entries(params)) {
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, item);
      else url.searchParams.set(name, String(value));
    }
    const usePost = context && (input.goggles != null || url.toString().length > 2_000);
    const local = input.local as { city: string; country: string } | undefined;
    const data = await requestJson<any>(usePost ? `${url.origin}${url.pathname}` : url.toString(), {
      method: usePost ? "POST" : undefined,
      headers: { "X-Subscription-Token": this.key, accept: "application/json", ...(usePost ? { "content-type": "application/json" } : {}),
        ...(context ? { "Api-Version": "2026-07-31" } : {}),
        ...(local ? { "X-Loc-City": local.city, "X-Loc-Country": local.country } : {}) },
      body: usePost ? JSON.stringify(params) : undefined,
      signal,
      timeoutMs: 30000,
    });
    const sources = data.sources ?? data.web?.results ?? data.results ?? [];
    const snippets = data.grounding?.generic ?? [];
    const sourceRows = Array.isArray(sources)
      ? sources
      : Object.entries(sources).map(([url, source]: [string, any]) => ({ ...source, url }));
    const rows = snippets.length ? snippets : sourceRows;
    const metadata = new Map(sourceRows.map((row: any) => [row.url,row] as const));
    let remaining = Number(input.maxSnippets ?? Infinity), omittedSnippetCount = 0;
    const places = local ? [data.grounding?.map, data.grounding?.poi].flatMap(list => Array.isArray(list) ? list : [])
      .slice(0,10).map(p => ({ title: p.title ?? p.name, url: safeUrl(p.url ?? p.website), address: p.address?.label ?? p.address })) : [];
    return { provider: "brave", query: input.query,
      ...(vertical === "web" ? {effectiveResultLimit:Number(params.count)} : {}),
      ...(local ? { supplements: { places } } : {}),
      ...(input.maxSnippets || input.maxSnippetsPerUrl ? { notices: [{ code: "LOCAL_LIMIT", message: "Snippet limits are enforced locally, not by Brave." }] } : {}),
      results: rows.map((r: any, i: number) => {
      const meta = metadata.get(r.url) ?? r;
      const raw = r.snippets ?? [r.snippet ?? r.description, ...(r.extra_snippets ?? [])];
      const all = (Array.isArray(raw) ? raw : [raw]).filter(s => typeof s === "string" && s.trim());
      // Keep the row for shared omission accounting, but reserve the snippet
      // budget for sources that will be returned.
      const kept = allowed(r.url) ? all.slice(0,Math.min(remaining,Number(input.maxSnippetsPerUrl ?? Infinity))) : [];
      omittedSnippetCount += all.length-kept.length;
      remaining -= kept.length;
      const content = kept.join("\n") || undefined;
      return {
        title: r.title ?? r.name ?? meta.title, url: r.url, snippet: asSnippet(content, [this.key, ...Object.values(this.config.apiKeys)]),
        content, contentFormat: content ? "markdown" as const : undefined, siteName: r.site_name ?? meta.site_name ?? r.source,
        publishedDate: Array.isArray(meta.age) ? meta.age[3] : r.page_age, fetchedTimestamp: meta.fetched_content_timestamp,
        group: vertical, mediaUrl: safeUrl(r.properties?.url ?? r.thumbnail?.src), position: i + 1,
        passageLengths: kept.map(s => s.length), omittedSnippetCount:all.length-kept.length || undefined,
      };
    }).filter((r: any) => r.url), ...(omittedSnippetCount ? { omittedSnippetCount } : {}) };
  }
}

export function boundedQuery(query: string): string {
  if (Array.from(query).length > 600 || query.trim().split(/\s+/).length > 75) throw new Error("Brave accepts at most 600 characters and 75 words.");
  return query.trim();
}
