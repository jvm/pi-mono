import { FETCH_CONCURRENCY } from "../limits.js";
import { asSnippet, requestText, requestJson, mapConcurrent, normalizeUrls, ProviderRequestError, pageFailure } from "../http.js";
import type { FetchInput, FetchProvider, SearchInput, WebKitConfig, WebSearchResult } from "../types.js";
import { safeUrl, urlsMatch } from "../urls.js";

export class MarkdownNewProvider implements FetchProvider {
  constructor(private config: WebKitConfig) {}

  async search(input: SearchInput, signal?: AbortSignal): Promise<WebSearchResult> {
    const n = Math.min(input.numResults ?? 5, 5);
    const data = await requestJson<any>("https://markdown.new/search", {
      method: "POST", headers: { "content-type": "application/json" }, signal, timeoutMs: 45000,
      body: JSON.stringify({ q: input.query, n, format: "json", gl: input.gl, hl: input.hl,
        retain_images: input.retainImages ?? this.config.markdownNew.retainImages }),
    });
    if (data?.success === false) throw new ProviderRequestError("Provider search failed.");
    if (!Array.isArray(data?.results)) throw new Error("Provider returned invalid JSON.");
    const extracted = Array.isArray(data.extracted) ? data.extracted : [];
    const failures = extracted.filter((p: any) => p?.error || p?.success === false).length;
    return { provider: "markdown_new", query: input.query, omittedResultCount: Math.max(0,data.results.length-n),
      ...(failures ? { notices:[{code:"EXTRACTION_FAILED",message:`${failures} conversions failed; retained search previews.`}] } : {}),
      results: data.results.slice(0,n).map((r: any) => {
        const page = extracted.find((p: any) => p && !p.error && p.success !== false && urlsMatch(r.link,p.url));
        return { url: r.link, title: r.title, snippet: asSnippet(r.snippet,Object.values(this.config.apiKeys)), position: r.position,
          content: page?.markdown, contentFormat: "markdown", evidence: page?.markdown ? "extracted" : "discovery" };
      }) };
  }

  async fetch(input: FetchInput, signal?: AbortSignal) {
    const urls = normalizeUrls(input);
    const results = await mapConcurrent(urls, FETCH_CONCURRENCY, async (url) => {
      try {
        const { text, headers } = await requestText("https://markdown.new/", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/markdown, text/plain, */*" },
          body: JSON.stringify({
            url,
            method: input.method ?? this.config.markdownNew.method,
            retain_images: input.retainImages ?? this.config.markdownNew.retainImages,
          }),
          signal: input.urlSignals?.get(url) ?? signal,
          timeoutMs: 45_000,
        });
        let content = text, title, finalUrl = url;
        let estimatedTokens = numberHeader(headers.get("x-markdown-tokens"));
        let conversionMethod = headers.get("x-markdown-method") ?? undefined;
        if (/^application\/(?:[\w.-]+\+)?json\b/i.test(headers.get("content-type") ?? "")) {
          let data;
          try { data = JSON.parse(text); } catch { throw new Error("Provider returned invalid JSON."); }
          if (data?.success !== true || typeof data.content !== "string" || data.error ||
            (data.title != null && typeof data.title !== "string") ||
            (data.url != null && !safeUrl(data.url))) throw new Error("No content returned.");
          content = data.content;
          title = data.title;
          finalUrl = safeUrl(data.url) ?? url;
          if (typeof data.method === "string") conversionMethod = data.method;
          if (Number.isFinite(data.tokens)) estimatedTokens = data.tokens;
        }
        if (!content.trim()) throw new Error("No content returned.");
        return {
          url: finalUrl, title,
          requestedUrl: url,
          content,
          format: "markdown" as const,
          metadata: { estimatedTokens, conversionMethod },
          details: { estimatedTokens, conversionMethod },
        };
      } catch (e) {
        if (e instanceof ProviderRequestError) return pageFailure(url,e);
        if (e instanceof Error && e.message === "Web tool is disabled.") throw e;
        return { url, requestedUrl: url, error: e instanceof Error ? e.message : String(e) };
      }
    });
    return { provider: "markdown_new" as const, results };
  }
}

function numberHeader(value: string | null): number | undefined {
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
