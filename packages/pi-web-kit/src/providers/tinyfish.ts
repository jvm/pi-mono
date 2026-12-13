import { asSnippet, normalizeUrls, ProviderRequestError, requestJson, withoutContent } from "../http.js";
import { checkDates } from "../options.js";
import { passages, strings, urls as validLinks } from "../evidence.js";
import { DEFAULT_NUM_RESULTS, MAX_URL_COUNT, TINYFISH_MAX_PAGE } from "../limits.js";
import type { FetchInput, FetchProvider, SearchInput, SearchProvider, WebFetchResult, WebKitConfig, WebSearchResult } from "../types.js";
import { canonicalWebUrl, safeUrl, urlsMatch, domainFilter } from "../urls.js";
import { requireKey } from "../config.js";

export function validateTiny(input: SearchInput) {
  const paper = input.domainType === "research_paper";
  if (input.query.length > 2000 || (input.purpose?.length ?? 0) > 2000) throw new Error("TinyFish query and purpose must each be <= 2000 characters.");
  if ([...(input.includeDomains ?? []), ...(input.excludeDomains ?? [])].join(",").length > 1000)
    throw new Error("TinyFish domain filters exceed 1000 characters.");
  if ((paper || input.recencyMinutes != null) && (input.afterDate != null || input.beforeDate != null)
    || paper && input.recencyMinutes != null || !paper && (input.pubYearMin != null || input.pubYearMax != null))
    throw new Error("Incompatible TinyFish freshness filters.");
  checkDates(input.afterDate,input.beforeDate);
  if (Number(input.pubYearMin) > Number(input.pubYearMax)) throw new Error("Reversed publication years.");
}

export class TinyFishProvider implements SearchProvider, FetchProvider {
  private key: string;
  constructor(private config: WebKitConfig) { this.key = requireKey(config, "tinyfish"); }

