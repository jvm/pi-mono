# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.6.1] - 2026-12-14

- Add a package banner and explain which credentials enable web search, page fetch, library documentation, and code search.

## [0.6.0] - 2026-12-13

- Fix Firecrawl target status and redirect handling, markdown.new JSON conversion, TinyFish pagination, Brave snippet limits, Exa citation labels and Context7 version reporting.
- Add question-directed reading, source and cache provenance, conditional TinyFish reads, strict domain checks, separate discovery and extraction modes, and bounded parallel or opt-in secondary searches.
- Add Brave verticals and local places, Firecrawl indexes and map, Context7 v3 search and fetch, markdown.new search, and explicit anonymous Firecrawl access.
- Add Exa Dynamic Highlights, Deep fields and grounding, Decisions, structured page controls, subpages, EU routing and entitlement-gated snapshots. Keep `code_search` on fresh Auto.
- Report sanitized failure categories and local diagnostics. Reject ambiguous freshness settings, reversed date ranges, overlong Brave queries and unsupported scrape options instead of silently changing them. Inline Firecrawl options now require `formats: ["markdown"]`.

## [0.5.1] - 2026-12-12

- Keep in-flight requests separate across independent tool registrations.

- Recheck hard disables at HTTP dispatch, restore selections conservatively, cancel individual page requests and distinguish paths and queries ending in `/`.

## [0.5.0] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

### Added

- Automatically defer enabled web tools when native codemode is active; keep direct exposure otherwise, without an exposure setting. Add a compact discovery hint and preserve manual selections through mode switches, native-search activation, reload and session history.
- Independent `enabled: false` hard disable; retain explicit settings and CLI exclusions in both modes.
- Preserve successful queries in partial/all-failed search batches with explicit status and bounded errors.
- Bound aggregate provider HTTP requests and share equivalent in-flight fetch misses with independent waiter cancellation.
- Find literal text in cached redacted pages without another provider request.

### Fixed

- Preserve successful search queries when a later provider response disconnects during body consumption; keep cancellation, response-size limits and invalid JSON/response shapes fatal.
- Keep cached finder matches at or after the requested UTF-16 offset, including continuation inside a surrogate pair.
- Honor later `Retry-After` extensions before dispatching an already-waiting request, without retrying or extending its total HTTP deadline.

## [0.4.2] - 2026-10-25

### Fixed

- Prefer provider-enforced strict argument schemas for `library_search` and `library_docs` when supported, preventing out-of-range arguments on strict-capable routes. Preserve best-effort fallback, existing parameters, and local validation.

## [0.4.1] - 2026-10-24

### Added

- Expose bounded, validated TinyFish link and image-link arrays with omission counts, including on cached page reads.
- Report whole-snippet omissions and refinement guidance for oversized library documentation, and whole-candidate omissions for library search.
- Return bounded Exa retrieval notices to the model and emit safe request/cost/timing and warning-identifier diagnostics on a local, non-model event channel.
- Add an opt-in, bounded live comparison of fresh-only code search, general Auto/Lite search, and the separately gated Dynamic Highlights request.

### Changed

- Resolve global config through Pi's agent-directory API, including `PI_CODING_AGENT_DIR`, without weakening project trust.
- Bound streamed provider bodies to 8 MiB before parsing; account for complete serialized cache entries and stop retaining raw provider metadata.
- Reject redirects consistently for all provider API requests and reuse terminal-text sanitization across all five tools.
- Use process-keyed HMAC-SHA-256 account fingerprints for the in-memory fetch cache.
- Extract fetch/cache orchestration, range slicing, shared validation and output budgeting from the extension entry point into dedicated source modules.
- Make Exa search highlights-first even with explicit `contextTokens`; send `purpose` as top-level `objective` and retain Auto as the default.
- Validate Lite compatibility before requests, including rejection of all `maxAgeHours` values. Reject ignored crawl-date filters rather than imply they constrain results.
- **Breaking:** replace the legacy Exa `/context` code-search backend with `/search`, fixed Auto, live page fetching (`maxAgeHours: 0`), and a 15-second provider crawl timeout. No Lite, cached-only, Deep, synthesis, beta, or Agent override is accepted.
- **Breaking:** require nonblank `purpose` on Exa `web_search` and `code_search`. It maps to ordinary Search `objective` in the same request, not an Agent run.
- **Breaking:** replace code-search `tokensNum`/`"dynamic"` and the combined `response` with a bounded `contextTokens` budget and structured source results. Default to five sources, with a maximum of ten; remove legacy token/response metadata and aliases.

