import { asSnippet, ProviderRequestError, requestJson } from "../http.js";
import { DEFAULT_NUM_RESULTS } from "../limits.js";
import { checkDates, checkOptions, searchOptions } from "../options.js";
import { domainFilter, normalizeWebUrl, safeUrl } from "../urls.js";
import { passages, strings } from "../evidence.js";
import type { SearchInput, WebSearchResult } from "../types.js";

export function failedTarget(row: any) {
  const status = row?.metadata?.statusCode;
  return !row || row.success === false || row.error || row.metadata?.error ||
    (status != null && (!Number.isInteger(status) || status < 200 || status >= 300));
}

export function validateFireSearch(input: SearchInput, hosts?: string[]) {
  checkOptions(searchOptions("firecrawl"),input);
  if (input.query.length > 500) throw new Error("Firecrawl queries must be <= 500 characters.");
  if (input.includeDomains?.length && input.excludeDomains?.length) throw new Error("Firecrawl accepts only one domain filter.");
  for (const host of [...(input.includeDomains ?? []),...(input.excludeDomains ?? [])]) {
    if (!/^[\w.-]+$/.test(host)) throw new Error("Firecrawl requires hostnames, not URLs or paths.");
  }
  const cats = input.categories as string[] | undefined;
  if (cats && (cats.includes("developer") || cats.includes("gov")) && cats.length !== 1)
    throw new Error("Firecrawl developer and gov categories must be used alone.");
  const v = input.vertical ?? "search";
  if (hosts && v === "search" && (input.scrape || input.scrapeOptions ||
      (!input.extraction && input.contextTokens && input.scrape !== false))) {
    throw new Error("firecrawlHosts requires separately checked reads. Use extraction:pages instead of inline scraping.");
  }
  if (hosts && v === "map" && !hosts.includes(new URL(normalizeWebUrl(String(input.siteUrl))).hostname))
    throw new Error("Site outside firecrawlHosts.");
  if (v !== "search" && (input.scrape || input.scrapeOptions || input.sources || cats || input.extraction === "pages"))
    throw new Error("Standard search options do not apply to a Firecrawl index.");
  for (const [mode,fields] of Object.entries({
    map:["siteUrl","includeSubdomains","sitemap"],gov:["court","jurisdiction","courtType","issuerDomain","cites"],
    papers:["from","to"],related:["relationship"],search:["location","country","tbs","safe","enrichment","highlights","groupLimit"],
  })) if (mode !== v && fields.some(key => input[key] != null)) throw new Error(`Option requires Firecrawl ${mode}.`);
  if (v !== "search" && (input.includeDomains || input.excludeDomains) && !input.strictDomains) throw new Error("Index filters require strictDomains.");
  if (input.scrape === false && input.scrapeOptions || input.scrapeOptions && !(input.scrapeOptions as any).formats)
    throw new Error("Specify explicit Markdown formats for scrapeOptions.");
  if (input.extraction && (input.scrape || input.scrapeOptions)) throw new Error("Do not combine extraction with scrape controls.");
  if (v === "map") normalizeWebUrl(String(input.siteUrl ?? ""));
  if (["paper","related"].includes(v) && !input.paperId) throw new Error("paperId is required.");
  if (!["paper","related"].includes(v) && input.paperId) throw new Error("paperId requires paper or related.");
  checkDates(input.from,input.to);
  const dev = input.developer as any;
  if (dev && (v !== "developer" || dev.minStars > dev.maxStars)) throw new Error("Invalid developer filters.");
}

function paperUrl(r: any) {
  const arxiv = r.ids?.arxiv?.[0] ?? (r.primaryId?.startsWith("arxiv:") ? r.primaryId.slice(6) : undefined);
  if (arxiv) return `https://arxiv.org/abs/${encodeURIComponent(arxiv)}`;
  if (r.ids?.doi?.[0]) return `https://doi.org/${r.ids.doi[0]}`;
  if (r.ids?.pmid?.[0]) return `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(r.ids.pmid[0])}/`;
}

