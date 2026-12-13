import { asSnippet, asText, normalizeUrls, requestJson } from "../http.js";
import type { ExaCodeInput, ExaCodeResult, ExaDiagnostic, ExaDiagnosticSink, FetchInput, FetchProvider, SearchInput, SearchProvider, WebFetchResult, WebKitConfig, WebSearchResult } from "../types.js";
import { requireKey } from "../config.js";
import { codeSearchOptions, codeSearchResult } from "../code-output.js";
import { CODE_SEARCH_CRAWL_TIMEOUT_MS, CODE_SEARCH_TIMEOUT_MS } from "../limits.js";
import { buildExaSearchBody, exaDiagnostic, exaFetchMaxAgeHours, exaNotices, validateSnapshot } from "./exa-contract.js";
import { mapExaContents } from "./exa-contents.js";
import { applyExaFetchFallbacks } from "./fallback.js";
import { redactText } from "../output.js";
import { safeUrl } from "../urls.js";
import { safePrefix } from "../limits.js";
import { sourceId, strings } from "../evidence.js";

function supplements(data: any, body: Record<string,any>, secrets: string[]) {
  const extra: Record<string,unknown> = {};
  if (body.outputSchema && data.output?.content) {
    const fields = Object.keys(body.outputSchema.properties);
    extra.generated = fields.flatMap(field => typeof data.output.content[field] === "string"
      ? [{ field, text:safePrefix(redactText(data.output.content[field],secrets),1500) }] : []);
    extra.grounding = Array.isArray(data.output.grounding) ? data.output.grounding.filter(Boolean).slice(0,8).map((g: any) => ({
      field:g.field,confidence:g.confidence,citations:Array.isArray(g.citations) ? g.citations
        .filter((c: any) => safeUrl(c?.url)).slice(0,5).map((c: any) => ({title:c.title,url:c.url})) : [],
    })) : [];
  }
  if (body.decisions && data.decisions?.answers) {
    extra.decisions = Object.keys(body.decisions.questions).flatMap(name => {
      const a = data.decisions.answers[name];
      if (a?.type === "refusal") return [{name,type:a.type}];
      if (!a || a.type !== body.decisions.questions[name].type) return [];
      const probability = (n: unknown) => typeof n === "number" && n >= 0 && n <= 1 ? n : undefined;
      return [{ name,type:a.type,choice:a.choice,score:a.score,noul:probability(a.noul),confidence:probability(a.confidence),
        probabilities:Object.entries(a.probabilities ?? {}).slice(0,8)
          .flatMap(([label,value]) => probability(value) == null ? [] : [{label,probability:value}]) }];
    });
  }
  return Object.keys(extra).length ? { supplements:extra } : {};
}

export class ExaProvider implements SearchProvider, FetchProvider {
  private key: string;
  constructor(private config: WebKitConfig, private onDiagnostic?: ExaDiagnosticSink) { this.key = requireKey(config, "exa"); }

  private headers() {
    return { "content-type": "application/json", "x-api-key": this.key };
  }

  private get origin() { return this.config.exaRegion === "eu" ? "https://api.eu.exa.ai" : "https://api.exa.ai"; }

  async search(input: SearchInput, signal?: AbortSignal) {
    validateSnapshot(input,this.config);
    const body = buildExaSearchBody(input);
    if (this.config.exaRegion === "eu" && (!["auto","lite"].includes(body.type) || input.dynamic))
      throw new Error("EU Exa supports Auto and Lite without previews.");
    return this.searchBody(body, signal);
  }

  private async searchBody(body: ReturnType<typeof buildExaSearchBody>, signal?: AbortSignal,
    codeOnly = false): Promise<WebSearchResult> {
    const data = await this.request("/search", body, codeOnly ? CODE_SEARCH_TIMEOUT_MS : body.type.startsWith("deep") ? 120_000 : 30_000, signal);
    const results = data.results.map((r: any, i: number) => {
      // Never turn a metadata-only/live-crawl failure into stale text evidence.
      const highlights = Array.isArray(r?.highlights)
        ? asText(r.highlights.filter((h: unknown) => typeof h === "string" && h.trim())) : undefined;
      const rawContent = codeOnly ? highlights : highlights ?? asText(r?.text) ?? asText(r?.summary);
      const content = rawContent ? redactText(rawContent, [this.key, ...Object.values(this.config.apiKeys)]) : undefined;
      return {
        title: r?.title, url: r?.url, snippet: asSnippet(content), content,
        contentFormat: content ? "markdown" as const : undefined,
        siteName: r?.siteName ?? (safeUrl(r?.url) ? new URL(r.url).hostname : undefined),
        author:r?.author, publishedDate: r?.publishedDate, position: i + 1,
        evidence:highlights ? "provider_excerpt" : r?.text ? "extracted" : r?.summary ? "generated" : "metadata",
        passageLengths:Array.isArray(r?.highlights) ? r.highlights.filter((s:unknown) => typeof s === "string" && s.trim()).map((s:string) => s.length) : undefined,
        sourceId:safeUrl(r?.url) ? sourceId(r.url) : undefined,
        entities:Array.isArray(r?.entities) ? r.entities.filter((e:any) => e?.type === "publication").slice(0,4)
          .map(({id,type,properties:p}:any) => ({ id,type,title:p?.title,doi:p?.doi,venue:p?.venue,year:p?.year,
            citations:p?.citationCount,authors:strings(p?.authors?.map?.((a:any) => a.name ?? a)) })) : undefined,
      };
    }).filter((r: any) => codeOnly ? safeUrl(r.url) && r.content : typeof r.url === "string" && r.url);
    const info = exaNotices(data,Object.values(this.config.apiKeys));
    if (data.warnings?.some?.((w:any) => w.code === "RESTRICTIONS_RELAXED") &&
        !info.notices?.some(n => n.code === "RESTRICTIONS_RELAXED")) {
      if (info.notices?.length === 8) info.omittedNoticeCount = (info.omittedNoticeCount ?? 0)+1;
      info.notices = [{code:"RESTRICTIONS_RELAXED",message:"Exa relaxed the requested restrictions."},...(info.notices ?? [])].slice(0,8);
    }
    return {
      provider: "exa" as const,
      query: body.query,
      ...info, ...supplements(data,body,Object.values(this.config.apiKeys)),
      ...(codeOnly ? { omittedNoContentCount: data.results.length - results.length } : {}),
      results,
    };
  }

