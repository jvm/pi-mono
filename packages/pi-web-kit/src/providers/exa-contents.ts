import { withoutContent } from "../http.js";
import type { WebFetchResult, FetchInput } from "../types.js";
import { urlsMatch, safeUrl } from "../urls.js";
import { passages, sourceId } from "../evidence.js";
import { safePrefix } from "../limits.js";
import { redactText } from "../output.js";

/** Reserve identities before considering legacy, identity-less redirect results. */
export function mapExaContents(urls: string[], data: any, input: FetchInput = {}, secrets: string[] = []): WebFetchResult {
  if (data?.results != null && !Array.isArray(data.results)) throw new Error("Provider returned invalid JSON.");
  const results: any[] = (data?.results ?? []).filter((r: any) => r && typeof r === "object");
  const statuses: any[] = Array.isArray(data?.statuses) ? data.statuses : [];
  const failed = new Set(urls.filter(url => statuses.some(s => s?.status === "error" && urlsMatch(s.id, url))));
  const remaining = results.filter(r => !urls.some(url => failed.has(url) && urlsMatch(r.id ?? r.url, url)));
  const matched = new Map<string, any>();
  const assign = (url: string, index: number) => {
    if (index >= 0) matched.set(url, remaining.splice(index, 1)[0]);
  };
  for (const url of urls) {
    if (!failed.has(url)) assign(url, remaining.findIndex(r => urlsMatch(r.id, url)));
  }
  for (const url of urls) {
    if (failed.has(url) || matched.has(url)) continue;
    assign(url, remaining.findIndex(r => urlsMatch(r.url, url)
      && !urls.some(other => other !== url && urlsMatch(r.id, other))));
  }
  const unresolved = urls.filter(url => !failed.has(url) && !matched.has(url));
  // Older responses may omit statuses and use canonical URLs as their IDs.
  // Only retain positional compatibility for a complete batch, or when there
  // is exactly one possible pairing. Never guess across a partial batch.
  if ((!statuses.length && results.length === urls.length)
    || (unresolved.length === 1 && remaining.length === 1)) {
    for (const url of unresolved) {
      assign(url, remaining.findIndex(r => !urls.some(requested => urlsMatch(r.id ?? r.url, requested))));
    }
  }
  return { provider: "exa", results: urls.map(url => {
    const r = matched.get(url);
    const status = statuses.find(s => urlsMatch(s?.id,url));
    if (!r) {
      const code = status?.error?.httpStatusCode;
      const blocked = code === 403 || code === 401 || code === 451 || /policy|unsafe|forbidden|restricted/i.test(status?.error?.tag ?? "");
      return { url, requestedUrl: url, error: "No content returned by Exa contents endpoint.",
        details:{statusCode:Number.isInteger(code) ? code : undefined, reason:blocked ? "policy" : code === 404 ? "page_not_found" : undefined} };
    }
    const extras = r.extras ?? r;
    return { url: r.url ?? url, requestedUrl: url, title: r.title, content: r.text ?? r.summary ?? "",
      format: "markdown", metadata: withoutContent(r), links:extras.links,imageLinks:extras.imageLinks,
      passages:input.question ? passages(r.highlights) : undefined,
      details:{ author:r.author,publishedDate:r.publishedDate, snapshotAt:r.snapshotAt,
        cacheState:["cached","crawled"].includes(status?.source) ? status.source : undefined,
        upstreamTruncated:r.text?.length >= 100000 || r.truncated === true,
        richImages:input.richImageLinks && Array.isArray(extras.richImageLinks) ? extras.richImageLinks.slice(0,10)
          .filter((v:any) => safeUrl(v?.url ?? v?.src)).map((v:any) => ({url:v.url ?? v.src,alt:v.alt ?? v.description})) : undefined,
        subpages:input.subpages && Array.isArray(r.subpages) ? r.subpages.slice(0,Number(input.subpages))
          .filter((p:any) => safeUrl(p.url) && new URL(p.url).origin === new URL(url).origin).map((p:any) => ({ url:p.url,sourceId:sourceId(p.url),title:p.title,
            content:typeof p.text === "string" ? safePrefix(redactText(p.text,secrets),1000) : undefined,truncated:p.text?.length>1000 })) : undefined,
      } };
  }) };
}
