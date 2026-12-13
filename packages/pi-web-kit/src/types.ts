export type SearchProviderName = "exa" | "tinyfish" | "brave" | "firecrawl" | "markdown_new";
export type FetchProviderName = "exa" | "tinyfish" | "markdown_new" | "firecrawl" | "context7";
export type FetchFormat = "markdown" | "html" | "json";

export interface WebKitConfig {
  enabled: boolean;
  provider_search: SearchProviderName;
  provider_fetch: FetchProviderName;
  fallbackProviders?: Array<"tinyfish" | "firecrawl" | "markdown_new">;
  secondaryProviders?: SearchProviderName[];
  exaRegion?: "us" | "eu";
  firecrawlAnonymous?: boolean;
  allowSnapshots?: boolean;
  firecrawlHosts?: string[];
  apiKeys: Partial<Record<"exa" | "tinyfish" | "brave" | "firecrawl" | "context7", string>>;
  markdownNew: { method: "auto" | "ai" | "browser"; retainImages: boolean };
}

export interface SearchInput {
  query: string;
  numResults?: number;
  contextTokens?: number;
  purpose?: string;
  extraction?: "discovery" | "included" | "pages";
  pageLimit?: number;
  strictDomains?: boolean;
  includeDomains?: string[];
  excludeDomains?: string[];
  secondary?: SearchProviderName;
  minimumResults?: number;
  vertical?: string;
  snapshotAsOf?: string;
  highlightQuery?: string;
  highlightCharacters?: number;
  [key: string]: unknown;
}

export interface WebSearchResult {
  provider: SearchProviderName;
  query: string;
  effectiveResultLimit?: number;
  notices?: ExaNotice[];
  omittedNoticeCount?: number;
  omittedNoContentCount?: number;
  omittedResultCount?: number;
  omittedSnippetCount?: number;
  supplements?: Record<string, unknown>;
  results: Array<{ title?: string; url: string; snippet?: string; content?: string; contentFormat?: "markdown" | "text"; siteName?: string; publishedDate?: string; position?: number;
    fetchedUrl?: string; author?: string; group?: string; evidence?: string; sourceId?: string;
    providers?: string[]; passages?: Passage[]; [key: string]: unknown }>;
}

export type Passage = { text: string; rank: number; heading?: string; relevance?: number };
export type Validators = { etag?: string; lastModified?: string };

export interface ExaNotice {
  code: string;
  message: string;
  path?: string;
}

/** Non-model diagnostics: no queries, page text, headers, or warning messages. */
export interface ExaDiagnostic {
  region?: "eu" | "us";
  endpoint: "/search";
  durationMs: number;
  requestId?: string;
  searchType?: string;
  searchTime?: number;
  costDollars?: number;
  warnings?: Array<{ code: string; path?: string }>;
  omittedWarningCount?: number;
  error?: "http" | "timeout" | "cancelled" | "invalid-response" | "network";
  httpStatus?: number;
}

export type ExaDiagnosticSink = (diagnostic: ExaDiagnostic) => void;

export interface FetchInput {
  question?: string;
  passageLimit?: number;
  passageCharacters?: number;
  validators?: Validators;
  snapshotAsOf?: string;
  /** Internal per-URL lifetimes for providers that dispatch separate requests. */
  urlSignals?: ReadonlyMap<string, AbortSignal>;
  url?: string;
  urls?: string[];
  offset?: number;
  limit?: number;
  refresh?: boolean;
  maxAgeMs?: number;
  format?: FetchFormat;
  links?: boolean;
  imageLinks?: boolean;
  purpose?: string;
  ttl?: number;
  perUrlTimeoutMs?: number;
  includeSelectors?: string[];
  excludeSelectors?: string[];
  [key: string]: unknown;
}

export interface WebFetchResult {
  provider: FetchProviderName;
  // Internal association survives canonical redirects; never projected as raw metadata.
  results: Array<{ url: string; requestedUrl?: string; content?: string; format?: FetchFormat; title?: string;
    links?: unknown; imageLinks?: unknown; metadata?: Record<string, unknown>; error?: string;
    servedBy?: FetchProviderName; details?: Record<string, unknown>; passages?: Passage[]; validators?: Validators; notModified?: boolean }>;
}

export interface Context7LibrarySearchInput {
  libraryName: string;
  query?: string;
  fast?: boolean;
  limit?: number;
}

export interface Context7LibrarySearchResult {
  provider: "context7";
  libraryName: string;
  query: string;
  searchFilterApplied?: boolean;
  results: Array<{
    id: string;
    title?: string;
    description?: string;
    branch?: string;
    lastUpdateDate?: string;
    state?: string;
    totalTokens?: number;
    totalSnippets?: number;
    stars?: number;
    trustScore?: number;
    benchmarkScore?: number;
    versions?: string[];
  }>;
}

export interface Context7ContextInput {
  mode?: "search" | "context";
  libraries?: string[];
  language?: string;
  broad?: boolean;
  exactVersion?: boolean;
  totalLimit?: number;
  libraryId: string;
  query: string;
  version?: string;
  type?: "json";
  fast?: boolean;
  limit?: number;
}

export interface Context7DocsResult {
  version?: { requested?: string; served?: string; status?: string; libraryId?: string; exactMatch: boolean;
    libraries?: Array<{ requested?: string; served?: string; status?: string; libraryId?: string }> };
  localOmittedCode?: number;
  localOmittedInfo?: number;
  warning?: string;
  searchStatus?: string;
  searchReason?: string;
  searchVersion?: string;
  omittedCodeSnippetCount?: number;
  omittedInfoSnippetCount?: number;
  provider: "context7";
  libraryId: string;
  query: string;
  codeSnippets: Array<{
    codeTitle?: string;
    codeDescription?: string;
    codeLanguage?: string;
    codeTokens?: number;
    codeId?: string;
    pageTitle?: string;
    sourceFile?: string;
    isDynamic?: boolean;
    codeList?: Array<{ language: string; code: string }>;
  }>;
  infoSnippets: Array<{ pageId?: string; breadcrumb?: string; content: string; contentTokens?: number }>;
  rules?: unknown;
}

export interface ExaCodeInput {
  query: string;
  purpose: string;
  numResults?: number;
  contextTokens?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
}

export interface ExaCodeResult {
  provider: "exa";
  query: string;
  searchType: "auto";
  maxAgeHours: 0;
  requestedResultLimit: number;
  effectiveResultLimit: number;
  requestedContextTokens?: number;
  effectiveContextTokens: number;
  contextCharacters: number;
  omittedContextCharacters?: number;
  resultCount: number;
  omittedResultCount?: number;
  omittedNoContentCount?: number;
  notices?: ExaNotice[];
  omittedNoticeCount?: number;
  results: WebSearchResult["results"];
}

export interface SearchProvider {
  search(input: SearchInput, signal?: AbortSignal): Promise<WebSearchResult>;
}

export interface FetchProvider {
  fetch(input: FetchInput, signal?: AbortSignal): Promise<WebFetchResult>;
}