export async function fireSearch(input: SearchInput, headers: HeadersInit, secrets: string[], signal?: AbortSignal): Promise<WebSearchResult> {
  const base = "https://api.firecrawl.dev/v2/";
  const vertical = input.vertical ?? "search";
  const query = input.query, k = input.numResults ?? DEFAULT_NUM_RESULTS;
  const post = (path: string, body: object) => requestJson<any>(base+path, { method: "POST", headers, signal,
    timeoutMs: 45000, body: JSON.stringify(body) });
  const get = (path: string, params: Record<string,unknown>) => {
    const url = new URL(base+path);
    for (const [key,value] of Object.entries(params)) if (value != null) url.searchParams.set(key,String(value));
    return requestJson<any>(url.href, { headers, signal, timeoutMs: 45000 });
  };
  let response;
  switch (vertical) {
    case "developer": {
      const { minStars, maxStars, ...filters } = (input.developer ?? {}) as Record<string,unknown>;
      response = await post("search/developer",{ query,k,...filters,min_stars:minStars,max_stars:maxStars });
      break;
    }
    case "gov":
      response = await get("search/gov",{ query,k,sources:"gov",jurisdiction:input.jurisdiction,court:input.court,cites:input.cites,
        courtType:input.courtType,domain:input.issuerDomain });
      break;
    case "papers":
      response = await get("search/research/papers",{ query,k,from:input.from,to:input.to });
      break;
    case "paper":
    case "related": {
      const path = `search/research/papers/${encodeURIComponent(String(input.paperId))}`;
      response = vertical === "paper" ? await get(path,{query,k}) : await get(`${path}/similar`,{intent:query,k,mode:input.relationship ?? "references"});
      break;
    }
    case "map":
      response = await post("map",{ url: normalizeWebUrl(String(input.siteUrl)), search:query,limit:k,
        includeSubdomains:input.includeSubdomains ?? false,sitemap:input.sitemap });
      break;
    default: {
      const expanded = input.scrape === true || (!input.extraction && input.contextTokens && input.scrape !== false);
      response = await post("search",{
        query,limit:Math.min(k,Number(input.groupLimit ?? k)),location:input.location,country:input.country,
        includeDomains:input.includeDomains,excludeDomains:input.excludeDomains,categories:input.categories,tbs:input.tbs,
        sources:input.sources,safe:input.safe,enrichment:input.enrichment ?? false,highlights:input.highlights,
        scrapeOptions: input.scrapeOptions ?? (expanded ? { formats:["markdown"],onlyMainContent:true } : undefined),
      });
    }
  }
  if (!response || response.success === false || response.error) throw new ProviderRequestError("Firecrawl search failed.");
  const data = response.data ?? response;
  const groups: [string,any[]][] = vertical === "search" && !Array.isArray(data)
    ? ["web","news","images","alexandria","developer","gov"].map(g => [g,data[g] ?? []])
    : [[vertical, vertical === "map" ? data.links : vertical === "gov" ? data.gov :
      vertical === "paper" ? [{ ...data.paper, passages:data.passages }] : data.results ?? data]];
  const results: WebSearchResult["results"] = [];
  let omitted = 0, failures = 0;
  const filter = input.strictDomains ? domainFilter(input.includeDomains,input.excludeDomains) : () => true;
  const site = vertical === "map" ? new URL(String(input.siteUrl)) : undefined;
  // Round-robin source groups before the overall cap so news and images survive.
  const rows = groups.flatMap(([group,list]) => Array.isArray(list) ? list.map((r,i) => ({ group,r,i })) : []).sort((a,b) => a.i-b.i);
  for (const { group,r,i } of rows) {
    if (failedTarget(r)) { failures++; continue; }
    const url = safeUrl(typeof r === "string" ? r : r.url ?? r.link ?? paperUrl(r));
    const final = r.metadata?.url ?? r.metadata?.sourceURL;
    if (i>=Number(input.groupLimit ?? k) || results.length >= k || !url || !filter(url) || (final && (!safeUrl(final) || !filter(final)))) { omitted++; continue; }
    if (site) {
      const target = new URL(url);
      if (target.origin !== site.origin && !(input.includeSubdomains && target.hostname.endsWith(`.${site.hostname}`)
        && target.protocol === site.protocol && target.port === site.port)) { omitted++; continue; }
    }
    const parts = passages(r.passages ?? r.highlights);
    const text = parts.map(p => p.text).join("\n");
    const content = r.markdown ?? r.content ?? (text || r.abstract || (input.highlights !== false ? r.description : undefined));
    results.push({ url, group, title:r.title, fetchedUrl:final, position:r.position ?? i+1, siteName:r.siteName,
      snippet:asSnippet(r.description ?? content,secrets), content, contentFormat:r.markdown ? "markdown" : "text",
      evidence:r.markdown ? "extracted" : r.abstract && !text ? "abstract" : !content ? "discovery" : "provider_excerpt",
      passageLengths: text && text === content ? parts.map(p => p.text.length) : undefined,
      passageScores:Array.isArray(r.passages) ? r.passages.map((p:any) => p.score) : undefined,signals:r.signals,
      recordId:r.id ?? r.paperId, primaryId:r.primaryId, license:r.license, fullTextLicensed:r.fullTextLicensed,
      authors:typeof r.authors === "string" ? strings(r.authors.split(", ")) : strings(r.authors),
      publishedDate:r.createdDate ?? r.date, jurisdiction:r.jurisdiction,court:r.court,courtType:r.courtType,
      cites:strings(r.cites), citedAs:strings(r.citedAs), updatedAt:r.updatedAt ?? r.updateDate,mediaUrl:safeUrl(r.imageUrl),
    });
  }
  const extras = input.enrichment && Array.isArray(data.additionalResults) ? data.additionalResults : [];
  const prices = extras.find((x:any) => x.type === "stock")?.data?.prices;
  const stock = Array.isArray(prices) ? prices.slice(0,5).map(p => ({
    symbol:p.ticker,price:p.price,currency:p.currency,change:p.change,asOf:p.as_of,delay:p.delay,
  })) : undefined;
  const companyRow = extras.find((x:any) => x.type === "company");
  const company = companyRow && { name:companyRow.data?.name, domain:companyRow.data?.domain,
    industry:companyRow.data?.industry, description:companyRow.summary, asOf:companyRow.asOf };
  // Catalogue entries are data, not callable tools. Never forward provider
  // descriptions, endpoints, argument schemas, examples or suggested actions.
  const catalogue = Array.isArray(input.sources) && input.sources.includes("alexandria") && Array.isArray(data.tools)
    ? data.tools.slice(0,Math.min(k,Number(input.groupLimit ?? 10),10)).flatMap((t:any) => {
      const identifier = /^[\w.-]{1,80}$/;
      if (typeof t?.provider !== "string" || typeof t.capability !== "string" ||
          !identifier.test(t.provider) || !identifier.test(t.capability)) return [];
      return [{provider:t.provider,capability:t.capability,creditsCost:t.creditsCost,perRecord:t.perRecord}];
    }) : undefined;
  const notices = [];
  if (omitted && (input.strictDomains || site)) notices.push({code:"SOURCE_FILTER",message:`${omitted} sources omitted by scope or limits.`});
  if (failures) notices.push({ code:"TARGET_FAILED", message:`${failures} failed target pages omitted.` });
  if (data.partial || data.truncated) notices.push({ code:"PARTIAL_INDEX",message:"Index returned partial results." });
  const scopes = [data.repos,data.sources].flatMap(list => Array.isArray(list) ? list : [])
    .slice(0,40).map(r => ({ name:r.repo ?? r.source, indexed:r.indexed }));
  return { provider:"firecrawl",query,results,omittedResultCount:omitted+failures,notices,
    ...(stock || company || catalogue || scopes.length ? { supplements:{ stock, company, catalogue, scopes } } : {}) };
}
