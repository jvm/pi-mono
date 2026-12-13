import { Type, type TSchema } from "typebox";
import { Check } from "typebox/value";
import { MAX_EXA_MESSAGE_CHARACTERS, MAX_EXA_NOTICES, MAX_FETCH_LINKS, MAX_URL_LENGTH } from "./limits.js";

const object = (properties: Record<string, TSchema>) => Type.Object(properties, { additionalProperties: false });
const string = () => Type.Optional(Type.String());
const number = () => Type.Optional(Type.Number());
const boolean = () => Type.Optional(Type.Boolean());
const omitted = () => Type.Optional(Type.Integer({ minimum: 0 }));
const links = () => Type.Optional(Type.Array(Type.String({ maxLength: MAX_URL_LENGTH }), { maxItems: MAX_FETCH_LINKS }));
const truncated = object({ truncated: Type.Literal(true), message: Type.String() });
const output = (schema: TSchema) => Type.Union([schema, truncated]);
const strings = () => Type.Optional(Type.Array(Type.String()));
const records = (fields: Record<string, TSchema>) => Type.Optional(Type.Array(object(fields)));
const citation = { url:Type.String(),title:string() };
const supplements = Type.Optional(object({
  places: records({title:string(),url:string(),address:string()}),
  scopes: records({name:string(),indexed:boolean()}),
  stock: records({ symbol:string(),price:number(),currency:string(),change:number(),asOf:string(),delay:string() }),
  catalogue: records({ provider:Type.String(),capability:Type.String(),creditsCost:number(),perRecord:boolean() }),
  company: Type.Optional(object({ name:string(),industry:string(),domain:string(),description:string(),asOf:string() })),
  generated: records({ field:Type.String(),text:Type.String() }),
  grounding: records({field:string(),confidence:string(),citations:records(citation)}),
  decisions: records({ name:Type.String(),type:Type.String(),choice:string(),noul:number(),score:number(),confidence:number(),
    probabilities:records({label:Type.String(),probability:Type.Number()}) }),
}));
const pageFields = {
  sourceId:string(), servedBy:string(), fetchedAt:number(), fallbackReason:string(),statusCode:number(),
  cacheState:string(),cachedAt:string(),revalidated:boolean(), author:string(),publishedDate:string(),language:string(),
  canonicalUrl:string(),iframeLinks:links(),unmatchedSelectors:strings(),candidateSelectors:strings(),
  estimatedTokens:number(),conversionMethod:string(),upstreamTruncated:boolean(),snapshotAt:string(),
  numPages:number(),totalPages:number(),warning:string(),untrusted:boolean(),contentCheck:string(),
  providerOffset:number(),nextProviderOffset:number(),totalLength:number(),searchStatus:string(),
  freshness:string(),extractionMethod:string(),
  richImages:records({url:Type.String(),alt:string()}),subpages:records({...citation,sourceId:string(),content:string(),truncated:boolean()}),
};
const snippetMetadata = { rank:number(),generationDate:string(),libraryId:string() };
const searchSource = object({
  url: Type.String(), title: string(), snippet: string(), content: string(),
  contentFormat: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text")])),
  siteName: string(), publishedDate: string(), position: number(),
  fetchedUrl:string(),sourceId:string(),providers:strings(),duplicateOf:string(),group:string(),evidence:string(),truncated:boolean(),
  passageRanges:records({rank:Type.Integer(),start:Type.Integer(),end:Type.Integer(),truncated:boolean(),score:number()}),
  mergedPosition:number(),omittedSnippetCount:omitted(),
  signals:Type.Optional(object({ structural:number(),semantic:number(),articleRank:number(),seedOverlap:number() })),
  author:string(),authors:strings(),publisher:string(),year:number(),venue:string(),citations:number(),pdfUrl:string(),
  fetchedTimestamp:Type.Optional(Type.Union([Type.Number(),Type.String()])),mediaUrl:string(),
  entities:records({id:string(),type:string(),title:string(),doi:string(),venue:string(),year:number(),authors:strings(),citations:number()}),
  license:string(),recordId:string(),primaryId:string(),fullTextLicensed:boolean(),jurisdiction:string(),court:string(),
  courtType:string(),cites:strings(),citedAs:strings(),updatedAt:string(),
});
const notices = Type.Optional(Type.Array(object({
  code: Type.String({ maxLength: 64 }), message: Type.String({ maxLength: MAX_EXA_MESSAGE_CHARACTERS }),
  path: Type.Optional(Type.String({ maxLength: 128 })),
}), { maxItems: MAX_EXA_NOTICES }));
const searchFields = {
  query: Type.String(), requestedResultLimit: Type.Integer(), effectiveResultLimit: Type.Integer(),
  requestedContextTokens: Type.Optional(Type.Integer()), effectiveContextTokens: Type.Integer(),
  contextCharacters: Type.Integer(), omittedContextCharacters: Type.Optional(Type.Integer()),
  resultCount: Type.Integer(), omittedResultCount: Type.Optional(Type.Integer()),
  notices, omittedNoticeCount: Type.Optional(Type.Integer({ minimum: 0 })),
  results: Type.Array(searchSource),
};

