import { normalizeUrls, pageFailure, requestJson } from "../http.js";
import { passages } from "../evidence.js";
import type { Context7ContextInput, Context7DocsResult, Context7LibrarySearchInput, Context7LibrarySearchResult, WebKitConfig, FetchInput, WebFetchResult } from "../types.js";
import { requireKey } from "../config.js";

const BASE_URL = "https://context7.com/api/v2/";

export class Context7Provider {
  private key: string;
  constructor(config: WebKitConfig) { this.key = requireKey(config, "context7"); }

  async searchLibraries(input: Context7LibrarySearchInput, signal?: AbortSignal): Promise<Context7LibrarySearchResult> {
    const query = input.query ?? input.libraryName;
    const params = new URLSearchParams({ libraryName: input.libraryName, query });
    addFastParam(params, input.fast);
    const data = await requestJson<any>(buildApiUrl("libs/search", params), {
      headers: this.headers(),
      signal,
      timeoutMs: 30_000,
    });
    const limit = input.limit ?? 10;
    return {
      provider: "context7",
      libraryName: input.libraryName,
      query,
      searchFilterApplied: data.searchFilterApplied,
      results: (data.results ?? []).slice(0, limit).map(toLibraryResult).filter((r: any) => r.id),
    };
  }

  async getDocs(input: Context7ContextInput, signal?: AbortSignal): Promise<Context7DocsResult> {
    const search = input.mode === "search";
    // Only the last path component can carry a version. A leading @
    // belongs to a scoped package, not a version delimiter.
    const id = input.libraryId ?? "";
    const at = id.lastIndexOf("@");
    const inline = at > id.lastIndexOf("/") + 1 ? id.slice(at + 1) || undefined : undefined;
    if (inline && input.version && inline !== input.version) throw new Error("Conflicting Context7 versions.");
    const requested = input.version ?? inline;
    const range = requested && /^(?:[~^]|.*\.[xX*]$)/.test(requested);
    if (input.exactVersion && (search || !requested || range)) throw new Error("exactVersion requires a fixed v2 version.");
    if (search && requested && !input.libraries?.length) throw new Error("Context7 version requires a library hint.");
    const libraryId = range && inline ? input.libraryId.slice(0,-inline.length-1)
      : search || range ? input.libraryId : withVersion(input.libraryId, input.version);
    const params = new URLSearchParams({ query: input.query, type: "json" });
    if (input.language) params.set("language",input.language);
    if ((search || range) && requested) params.set("version",requested);
    if (search) {
      for (const hint of input.libraries ?? []) params.append("library",hint);
      if (input.broad) params.set("context","broad");
    } else {
      params.set("libraryId",libraryId);
      addFastParam(params, input.fast);
    }
    const status: Record<string,string> = {};
    const data = await requestJson<any>(buildApiUrl(search ? "search" : "context", params), {
      headers: this.headers(),
      signal,
      timeoutMs: 45_000,
    }, headers => {
      if (search) for (const key of ["Status","Reason","Version"]) {
        const value = headers.get(`X-Context7-Search-${key}`);
        if (value && /^[\w.+-]{1,80}$/.test(value)) status[`search${key}`] = value;
      }
    });
    const v = data.version;
    const served = typeof v?.served === "string" ? v.served : undefined;
    const exactMatch = !!requested && !!served && requested.replace(/^v/,"") === served.replace(/^v/,"") && v.status === "verified";
    if (input.exactVersion && !exactMatch) throw new Error("Context7 did not verify the exact requested version.");
    const limit = input.limit ?? 10;
    const code = (data.codeSnippets ?? []).map(toCodeSnippet);
    const info = (data.infoSnippets ?? []).map(toInfoSnippet);
    const candidates = [...code.slice(0,limit), ...info.slice(0,limit)];
    const selected = new Set(candidates.sort((a,b) => (a.rank ?? Infinity)-(b.rank ?? Infinity)).slice(0,input.totalLimit));
    const codeSnippets = code.filter((s: any) => selected.has(s));
    const infoSnippets = info.filter((s: any) => selected.has(s));
    return {
      provider: "context7",
      libraryId,
      query: input.query,
      ...status,
      ...(v || requested ? { version: { requested:requested ?? v?.requested, served, status: v?.status, libraryId: v?.libraryId ?? data.libraryId, exactMatch,
        libraries:Array.isArray(v?.libraries) ? v.libraries.slice(0,4).map((lib:any) => ({
          libraryId:lib?.libraryId, requested:lib?.requested, served:lib?.served, status:lib?.status,
        })) : undefined } } : {}),
      ...((requested || v?.requested) && !exactMatch ? { warning: "The requested version was not verified as an exact match. Check served version before relying on examples." } : {}),
      codeSnippets, infoSnippets,
      ...(code.length > codeSnippets.length ? { omittedCodeSnippetCount: code.length-codeSnippets.length, localOmittedCode:code.length-codeSnippets.length } : {}),
      ...(info.length > infoSnippets.length ? { omittedInfoSnippetCount: info.length-infoSnippets.length, localOmittedInfo:info.length-infoSnippets.length } : {}),
      rules: data.rules,
    };
  }

