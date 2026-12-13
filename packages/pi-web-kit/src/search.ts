import { coordinationKey, shareFetch } from "./coordinator.js";
import { dispatchPolicy, ProviderRequestError } from "./http.js";
import { canonicalWebUrl, domainFilter, safeUrl } from "./urls.js";
import { sourceId } from "./evidence.js";
import { checkOptions, searchOptions } from "./options.js";
import { capSearchResultLimit } from "./limits.js";
import { createSearchProvider } from "./providers/index.js";
import { boundedQuery } from "./providers/brave.js";
import { buildExaSearchBody, validateSnapshot } from "./providers/exa-contract.js";
import { validateTiny } from "./providers/tinyfish.js";
import { validateFireSearch } from "./providers/firecrawl-search.js";
import type { ExaDiagnosticSink, SearchInput, SearchProvider, WebKitConfig, WebSearchResult } from "./types.js";

type Source = WebSearchResult["results"][number];

export function validateSearch(input: SearchInput, config: WebKitConfig) {
  const provider = config.provider_search;
  checkOptions(searchOptions(provider),input);
  if (input.purpose != null && (typeof input.purpose !== "string" || !input.purpose.trim() || input.purpose.length>2000))
    throw new Error("purpose must be a non-empty string of at most 2000 characters.");
  if (input.pageLimit && input.extraction !== "pages") throw new Error("pageLimit requires extraction:pages.");
  if (input.strictDomains && !input.includeDomains?.length && !input.excludeDomains?.length)
    throw new Error("strictDomains requires a domain filter.");
  if ((input.strictDomains || input.secondary || provider === "brave" || provider === "markdown_new") &&
      (input.includeDomains || input.excludeDomains))
    domainFilter(input.includeDomains,input.excludeDomains);
  if ((input.strictDomains || input.secondary) && (input.includeDomains || input.excludeDomains) &&
      (input.outputFields || input.decisions || input.enrichment))
    throw new Error("Cannot verify source scope for generated answers, decisions or enrichment.");
  if (input.minimumResults && !input.secondary) throw new Error("minimumResults requires a secondary provider.");
  if (input.secondary) {
    if (Array.isArray(input.queries) && input.queries.length > 1) throw new Error("Secondary search requires one query.");
    if (provider === input.secondary || !config.secondaryProviders?.includes(input.secondary) || config.exaRegion === "eu")
      throw new Error("Secondary provider not authorized.");
    if (input.secondary === "exa" && !input.purpose) throw new Error("Exa secondary requires purpose.");
    if (input.secondary === "brave") boundedQuery(input.query);
    if (input.secondary === "firecrawl" && input.query.length > 500) throw new Error("Secondary query too long.");
    if (input.query.length > 2000) throw new Error("Secondary query too long.");
    createSearchProvider({...config,provider_search:input.secondary});
  }
  switch (provider) {
    case "exa": validateSnapshot(input,config); buildExaSearchBody(input); break;
    case "tinyfish": validateTiny(input); break;
    case "firecrawl":
      validateFireSearch(input,config.firecrawlHosts);
      break;
    case "brave": {
      boundedQuery(input.query);
      const vertical = input.vertical ?? "context";
      if (vertical === "context" && (input.page != null || input.extraSnippets != null) ||
        vertical !== "context" && ["local","operators","operatorsFallback","candidateCount","contextThresholdMode","goggles","sourceMetadata","fetchMetadata","maxTokensPerUrl"].some(k => input[k] != null) ||
        vertical === "images" && (input.page != null || input.freshness || input.safesearch === "moderate") ||
        input.extraSnippets && !["web","news"].includes(vertical)) throw new Error("Incompatible Brave vertical controls.");
      if (input.operatorsFallback != null && input.operators !== true) throw new Error("operatorsFallback requires operators:true.");
      if ((input.includeDomains || input.excludeDomains) && input.local) throw new Error("Local places cannot honor domain filters.");
    }
  }
}

function prepare(result: WebSearchResult,input: SearchInput) {
  const strict = input.strictDomains || result.provider === "brave" || result.provider === "markdown_new" || input.secondary;
  const keep = strict ? domainFilter(input.includeDomains,input.excludeDomains) : () => true;
  const rows = result.results.filter(r => safeUrl(r.url) && keep(r.url) && (!r.fetchedUrl || safeUrl(r.fetchedUrl) && keep(r.fetchedUrl)));
  if (rows.length !== result.results.length) {
    result.omittedResultCount = (result.omittedResultCount ?? 0)+result.results.length-rows.length;
    result.notices = [{code:"SOURCE_FILTER",message:"Invalid or out-of-scope sources were omitted."},...(result.notices ?? [])];
  }
  return rows.map(r => {
    const row: Source = { ...r, providers:[result.provider], sourceId:sourceId(r.url), evidence:r.evidence ?? "provider_excerpt" };
    if (input.extraction === "discovery") {
      delete row.content; delete row.contentFormat; delete row.passageLengths;
      if (row.evidence !== "generated") row.evidence = "discovery";
    } else if (typeof row.content === "string" && row.snippet && row.content.startsWith(row.snippet)) delete row.snippet;
    return row;
  });
}

