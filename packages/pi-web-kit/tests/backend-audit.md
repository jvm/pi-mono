# Backend audit: implementation record

The numbers match the 53 recommendations in the backend review. Items 01–50
are implemented in the five existing tools. Restrictions and rejected subparts
are noted below. Items 51–53 are exclusions, not unfinished endpoints.

Run `npm test -w packages/pi-web-kit` from the repository root.
`advanced.test.mjs` exercises the registered tools, wire requests, public
schemas, redaction and output budgets with deterministic provider responses.
`providers.test.mjs`, `coordinator.test.mjs`, `exa-upgrade.test.mjs` and the
release-hardening suite cover adapter and shared transport behavior.

## Correctness and shared behavior

01. **Firecrawl targets:** inspect success, errors and target HTTP status on direct, inline and fallback reads. Preserve the requested URL and prefer the validated final URL. Do not cache error documents.
02. **markdown.new conversion:** validate JSON envelopes by response MIME type. Keep plain text intact. Expose method and token estimates, not the wrapper.
03. **Context7 version:** report requested, served, verification and exactness separately. Show a warning on substitution; `exactVersion` rejects it.
04. **TinyFish pagination:** treat `total_results` as page-local. Stop on empty, satisfied, repeated stalls or page/request limit. Keep earlier hits on operational failures. Preserve query-string slashes.
05. **Brave snippet limits:** enforce total and per-source limits locally. Report omissions; do not send ignored controls.
06. **Exa labels:** keep host, author and publication date separate. Project only selected publication entities, not personal profiles.
07. **Firecrawl evidence:** retain included highlights from descriptions when no richer evidence exists. `highlights: false` leaves a preview.
08. **Page questions:** return bounded, ranked passages on Exa, TinyFish, Firecrawl and Context7. One URL, independent cache identity, no fabricated page offsets or implicit full-page retry.
09. **Provenance:** preserve serving provider, time, final URL, available status and fallback reason on page, cache and literal-find results. `fallbackProviders: []` disables fallback.
10. **Freshness:** reject mixed units, round toward fresher data and preserve cached-only, refresh and zero-age semantics. `find` never fetches.
11. **Extraction:** explicit discovery/included/pages modes, selected-page limit, fair context/byte allocation, source identities and omission counts. Keep legacy `contextTokens` behavior when no mode is supplied.
12. **Scope:** describe unsupported purpose hints. Check parsed host/path boundaries on original and final sources in strict mode. Surface filtering and relaxation.
13. **Failures and budgets:** classify transport, quota, credits, throttling, safety, policy, no-match and partial failures. Expose bounded retry timing. Limit requests, pages, deadlines and result counts separately. No automatic retry. A hard currency limit is not enforceable from post-request billing; use provider account limits.
14. **Diagnostics:** local events carry request timing, bytes, cache hits, modes, omissions and available reported charges. Do not estimate unreported fees. Transport admission follows account and origin, not request method.

## Provider controls

15. **TinyFish sources:** map site, publisher, authors, venue, citation count, year, dates, PDF URL and original rank.
16. **TinyFish filters:** bound inputs and reject impossible dates, reversed ranges and incompatible paper, calendar and recency controls.
17. **TinyFish highlights:** accept passages with null page text. Bound the first passage too. Full page text is optional.
18. **TinyFish revalidation:** replay ETag or Last-Modified only for the same variant at zero TTL. A missing or evicted body never becomes a successful unchanged result.
19. **TinyFish selectors:** expose bounded unmatched/candidate selectors, canonical URL, iframe links and selected metadata. Do not follow links.
20. **Brave query:** reject over 600 characters or 75 words instead of clipping. Pin Context GET and POST to `2026-07-31`.
21. **Brave sources:** join grounding by URL, not position. Separate source age and fetch timestamp; support source-only responses.
22. **Brave operators:** explicit operator and relaxation controls, explicit Goggles and local domain checks. No implicit profile.
23. **Context7 v2:** accept language and range preferences, validate conflicting pins, retain snippet rank, generation date and library, and support a combined limit.
24. **Context7 v3 fetch:** separate provider continuation from local range reads. Preserve screening warnings and distinguish relevance, missing, unsafe and blocked responses.
25. **Exa targeting:** separate the ranking objective from `highlightQuery` and the locally enforced highlight budget. Use a page question for known URLs.
26. **Exa structure:** expose verbosity, sections, link style and bounded extras. Indicate the upstream text ceiling independently of local continuation.
27. **Firecrawl search:** validate query length, hostname filters and solo categories. Replace arbitrary scrape options with an explicit Markdown allowlist. Reject arbitrary actions, tools, credentials and headers.
28. **Firecrawl developer:** support scoped repositories, doc sources, types, passages, language, license, stars, topic, fork, archive and skill filters. Retain indexing and partial signals. Do not alter Exa code search.
29. **Firecrawl scrape:** support tags, links, images, cache state, writes, `cacheOnly` (`minAge: 1`), lockdown and targeted highlights. No live retry on cache misses.