### Fixed

- Preserve TinyFish/Firecrawl requested identities through redirect collisions, partial failures, Exa fallback and cache reads.
- Keep markdown.new's request deadline active until its body is consumed, including on Exa fallback paths.
- Preserve full search/fetch source URLs under output limits; reduce evidence or omit records instead of shortening identities.
- Bound search display titles separately so one oversized title cannot hide smaller ranked sources.
- Keep complete documentation examples and their token metadata together instead of silently reducing oversized code to 1,000 characters.
- Preserve TinyFish upper-only date/year filters and reorder endpoints only when both are present.
- Translate Exa freshness into fallback-native controls; skip uncontrolled fallbacks and keep forced-live responses out of cached-only cache keys.
- Trigger fallback only for structured failures or empty content, not error-like phrases in valid page prose.
- Render library search, library documentation, and code search as compact summaries with ranked candidates or source lists on expansion, instead of wrapping raw JSON across the terminal. Include pending, empty, error, and output-limit states without changing model-facing results.
- Preserve complete code-search source URLs and useful excerpts within the serialized 50,000-byte budget, with exact result/context omission counts. Refill the evidence budget after dropping oversized source metadata. Do not silently collapse oversized evidence to 1,000 characters.
- Never use text/summary-only fallbacks as code evidence or locally cache code-search responses. Count unusable/no-excerpt sources, and surface failures without automatic stale or legacy fallback.
- Respect Exa Contents per-URL failure statuses and preserve requested document identities through redirects, fallback retrieval, and caching. Never reuse another URL's result for a missing or failed page.
- Reject explicit Exa freshness limits outside -1–720 hours and cap millisecond-to-provider conversion at 720 hours without weakening the caller's freshness requirement.
- Declare Exa query, mode/category, domain-array, and publication-date limits in the tool schema to match runtime validation.
- Apply JSON request deadlines through response-body consumption and use controlled cancellation errors instead of exposing raw abort reasons.
- Mask configured credentials before provider snippet cuts, local search/code budgets, manual evaluation excerpt cuts, and cached page range slicing, so a truncation boundary cannot reveal a credential prefix.

## [0.4.0] - 2026-10-09

### Added

- Declare bounded structured results for all five research tools, plus `web` namespace discovery and behavior annotations. Codemode now receives typed objects without `JSON.parse`; direct JSON text remains available.

### Fixed

- Project provider responses to public fields and mask credentials consistently across text, structured data, details and progress. Omit arbitrary metadata, Context7 rules and raw backend error bodies.
- Restrict Basic/Bearer masking to authorization-header values so ordinary authentication documentation remains readable, while short header credentials stay masked.
- Honor explicit default-tool exclusions during late registration and retain manual deactivation across reload instead of force-activating optional research tools.
- Activate newly available optional tools when credentials arrive on reload, including existing positive selections, without reactivating previously disabled tools. Remember only fixed tool names in non-model session metadata; older sessions without that history use a conservative first-reload fallback.
- Reject cancelled calls even when a provider converts cancellation into per-page failure data.

### Changed

- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.

## [0.3.0] - 2026-08-31

### Changed

- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.
- Treat `web_search.numResults` as a provider-agnostic desired limit, cap it to each provider's service constraints, and report requested, effective, returned, and omitted counts.
- Add provider-agnostic `contextTokens` and `purpose` search controls, preserve provider-native grounding content, and allocate one bounded context budget across ranked results.
- Use adaptive extraction: native Exa/Brave context is retained automatically, while TinyFish fetch and Firecrawl scrape-on-search run only when expanded context is requested.
- Expose documented TinyFish search/fetch controls and Brave LLM Context controls.
- Add provider-agnostic `maxAgeMs`, pass refresh/cache intent through to Exa, TinyFish, and Firecrawl, and request complete bounded pages from Exa fetch.

### Fixed

- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.
- Paginate TinyFish searches instead of sending its ignored `limit` parameter.
- Send markdown.new's documented `retain_images` field and report its response metadata.
- Match TinyFish fetch responses and per-URL errors by canonical URL instead of response position.

### Removed

- Remove the Exa MCP search/fetch surface and make the direct Exa API the default. Existing `exa_mcp` configurations must select `exa` and provide `EXA_API_KEY`.

## [0.2.4] - 2026-07-28

### Changed