/** Reciprocal rank fusion: scores from different providers are not comparable. */
function fuse(lists: Source[][]) {
  const byUrl = new Map<string,{ source: Source; score: number }>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.forEach((source,index) => {
      const url = canonicalWebUrl(source.url);
      if (seen.has(url)) return;
      seen.add(url);
      const item = byUrl.get(url) ?? {source,score:0};
      item.score += 1/(61+index);
      item.source.providers = [...new Set([...(item.source.providers ?? []),...(source.providers ?? [])])];
      byUrl.set(url,item);
    });
  }
  const unique: Source[] = [], sameHost: Source[] = [], copies: Source[] = [];
  const hosts = new Set<string>();
  const seen = new Map<string,string>();
  for (const {source} of [...byUrl.values()].sort((a,b) => b.score-a.score)) {
    const text = (source.content ?? source.snippet ?? "").trim().replace(/\s+/g," ");
    const original = text.length>=80 && seen.get(text);
    if (original) copies.push({...source, duplicateOf:original});
    else {
      const host = new URL(source.url).hostname;
      (hosts.has(host) ? sameHost : unique).push(source);
      hosts.add(host);
      seen.set(text,source.sourceId!);
    }
  }
  return [...unique,...sameHost,...copies];
}

export function searchOnce(config: WebKitConfig,provider: SearchProvider,input: SearchInput,signal: AbortSignal, onDiagnostic?: ExaDiagnosticSink) {
  const policy = dispatchPolicy.getStore();
  const scope = policy?.scope;
  // Object insertion order differs for a single query vs the same query in
  // a batch. Preserve array order (ranked filters) but normalize object keys.
  const material = { ...input, queries:undefined, concurrency:undefined };
  const identity = JSON.stringify([scope,config,material], (_key,value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k,value[k]])) : value);
  const id = coordinationKey("search",identity);
  return shareFetch(`search:${id}`,signal,async shared => {
    const deadline = AbortSignal.timeout(Number(input.timeoutMs ?? 180000));
    const lifetime = AbortSignal.any([deadline,shared]);
    let remaining = Number(input.requestLimit ?? 30);
    const authorize = () => {
      policy?.authorize();
      if (remaining-- <= 0) throw new ProviderRequestError("Query request budget exhausted.","request_budget");
    };
    const run = <T>(work:()=>Promise<T>) => dispatchPolicy.run({ ...policy, scope:scope ?? "library",authorize },work);
    const result = await run(() => provider.search(input,lifetime)).catch(error => {
      if (deadline.aborted) throw new ProviderRequestError("Query deadline exceeded.","timeout");
      throw error;
    });
    let rows = prepare(result,input);
    if (input.secondary && new Set(rows.map(row => canonicalWebUrl(row.url))).size < (input.minimumResults ?? Math.min(3,input.numResults ?? 3))) {
      const secondary = createSearchProvider({...config,provider_search:input.secondary},onDiagnostic);
      const secondaryDeadline = AbortSignal.timeout(15000);
      try {
        const name = input.secondary;
        const next = await run(() => secondary.search({query:input.query,purpose:input.purpose,extraction:"included",
          numResults:capSearchResultLimit(name,Math.min(input.numResults ?? 5,5)),
          ...(name === "tinyfish" ? {singlePage:true} : {}), ...(name === "exa" ? { type:"lite" } : {}) },
          AbortSignal.any([lifetime,secondaryDeadline])));
        rows = fuse([rows,prepare(next,input)]);
        result.omittedResultCount = (result.omittedResultCount ?? 0)+(next.omittedResultCount ?? 0);
        result.omittedNoticeCount = (result.omittedNoticeCount ?? 0)+(next.omittedNoticeCount ?? 0);
        result.notices = [{code:"SECONDARY",message:`Also searched ${input.secondary}.`},...(result.notices ?? []),...(next.notices ?? [])];
      } catch (error) {
        shared.throwIfAborted();
        if (!(error instanceof ProviderRequestError) && !deadline.aborted && !secondaryDeadline.aborted) throw error;
        result.notices = [{code:"SECONDARY_FAILED",message:"Secondary search unavailable; primary results retained."},...(result.notices ?? [])];
      }
    }
    if (result.notices && result.notices.length > 8) {
      result.omittedNoticeCount = (result.omittedNoticeCount ?? 0)+result.notices.length-8;
      result.notices.length = 8;
    }
    const results = rows.slice(0,input.numResults).map((row,i) => ({...row,mergedPosition:i+1}));
    return {...result,results,omittedResultCount:(result.omittedResultCount ?? 0)+rows.length-results.length};
  });
}