  async search(input: SearchInput, signal?: AbortSignal) {
    const desired = input.numResults ?? DEFAULT_NUM_RESULTS;
    const firstPage = typeof input.page === "number" ? Math.max(0, Math.min(input.page, TINYFISH_MAX_PAGE)) : 0;
    const research = input.domainType === "research_paper";
    validateTiny(input);
    const notices = [];
    const allowed = input.strictDomains ? domainFilter(input.includeDomains,input.excludeDomains) : () => true;
    let stalled = 0, filtered = 0;
    const results: WebSearchResult["results"] = [];
    const seen = new Set<string>();
    let lastPage = firstPage - 1;

    for (let page = firstPage; page <= TINYFISH_MAX_PAGE && results.length < desired; page++) {
      lastPage = page;
      const url = new URL("https://api.search.tinyfish.ai/");
      url.searchParams.set("query", input.query);
      url.searchParams.set("page", String(page));
      setString(url, "purpose", input.purpose);
      setString(url, "location", input.location);
      setString(url, "language", input.language);
      setDomains(url, "include_domains", input.includeDomains);
      setDomains(url, "exclude_domains", input.excludeDomains);
      setString(url, "domain_type", input.domainType);
      if (research) {
        setNumber(url, "pub_year_min", input.pubYearMin);
        setNumber(url, "pub_year_max", input.pubYearMax);
      } else if (typeof input.recencyMinutes === "number") {
        setNumber(url, "recency_minutes", input.recencyMinutes);
      } else {
        setString(url, "after_date", input.afterDate);
        setString(url, "before_date", input.beforeDate);
      }
      let data;
      try { data = await requestJson<any>(url.toString(), { headers: { "X-API-Key": this.key }, signal, timeoutMs: 10000 }); }
      catch (error) {
        if (!results.length || !(error instanceof ProviderRequestError)) throw error;
        notices.push({ code: "PARTIAL_PAGE", message: `Later page failed: ${error.reason ?? error.message}` });
        break;
      }
      const list = data.results ?? data.data ?? data.web ?? [];
      if (!Array.isArray(list) || list.length === 0) break;
      const before = results.length;
      for (const r of list) {
        const resultUrl = r.url ?? r.link;
        const key = safeUrl(resultUrl) && allowed(resultUrl) ? canonicalWebUrl(resultUrl) : undefined;
        if (!key) { filtered++; continue; }
        if (seen.has(key)) continue;
        seen.add(key);
        results.push({
          title: r.title,
          url: resultUrl,
          snippet: asSnippet(r.snippet ?? r.description ?? r.text, [this.key, ...Object.values(this.config.apiKeys)]),
          siteName: r.site_name ?? r.siteName ?? r.source, publisher: r.publisher, publishedDate: r.date,
          authors: strings(r.authors), year: r.year, venue: r.venue, citations: r.cited_by_count, pdfUrl: safeUrl(r.pdf_url),
          position: r.position ?? results.length + 1,
        });
        if (results.length === desired) break;
      }
      // total_results is per page. Two consecutive duplicate pages bound wasted requests.
      stalled = before === results.length ? stalled+1 : 0;
      if (stalled >= 2 || input.singlePage) break;
    }

    if ((input.extraction === "pages" || (!input.extraction && input.contextTokens)) && results.length) {
      const contextCharacters = (input.contextTokens ?? 8192) * 4;
      const selected = results.slice(0,input.pageLimit ?? (input.extraction ? 3 : results.length));
      let extractedCharacters = 0;
      for (let i = 0; i < selected.length && extractedCharacters < contextCharacters;) {
        // Budget for about 512 useful tokens per page; fetch another batch when pages are short.
        const batchSize = Math.min(MAX_URL_COUNT, Math.max(1, Math.ceil((contextCharacters - extractedCharacters) / 2_048)));
        const batch = selected.slice(i, i + batchSize);
        let fetched;
        try { fetched = await this.fetch({ urls: batch.map((item) => item.url), format: "markdown", purpose: input.purpose }, signal); }
        catch (error) {
          if (!(error instanceof ProviderRequestError)) throw error;
          notices.push({ code: "EXTRACTION_FAILED", message: error.reason ?? error.message });
          break;
        }
        for (const item of batch) {
          const page = fetched.results.find((candidate) => urlsMatch(candidate.requestedUrl ?? candidate.url, item.url));
          if (page?.content && !page.error && allowed(page.url)) {
            item.fetchedUrl = page.url;
            item.evidence = "extracted";
            item.content = page.content;
            item.contentFormat = "markdown";
            extractedCharacters += page.content.length;
          } else notices.push({ code: "EXTRACTION_MISSING", message: "Selected page unavailable or outside filters." });
        }
        i += batch.length;
      }
    }

    if (filtered) notices.unshift({ code:"SOURCE_FILTER",message:`${filtered} invalid or out-of-scope sources omitted.` });
    return {
      provider: "tinyfish" as const,
      query: input.query,
      ...(filtered ? { omittedResultCount:filtered } : {}),
      ...(notices.length ? { notices:notices.slice(0,8) } : {}),
      ...(notices.length > 8 ? { omittedNoticeCount:notices.length-8 } : {}),
      effectiveResultLimit: lastPage === TINYFISH_MAX_PAGE && results.length < desired ? results.length : desired,
      results,
    };
  }