- Rewrite `library_search`, `library_docs`, `web_search`, and `code_search` prompts so `library_docs` is the default for versioned library/framework/SDK docs (even familiar libraries), `library_search` is reserved for inspecting candidate matches, and `web_search`/`code_search` defer to it. Removes the "ambiguous library" wording that suppressed calls to well-known libraries. The `web_search`/`code_search` deferrals are emitted only when Context7 is configured, so installations without `CONTEXT7_API_KEY` are unaffected. Provider behavior and tool schemas are unchanged.

## [0.2.3] - 2026-07-17

### Fixed

- Honor project-local config only after Pi confirms project trust.
- Keep structured tool output valid JSON under the 50KB limit with continuation metadata.
- Derive opaque cache scopes from full API keys and hide internal cache keys from tool output.
- Prevent provider fetch results from being assigned to more than one requested URL.
- Remove the stale package-local lockfile in favor of the monorepo root lockfile.

## [0.2.2] - 2026-07-01

### Changed

- Update Pi core development dependencies for Pi 0.80 compatibility.

## [0.2.1] - 2026-06-14

### Changed

- Simplify provider, configuration, cache, and URL handling while preserving the public tool surface.

## [0.2.0] - 2026-06-13

### Added

- Add `library_search` and `library_docs` tools backed by Context7.
- Add `code_search` backed by Exa Code.
- Gate optional developer-search tool registration on API key availability.

## [0.1.6] - 2026-06-06

### Changed

- Extract install telemetry to separate `src/install-telemetry.ts` module for consistency with monorepo guidelines.
- Add root `index.ts` re-export and fix `pi.extensions` path to `./index.ts`.
- Update `peerDependencies` to use `*` for Pi core packages.
- Add Pi core packages to `devDependencies` for type checking.
- Update `author` field to full name.

## [0.1.5] - 2026-05-20

### Changed

- Moved package source to the `jvm/pi-mono` monorepo.
- Updated npm metadata to point at the monorepo package directory.

## [0.1.4] - 2026-05-10

### Fixed

- Suppress install/update telemetry in CI environments, including GitHub Actions.

## [0.1.3] - 2026-05-10

### Added

- Install/update telemetry, gated by Pi telemetry/offline settings and deduplicated per package version.

## [0.1.2] - 2026-05-09

### Changed

- Deduplicated `mapFetchResults` between extension and fallback provider; extension now imports the shared implementation.
- Replaced `existsSync` + `readFileSync` with a single `readFileSync` in a try/catch to eliminate TOCTOU race in config loading.
- Replaced nested ternary for `requireKey` env-var names with a lookup object.
- Replaced magic number `10` with `DEFAULT_NUM_RESULTS` in Exa, Exa MCP, and Firecrawl providers; replaced `10` with `MAX_URL_COUNT` in TinyFish.
- Fixed `urlsMatch` to compute `canonicalWebUrl` once per URL instead of twice.
- Moved `nextId` JSON-RPC counter from module scope to `ExaMcpProvider` instance to avoid ID conflicts across concurrent instances.
- Removed unused `_query` parameter from internal `normalizeSearch` in Exa MCP provider.
- Replaced O(n) completed-count recomputation in progress tracking with O(1) increment.
- Cached `buildCacheKey` results in `fetchWithCache` to avoid redundant URL parsing per fetched page.
- Replaced nested ternary chains in `providerScope` and `renderProgress` with lookup objects.

## [0.1.1] - 2026-05-09

### Fixed

- Show the Pi extension as `pi-web-kit` instead of `pi-web-kit:pi-web-kit` in the startup extensions list.

## [0.1.0] - 2026-05-09

### Added

- Initial `pi-web-kit` package with `web_search` and `web_fetch` Pi tools.
- Search providers: `exa_mcp`, `exa`, `tinyfish`, `brave`, and `firecrawl`.
- Fetch providers: `exa_mcp`, `exa`, `tinyfish`, `markdown_new`, and `firecrawl`.
- Provider-specific tool schemas, startup-provider mismatch guidance, and CLI provider override flags.
- In-memory fetch cache with TTL, LRU eviction, max entry count, max byte count, and fetch-affecting cache keys.
- URL validation and normalization for HTTP(S)-only URLs, credential rejection, fragment stripping, duplicate removal, and URL count/length caps.
- Request limits, bounded provider concurrency, fetch timeouts, and robust provider result mapping for canonicalized or redirected URLs.
- Tests for config precedence, provider behavior, cache safety, URL validation, concurrency, timeouts, and tool behavior.
- GitHub-ready project docs, issue templates, CI, and npm provenance publishing workflow.
