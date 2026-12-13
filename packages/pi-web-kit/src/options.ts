import { Type as T, type TSchema } from "typebox";
import { Check } from "typebox/value";
import type { FetchProviderName, SearchProviderName } from "./types.js";

const str = (maxLength = 2000) => T.String({ minLength: 1, maxLength, pattern: "\\S" });
const one = (...values: string[]) => T.Union(values.map(v => T.Literal(v)));
const list = (items: TSchema, maxItems = 20) => T.Array(items, { minItems: 1, maxItems, uniqueItems: true });
const int = (minimum: number, maximum: number) => T.Integer({ minimum, maximum });
const bool = T.Boolean();
const country = T.String({ pattern: "^[a-zA-Z]{2}$" });
const fields = (schema: Record<string, TSchema>) => Object.fromEntries(Object.entries(schema).map(([k,v]) => [k, T.Optional(v)]));
const object = (schema: Record<string, TSchema>) => T.Object(schema, { additionalProperties: false });
const name = T.String({ pattern: "^[A-Za-z][A-Za-z0-9_]{0,39}$" });
const tags = list(str(256));
const snapshotAsOf = T.String({ pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?Z$", maxLength: 32 });
const sections = list(one("header","navigation","banner","body","sidebar","footer","metadata"), 7);
const question = T.String({ description: "One focused question for one URL; returns ranked passages, not page offsets. May cost extra.", minLength: 1, maxLength: 2000, pattern: "\\S" });
const decisions = list(object({
  name, type: one("noul","choice","score"), instructions: str(600),
  criteria: T.Optional(list(str(250), 8)),
}), 4);

export function searchOptions(provider: SearchProviderName) {
  const common = {
    concurrency: int(1,3), strictDomains: bool,
    requestLimit: T.Integer({ minimum:1, maximum:30, description:"Maximum HTTP requests per query, including optional extraction and secondary search. Not a credit limit." }),
    timeoutMs:int(1000,180000),
    secondary: T.Union(["exa","brave","tinyfish","firecrawl","markdown_new"].map(v => T.Literal(v)), {
      description:"Opt in to one additional provider request if a single query returns too few sources. Sends the query to another service and may cost extra. Requires secondaryProviders in config.",
    }),
    minimumResults: int(1,10),
    extraction: T.Union((provider === "tinyfish" || provider === "firecrawl" ? ["discovery","included","pages"] : ["discovery","included"]).map(v => T.Literal(v)), {
      description:"Discovery returns previews; included keeps provider excerpts. Neither adds requests. Where supported, pages buys additional reads (pageLimit defaults to 3).",
    }),
  };
  switch (provider) {
    case "tinyfish": return fields({ ...common, pageLimit: int(1,10) });
    case "markdown_new": return fields({ ...common, gl: country, hl: str(10), retainImages: bool, includeDomains:tags, excludeDomains:tags });
    case "brave": return fields({
      ...common, vertical: one("context","web","news","images","videos"), candidateCount: int(1,50),
      page: int(0,9), extraSnippets: bool, operators: bool, operatorsFallback: bool,
      sourceMetadata: bool, fetchMetadata: bool, local: object({
        city: T.String({ minLength:1, maxLength:100, pattern:"^(?=.*\\S)[\\x20-\\x7e\\xa0-\\xff]+$",
          description:"City in printable Latin-1 for the location header. Use a transliteration if needed." }),
        country,
      }),
      includeDomains: tags, excludeDomains: tags,
    });
    case "firecrawl": return fields({
      ...common, vertical: one("search","developer","papers","paper","related","gov","map"),
      sources: list(one("web","news","images","alexandria"),4), safe: bool, enrichment: bool, highlights: bool,
      groupLimit: int(1,20), pageLimit: int(1,10),
      scrapeOptions: object(fields({ formats: list(T.Literal("markdown"),1), onlyMainContent: bool,
        maxAge: int(0,Number.MAX_SAFE_INTEGER), includeTags: tags, excludeTags: tags, storeInCache: bool })),
      developer: object(fields({
        repos: list(T.String({ pattern: "^[\\w.-]+/[\\w.-]+$", maxLength: 180 })), sources: list(str(100)),
        types: list(one("issue","pull_request","readme","doc"),4), passages: int(1,5), language: str(80),
        license: str(80), topic: str(80), minStars: int(0,1e8), maxStars: int(0,1e8), fork: bool, archived: bool, skills: T.Literal("only"),
      })),
      paperId: T.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,149}$" }), from: str(10), to: str(10),
      relationship:one("references","similar","citers"), jurisdiction: str(64), court: str(64), courtType:str(64),
      issuerDomain:T.String({pattern:"^[a-zA-Z0-9.-]{1,253}$"}), cites: str(150), siteUrl: str(2048), includeSubdomains: bool,
      sitemap:one("skip","only","include"),
    });
    case "exa": return fields({
      ...common, highlightQuery: str(), highlightCharacters: int(1,20000), dynamic: bool,
      highlightVerbosity: one("low","medium","high"), userLocation: country, moderation: bool,
      additionalQueries: list(str(),10), outputFields: list(name,8), decisions, snapshotAsOf,
      preset:one("publication","news","financial report"),
    });
  }
}

export function fetchOptions(provider: FetchProviderName) {
  const focus = { question, passageLimit: int(1,20), passageCharacters: int(100,20000) };
  const links = { links: bool, imageLinks: bool };
  switch (provider) {
    case "markdown_new": return {};
    case "context7": return fields({ ...focus, providerOffset: int(0,1e7), tokens: int(100,10000) });
    case "tinyfish": return fields({ ...focus, includeFullPageText: bool, conditional: bool, pageMetadata: bool, iframeLinks: bool });
    case "firecrawl": return fields({
      ...focus, ...links, includeTags: tags, excludeTags: tags, storeInCache: bool, cacheOnly: bool,
      lockdown: bool, checkPromptInjection: bool, redactPII: bool, zeroDataRetention: bool,
      pdf: object({ maxPages: int(1,100), mode: T.Optional(one("auto","fast","ocr")) }),
      product:bool,
    });
    case "exa": return fields({
      ...focus, ...links, richImageLinks: bool, verbosity: one("compact","standard","full"), linkStyle: one("full","citation"),
      includeSections: sections, excludeSections: sections, snapshotAsOf, subpages: int(1,5), subpageTarget: str(300),
    });
  }
}

export const docsOptions = fields({ mode: one("context","search"), libraries: list(str(500),4), language: str(80),
  broad: bool, exactVersion: bool, totalLimit: int(1,40) });

// Direct extension and codemode callers may bypass host JSON-schema validation.
export function checkOptions(schema: Record<string, TSchema>, input: Record<string, unknown>) {
  for (const [key, field] of Object.entries(schema)) {
    if (input[key] !== undefined && !Check(field, input[key])) throw new Error(`Invalid ${key} option.`);
  }
}

export function checkExposed(schema: { properties: Record<string, TSchema> }, input: Record<string, unknown>) {
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(schema.properties, key)) throw new Error("Unsupported parameter for this provider.");
  }
  checkOptions(schema.properties, input);
}

export function checkDates(lower: unknown, upper: unknown) {
  for (const date of [lower, upper]) {
    if (date === undefined) continue;
    if (typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0,10) !== date) throw new Error("Invalid calendar date.");
  }
  if (lower && upper && lower > upper) throw new Error("Reversed date range.");
}
