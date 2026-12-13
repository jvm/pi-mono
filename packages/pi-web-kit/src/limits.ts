import type { SearchProviderName } from "./types.js";

export const MAX_QUERY_COUNT = 5;
export const MAX_URL_COUNT = 10;
export const MAX_URL_LENGTH = 2_048;
export const MAX_NUM_RESULTS = 20;
export const DEFAULT_NUM_RESULTS = 10;
export const DEFAULT_SEARCH_CONTEXT_TOKENS = 8_192;
export const MAX_SEARCH_CONTEXT_TOKENS = 10_000;
export const MAX_OUTPUT_BYTES = 50_000;
// Bound decoded response bytes before parsing, redacting, or caching provider data.
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const MAX_FETCH_LINKS = 50;
export const MAX_FETCH_LINK_OUTPUT_BYTES = 12_500;
// Local context budget, not an upstream token target. Serialized bytes remain authoritative.
export const MAX_CODE_CONTEXT_TOKENS = 8_192;
export const DEFAULT_CODE_RESULTS = 5;
export const MAX_CODE_RESULTS = 10;
export const CODE_SEARCH_CRAWL_TIMEOUT_MS = 15_000;
export const CODE_SEARCH_TIMEOUT_MS = 45_000;
export const MAX_EXA_NOTICES = 8;
export const MAX_EXA_MESSAGE_CHARACTERS = 512;
export const MAX_EXA_AGE_HOURS = 720;
export const MAX_EXA_QUERY_CHARACTERS = 2_000;
export const MAX_EXA_HINT_CHARACTERS = 64;
export const MAX_EXA_DOMAINS = 1_200;
export const MAX_EXA_DATE_CHARACTERS = 128;
export const EXA_DATE_PATTERN = "^\\d{4}-\\d{2}-\\d{2}(?:T.*)?$";
export const SEARCH_RESULT_LIMITS: Readonly<Record<SearchProviderName, number | undefined>> = {
  exa: 100,
  brave: 50,
  firecrawl: 100,
  tinyfish: undefined,
  markdown_new: 5,
};
export const TINYFISH_MAX_PAGE = 10;
export const MAX_OFFSET = 10_000_000;
export const MAX_LIMIT = 100_000;
export const DEFAULT_FETCH_LIMIT = 30_000;
export const MULTI_FETCH_LIMIT = 8_000;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const FETCH_CACHE_MAX_ENTRIES = 100;
export const FETCH_CACHE_MAX_BYTES = 20 * 1024 * 1024;
export const FETCH_CACHE_TTL_MS = 30 * 60 * 1000;
export const FETCH_CONCURRENCY = 3;
export const MAX_FIND_TERM = 256;
export const MAX_FIND_MATCHES = 20;
export const FIND_CONTEXT = 80;

export function capSearchResultLimit(provider: SearchProviderName, requested: number): number {
  return Math.min(requested, SEARCH_RESULT_LIMITS[provider] ?? requested);
}

export function applySearchContextBudget<T extends { content?: string; passageLengths?: unknown; passageScores?: unknown }>(
  results: T[], maxCharacters: number, perSource = Infinity,
) {
  let remaining = maxCharacters;
  let remainingContentResults = results.filter((result) => typeof result.content === "string").length;
  let contextCharacters = 0;
  let omittedContextCharacters = 0;
  const bounded = results.map((result) => {
    if (typeof result.content !== "string") return result;
    const share = Math.max(0, Math.floor(remaining / remainingContentResults));
    const content = safePrefix(result.content, Math.min(share,perSource));
    remaining -= content.length;
    remainingContentResults--;
    contextCharacters += content.length;
    omittedContextCharacters += result.content.length - content.length;
    let start = 0;
    const passageRanges = Array.isArray(result.passageLengths) ? result.passageLengths.slice(0,100).flatMap((len,i) => {
      const from = start;
      start += len+1;
      return from < content.length ? [{rank:i+1,start:from,end:Math.min(from+len,content.length),truncated:from+len>content.length,
        score:Array.isArray(result.passageScores) ? result.passageScores[i] : undefined}] : [];
    }) : undefined;
    return { ...result, content, passageRanges, ...(content.length < result.content.length ? { truncated: true } : {}) };
  });
  return { results: bounded, contextCharacters, omittedContextCharacters };
}

export function clipPassageRanges(row: { content?: string; passageRanges?: unknown }) {
  const end = row.content?.length ?? 0;
  if (Array.isArray(row.passageRanges)) row.passageRanges = row.passageRanges
    .filter(p => p.start < end)
    .map(p => ({ ...p, end: Math.min(p.end,end), truncated: p.truncated || p.end > end }));
}

export function safePrefix(value: string, maxChars: number): string {
  let end = Math.min(value.length, maxChars);
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1])) end--;
  return value.slice(0, end);
}