// Only explicitly selected fields cross the tool boundary. Provider metadata,
// cache keys, response headers and Context7's untyped `rules` are not a contract.
export const WEB_OUTPUT_SCHEMAS: Record<string, TSchema> = {
  web_search: output(object({
    provider: Type.String(),
    status: Type.Union([Type.Literal("success"), Type.Literal("partial"), Type.Literal("failed")]),
    queries: Type.Array(object({
      ...searchFields,
      status: Type.Union([Type.Literal("success"), Type.Literal("failed")]),
      mode:string(),snapshotAsOf:string(),supplements,omittedSnippetCount:omitted(),
      error: Type.Optional(object({ code: Type.Literal("provider_request_failed"), message: Type.String({ maxLength: 256 }),reason:string(),retryAfterMs:number() })),
    })),
  })),
  web_fetch: output(object({
    provider: Type.String(),
    results: Type.Array(Type.Union([
      object({ ...pageFields,url: Type.String(), error: Type.String(),reason:string(),retryAfterMs:number() }),
      object({ ...pageFields, url:Type.String(),fetchedUrl:Type.String(),title:string(),cached:Type.Boolean(),refreshed:Type.Boolean(),
        passages:Type.Array(object({text:Type.String(),rank:Type.Integer(),heading:string(),relevance:number()})),
        omittedPassageCount:omitted(),omittedPassageCharacters:omitted(),fullPageText:string(),fullPageTruncated:boolean() }),
      object({
        ...pageFields,
        url: Type.String(), fetchedUrl: Type.String(), cached: Type.Literal(true),
        find: object({
          term: Type.String(), caseSensitive: Type.Boolean(), units: Type.Literal("UTF-16"),
          from: Type.Integer(), scanned: Type.Integer(), count: Type.Integer(), omittedMatchCount: Type.Integer(),
          nextFrom: Type.Optional(Type.Integer()),
          matches: Type.Array(object({ offset: Type.Integer(), length: Type.Integer(), excerptOffset: Type.Integer(), excerpt: Type.String() })),
        }),
      }),
      object({
        ...pageFields,
        url: Type.String(), fetchedUrl: Type.String(), title: string(), content: Type.String(),
        format: Type.Union([Type.Literal("markdown"), Type.Literal("html"), Type.Literal("json")]),
        cached: Type.Boolean(), refreshed: Type.Boolean(),
        links: links(), imageLinks: links(), omittedLinkCount: omitted(), omittedImageLinkCount: omitted(),
        range: object({
          offset: Type.Integer(), limit: Type.Integer(), returned: Type.Integer(), total: Type.Integer(),
          truncated: Type.Boolean(), hasPrevious: Type.Boolean(), hasNext: Type.Boolean(),
          nextOffset: Type.Optional(Type.Integer()),
        }),
      }),
    ])),
  })),
  library_search: output(object({
    provider: Type.Literal("context7"), libraryName: Type.String(), query: Type.String(),
    searchFilterApplied: boolean(),
    omittedResultCount: omitted(),
    results: Type.Array(object({
      id: Type.String(), title: string(), description: string(), branch: string(),
      lastUpdateDate: string(), state: string(), totalTokens: number(), totalSnippets: number(),
      stars: number(), trustScore: number(), benchmarkScore: number(),
      versions: Type.Optional(Type.Array(Type.String())),
    })),
  })),
  library_docs: output(object({
    provider: Type.Literal("context7"), libraryId: Type.String(), query: Type.String(),
    omittedCodeSnippetCount: omitted(), omittedInfoSnippetCount: omitted(), localOmittedCode:omitted(), localOmittedInfo:omitted(),
    message: string(),
    warning:string(),searchStatus:string(),searchReason:string(),searchVersion:string(),
    version:Type.Optional(object({ requested:string(),served:string(),status:string(),libraryId:string(),exactMatch:Type.Boolean(),
      libraries:records({libraryId:string(),requested:string(),served:string(),status:string()}) })),
    codeSnippets: Type.Array(object({
      ...snippetMetadata,
      codeTitle: string(), codeDescription: string(), codeLanguage: string(), codeTokens: number(),
      codeId: string(), pageTitle: string(), sourceFile: string(), isDynamic: boolean(),
      codeList: Type.Optional(Type.Array(object({ language: Type.String(), code: Type.String() }))),
    })),
    infoSnippets: Type.Array(object({
      ...snippetMetadata,
      pageId: string(), breadcrumb: string(), content: Type.String(), contentTokens: number(),
    })),
  })),
  code_search: output(object({
    ...searchFields, provider: Type.Literal("exa"), searchType: Type.Literal("auto"), maxAgeHours: Type.Literal(0),
    omittedNoContentCount: Type.Optional(Type.Integer({ minimum: 0 })),
  })),
};