  async fetch(input: FetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
    const maxAgeHours = exaFetchMaxAgeHours(input);
    const urls = normalizeUrls(input);
    validateSnapshot(input,this.config,urls.length);
    if (urls.length === 0) return { provider: "exa", results: [] };
    const data = await requestJson<any>(`${this.origin}/contents`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        urls,
        text: input.question ? false : { maxCharacters: 100_000, verbosity:input.verbosity,linkStyle:input.linkStyle,
          includeSections:input.includeSections,excludeSections:input.excludeSections },
        highlights: input.question ? { query:input.question,maxCharacters:input.passageCharacters ?? 4000 } : false,
        extras: input.links || input.imageLinks || input.richImageLinks ? { links:input.links ? 50 : undefined,
          imageLinks:input.imageLinks ? 50 : undefined,richImageLinks:input.richImageLinks ? 10 : undefined } : undefined,
        subpages:input.subpages,subpageTarget:input.subpageTarget,snapshotAsOf:input.snapshotAsOf,
        maxAgeHours,
      }),
      signal,
      timeoutMs: 45000,
    });
    const primary = mapExaContents(urls, data,input,Object.values(this.config.apiKeys));
    return applyExaFetchFallbacks(this.config, input, urls, primary, signal);
  }

  async searchCode(input: ExaCodeInput, signal?: AbortSignal): Promise<ExaCodeResult> {
    const options = codeSearchOptions(input);
    const body = buildExaSearchBody({ ...options, type: "auto", maxAgeHours: 0 });
    Object.assign(body.contents, { livecrawlTimeout: CODE_SEARCH_CRAWL_TIMEOUT_MS });
    return codeSearchResult(options, await this.searchBody(body, signal, true), input.contextTokens);
  }

  private async request(endpoint: ExaDiagnostic["endpoint"], body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) {
    const started = performance.now();
    // Unknown search types may be legitimate, but caller-controlled values do
    // not belong in logs. Only known mode identifiers are recorded.
    const searchType = ["auto", "lite", "deep", "deep-lite", "fast", "instant", "deep-reasoning", "neural"].includes(String(body.type)) ? String(body.type) : undefined;
    const base = (): ExaDiagnostic => ({ endpoint, region:this.config.exaRegion ?? "us",durationMs: Math.round(performance.now() - started),
      ...(searchType ? { searchType } : {}) });
    const emit = (diagnostic: ExaDiagnostic) => {
      try { this.onDiagnostic?.(diagnostic); } catch { /* Diagnostics must not fail a search. */ }
    };
    try {
      signal?.throwIfAborted();
      const beta = (body.contents as any)?.highlights?.dynamic;
      const data = await requestJson<any>(`${this.origin}${endpoint}`, {
        method: "POST", headers: { ...this.headers(), ...(beta ? { "Exa-Beta":"dynamic-highlights-2026-08-28" } : {}) }, body: JSON.stringify(body), signal, timeoutMs,
        redirect: "error",
      });
      if (!data || !Array.isArray(data.results)) throw new Error("Provider returned invalid JSON.");
      signal?.throwIfAborted();
      emit(exaDiagnostic(data, base(), Object.values(this.config.apiKeys)));
      return data;
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      const status = /^Provider request failed \(HTTP (\d{3})\)\.$/.exec(message);
      emit({ ...base(), error: signal?.aborted ? "cancelled" : status ? "http"
        : /^Request timed out/.test(message) ? "timeout" : message === "Provider returned invalid JSON." ? "invalid-response" : "network",
        ...(status ? { httpStatus: Number(status[1]) } : {}) });
      throw error;
    }
  }
}