## Additional retrieval paths

30. **Secondary search:** require configuration and a per-call choice. Run one bounded request only on insufficient results. Fuse canonical URLs by reciprocal rank, preserve provenance and prefer diverse sources over duplicate text.
31. **Evidence:** stable source IDs, ranks, local passage ranges, evidence labels and truncation markers. Verify quotes with the cache-only literal finder, not generated positions.
32. **Throughput:** opt-in bounded concurrency, ordered results, shared account admission, cancellation and scoped in-flight deduplication. No persistent search history.
33. **Context7 v3 search:** one call with up to four library hints, optional broad context, version, language, search status and per-snippet library. No automatic v2 retry.
34. **Brave candidates:** cap the candidate pool independently of returned URLs. No default increase: the comparison showed no benefit on the test query.
35. **Brave verticals:** select web, news, images or videos directly. Return URLs and metadata, not media bytes or reuse claims.
36. **Brave local:** user-supplied city and country only. Keep at most ten places separately; no location inference or place follow-up.
37. **Firecrawl research:** discover papers, read by ID or query related work with explicit intent. Keep publication, license, passage and relationship signals.
38. **Firecrawl government:** route government queries explicitly, filter by jurisdiction, court, citation and issuer, and cap citation lists. No dedicated date parameter in the reviewed API; include the date in the query and verify the authoritative record.
39. **Firecrawl groups:** round-robin typed source groups under group and total limits. Project price/company data and safe catalogue identifiers separately. Never execute catalogue instructions.
40. **Firecrawl map:** constrain URL, sitemap and subdomains; validate returned origins. Mapping does not fetch the results.
41. **Firecrawl policies:** support bounded URL-based PDFs, product extraction, host policy, lockdown, PII, injection and retention controls. No file uploads, arbitrary schemas, browser actions or external tool calls. Provider policy flags are not guarantees.
42. **Exa Dynamic Highlights:** explicit beta header and verbosity, incompatible with fixed length. No claim that dynamic always improves recall.
43. **Exa Deep:** one investigation, bounded additional queries and string fields, extended deadline. Return generated fields and grounding separately from excerpts.
44. **Exa preferences:** country, moderation, validated presets and visible relaxation warnings. Soft preferences are not hard filters.
45. **Exa subpages:** one explicit parent, up to five same-origin children with distinct IDs, URLs and bounded content. No automatic traversal.
46. **Exa Decisions:** bounded `noul`, `choice` and `score` questions. Preserve uncertainty and refusals; never use a score to trigger spending or suppress sources.
47. **Exa EU:** separate host, environment key, cache and diagnostics. Disable unsupported modes and cross-provider fallback. Contract-tested; no EU account used.
48. **Exa snapshots:** explicit entitlement setting and timestamp, rolling window, isolated cache, no conflicting live policy or fallback. Contract-tested; the live account returned 403, so historical retrieval was not verified.
49. **markdown.new search:** explicit public profile, at most five conversions. Join by URL, omit duplicate combined text, report extraction failures. No implicit search fallback.
50. **Firecrawl anonymous:** explicit configuration only. No credential header, anonymous fallback or keyless retry. Still a remote service with quotas.

## Excluded from these read-only tools

51. **TinyResearch, TinySet and monitoring:** persistent jobs need lifecycle, cost approval, cancellation, progress and artifact handling. A synchronous read cannot provide those guarantees.
52. **Brave Answers, autocomplete and payments:** separate generated-answer attribution and billing, interactive query editing and payment authorization do not belong in source retrieval. No silent rewriting or automatic payment.
53. **Agents, crawls, subscriptions and writes:** separate credentials, durable state, data retention and side effects conflict with the five read-only contracts. No background job or write endpoint was invoked.

## Live smoke versus fixtures

The registered-tool smoke used public Node.js, Next.js and Example Domain
inputs. It exercised the six providers, all four question adapters, TinyFish
conditional reads, Firecrawl's HTTP 200 / target 404 case, Context7 patch
substitution and the keyless converter/search. Live results are not a quality
benchmark. Account-specific safety, retention, entitlement, billing and quota
behavior cannot be certified by mocks. Do not enable a paid or public mode
merely to run the test suite.