  async fetch(input: FetchInput, signal?: AbortSignal): Promise<WebFetchResult> {
    const urls = normalizeUrls(input);
    if (urls.length > MAX_URL_COUNT) throw new Error(`TinyFish fetch supports a maximum of ${MAX_URL_COUNT} URLs per request.`);
    const data = await requestJson<any>("https://api.fetch.tinyfish.ai", {
      method: "POST",
      headers: { "content-type": "application/json", "X-API-Key": this.key },
      body: JSON.stringify({
        urls,
        purpose: input.purpose,
        format: input.format ?? "markdown",
        links: input.links,
        image_links: input.imageLinks,
        ttl: input.refresh === true
          ? 0
          : input.ttl ?? (typeof input.maxAgeMs === "number" ? Math.floor(input.maxAgeMs / 1_000) : undefined),
        per_url_timeout_ms: input.perUrlTimeoutMs,
        include_selectors: input.includeSelectors,
        exclude_selectors: input.excludeSelectors,
        page_metadata: input.pageMetadata, iframe_links: input.iframeLinks,
        include_etag_and_last_modified: input.conditional,
        if_none_match: input.validators?.etag, if_modified_since: input.validators?.etag ? undefined : input.validators?.lastModified,
        highlights: input.question ? { query: input.question, max_snippets: input.passageLimit, max_characters: input.passageCharacters,
          include_full_page_text: input.includeFullPageText } : undefined,
      }),
      signal,
      timeoutMs: 150000,
    });
    const list = data.results ?? data.data ?? data.pages ?? [];
    const errors = data.errors ?? [];
    return { provider: "tinyfish" as const, results: urls.map((url) => {
      const r = list.find((x: any) => urlsMatch(x.url ?? x.source_url, url));
      const failure = errors.find((x: any) => urlsMatch(x.url, url));
      if (!r) return { url, requestedUrl: url, error: !failure ? "No content returned by TinyFish."
        : failure.error === "bot_blocked" && failure.status === 403 ? "bot_blocked (403)" : "Provider could not fetch this page.", details: {
        reason: ["selector_not_matched","bot_blocked","conditional_unsupported","page_not_found","target_http_error",
          "target_unreachable","timeout","empty_content","login_required","selector_unsupported","policy","unsafe_content",
          "content_too_large","invalid_url","invalid_redirect_url","proxy_error"].includes(failure?.error) ? failure.error : undefined,
        statusCode:Number.isInteger(failure?.status) ? failure.status : undefined,
        unmatchedSelectors: strings(failure?.unmatched_selectors), candidateSelectors: strings(failure?.candidate_selectors),
      } };
      if (r.not_modified === true) return { url, requestedUrl: url, notModified: true };
      const content = r.text ?? r.content ?? r.markdown ?? r.html;
      const validator = (s: unknown) => typeof s === "string" && s.length <= 512 && !/[\r\n]/.test(s) ? s : undefined;
      return {
        url: r.final_url ?? r.url ?? url,
        requestedUrl: url,
        content: stringifyContent(content),
        format: input.format ?? r.format ?? "markdown",
        title: r.title,
        passages: input.question ? passages(r.highlights) : undefined,
        validators: input.conditional ? { etag: validator(r.etag), lastModified: validator(r.last_modified) } : undefined,
        details: { author: r.author ?? r.page_metadata?.author, language: r.language ?? r.page_metadata?.language,
          reason:input.question && !r.highlights ? "highlights_unavailable" : undefined,
          statusCode:r.status, publishedDate: r.published_date ?? r.page_metadata?.published_date,
          canonicalUrl: safeUrl(r.page_metadata?.canonical_url ?? r.page_metadata?.canonical),
          iframeLinks: validLinks(r.iframe_links,10), unmatchedSelectors: strings(r.unmatched_selectors),
          candidateSelectors: strings(r.candidate_selectors) },
        ...(input.links === true ? { links: r.links } : {}),
        ...(input.imageLinks === true ? { imageLinks: r.image_links } : {}),
        metadata: { ...withoutContent(r), requestedUrl: url, finalUrl: r.final_url },
        error: r.error,
      };
    }) };
  }
}

function setString(url: URL, name: string, value: unknown) {
  if (typeof value === "string" && value) url.searchParams.set(name, value);
}

function setNumber(url: URL, name: string, value: unknown) {
  if (typeof value === "number") url.searchParams.set(name, String(value));
}

function setDomains(url: URL, name: string, value: unknown) {
  if (Array.isArray(value) && value.length) url.searchParams.set(name, value.join(","));
  else setString(url, name, value);
}

function stringifyContent(value: unknown): string | undefined {
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}