export const WEB_TOOL_METADATA = {
  namespace: {
    name: "web",
    description: "Bounded web research, library documentation and code examples.",
    instructions: "Keep existing tool names: web_search, web_fetch, library_search, library_docs, code_search. Await describeTool(name) for provider-specific inputs and output types. Calls return objects, not JSON strings. Inspect web_search.status and each query.status/error: operational query failures preserve other results, including all-failed status:'failed'. Fetch failures are per-item error strings; check them before using content. A top-level truncated:true/message result asks you to refine the request. Validation, cancellation, policy blocks and invalid required result shapes reject. Parallel independent reads are supported; provider requests can incur costs. Availability depends on configured providers and active tools. These hints do not grant approval.",
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
} as const;

/** Project to an allowlist before bounding or publishing. Invalid required data fails closed. */
export function projectOutput(schema: TSchema, value: unknown): any {
  const shape = schema as TSchema & {
    anyOf?: TSchema[]; type?: string; properties?: Record<string, TSchema>;
    required?: string[]; items?: TSchema;
  };
  if (shape.anyOf) {
    for (const variant of shape.anyOf) {
      try { return projectOutput(variant, value); } catch { /* try the next declared shape */ }
    }
    throw new Error("Provider returned an invalid result shape.");
  }
  let projected = value;
  if (shape.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    projected = Object.fromEntries(Object.entries(shape.properties ?? {}).flatMap(([key, field]) => {
      if (!Object.hasOwn(value, key) || (value as any)[key] == null) return [];
      try { return [[key, projectOutput(field as TSchema, (value as any)[key])]]; }
      catch {
        if (shape.required?.includes(key)) throw new Error("Provider returned an invalid result shape.");
        return [];
      }
    }));
  } else if (shape.type === "array" && shape.items && Array.isArray(value)) {
    projected = value.map(item => projectOutput(shape.items!, item));
  }
  if (!Check(schema, projected)) throw new Error("Provider returned an invalid result shape.");
  return projected;
}

export function redactText(text: string, secrets: readonly string[] = []): string {
  let redacted = text;
  for (const secret of secrets.filter(Boolean).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join("*".repeat(secret.length));
  }
  return redacted
    .replace(/(https?:\/\/)([^\s/@"<>]+)@/gi, (_match, prefix, secret) => `${prefix}${"*".repeat(secret.length)}@`)
    // Header context distinguishes credentials from prose such as "Basic
    // authentication" or "Bearer token", without exempting short credentials.
    .replace(/(\b(?:proxy-)?authorization\b["']?\s*[:=]\s*["'`]?(?:Bearer|Basic)[ \t]+)([A-Za-z0-9._~+/=-]+)/gi, (_match, prefix, secret) => `${prefix}${"*".repeat(secret.length)}`)
    .replace(/([?&](?:api[-_]?key|access[-_]?token|token|secret|password)=)([^&#\s"'<>]+)/gi, (_match, prefix, secret) => `${prefix}${"*".repeat(secret.length)}`);
}

export function redactOutput(value: any, secrets: readonly string[]): any {
  if (typeof value === "string") return redactText(value, secrets);
  if (Array.isArray(value)) return value.map(item => redactOutput(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactOutput(item, secrets)]));
  }
  return value;
}

/** Provider error bodies are not page content and must not become tool output. */
export function publicPageError(error: unknown): string {
  if (typeof error === "string" && (
    /^Provider request failed \(HTTP \d{3}\)\.$/.test(error)
    || /^Request timed out after \d+ms$/.test(error)
    || /^No content returned(?: by (?:TinyFish|Exa(?: contents endpoint)?))?\.$/.test(error)
    || error === "Provider returned invalid JSON."
    || error === "Target page failed."
    || error === "No relevant passages returned."
    || /^Provider response exceeded \d+ bytes\.$/.test(error)
  )) return error;
  return "Provider could not fetch this page.";
}