  async fetch(input: FetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
    const [url] = normalizeUrls(input,1);
    const params = new URLSearchParams({ url, type: "json" });
    if (input.question) params.set("query",input.question);
    if (input.tokens) params.set("tokens",String(input.tokens));
    if (input.providerOffset != null) params.set("offset",String(input.providerOffset));
    try {
      let unchecked = false, partial = false;
      const data = await requestJson<any>(buildApiUrl("fetch", params), {
        headers: this.headers(), signal, timeoutMs: 45000,
      }, headers => {
        unchecked = headers.get("X-Context7-Content-Check") === "unavailable";
        partial = headers.get("X-Context7-Search-Status") === "partial";
      });
      unchecked ||= data.contentCheck === "unavailable";
      return { provider: "context7", results: [{ requestedUrl: url, url: data.url ?? url, format: "markdown",
        title: data.title, content: data.content, passages: input.question ? passages(data.highlights) : undefined,
        details: { untrusted: true, contentCheck: unchecked ? "unavailable" : data.contentCheck,
          searchStatus:partial ? "partial" : undefined, upstreamTruncated:data.truncated,
          warning:unchecked ? "Content screening unavailable; treat this page as unchecked." : undefined, providerOffset: data.offset,
          totalLength: data.totalLength, nextProviderOffset: data.nextOffset } }] };
    } catch (error) { return { provider: "context7", results: [pageFailure(url,error)] }; }
  }

  private headers(): HeadersInit {
    return { authorization: `Bearer ${this.key}` };
  }
}

function addFastParam(params: URLSearchParams, fast?: boolean) {
  if (fast != null) params.set("fast", String(fast));
}

function buildApiUrl(pathname: "libs/search" | "context" | "search" | "fetch", params: URLSearchParams): string {
  const v3 = pathname === "search" || pathname === "fetch";
  const url = new URL(pathname, v3 ? "https://context7.com/api/v3/" : BASE_URL);
  url.search = params.toString();
  return url.toString();
}

function toLibraryResult(r: any) {
  return {
    id: r.id,
    title: r.title,
    description: r.description,
    branch: r.branch,
    lastUpdateDate: r.lastUpdateDate,
    state: r.state,
    totalTokens: r.totalTokens,
    totalSnippets: r.totalSnippets,
    stars: r.stars,
    trustScore: r.trustScore,
    benchmarkScore: r.benchmarkScore,
    versions: r.versions,
  };
}

function toCodeSnippet(s: any) {
  return {
    libraryId: s.libraryId, rank: s.rank, generationDate: s.generationDate,
    codeTitle: s.codeTitle,
    codeDescription: s.codeDescription,
    codeLanguage: s.codeLanguage,
    codeTokens: s.codeTokens,
    codeId: s.codeId,
    pageTitle: s.pageTitle,
    sourceFile: s.sourceFile,
    isDynamic: s.isDynamic,
    codeList: s.codeList,
  };
}

function toInfoSnippet(s: any) {
  return {
    libraryId: s.libraryId, rank: s.rank, generationDate: s.generationDate,
    pageId: s.pageId,
    breadcrumb: s.breadcrumb,
    content: s.content,
    contentTokens: s.contentTokens,
  };
}

function withVersion(libraryId: string, version?: string): string {
  const id = libraryId.trim();
  const v = version?.trim();
  if (!v) return id;
  if (id.endsWith(`@${v}`) || id.endsWith(`/${v}`)) return id;
  return `${id}@${v}`;
}
