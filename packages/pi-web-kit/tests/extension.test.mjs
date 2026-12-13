import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension, { buildCacheKey, buildCodeSearchSchema, buildFetchSchema, buildLibraryDocsSchema, buildLibrarySearchSchema, buildSearchSchema, fetchWithCache, jsonToolResult, pageSlice } from "../extensions/index.ts";

const propNames = (schema) => Object.keys(schema.properties ?? {}).sort();

test("a restored branch without metadata does not inherit another branch's selection", () => {
  const handlers = new Map();
  let active = [];
  extension({
    registerFlag() {}, getFlag() {}, registerTool() {}, getActiveTools: () => active,
    setActiveTools: tools => { active = tools; },
    on(name, fn) { handlers.set(name, fn); },
  });
  const ctx = { cwd: tmpdir(), sessionManager: { getBranch: () => [] } };
  handlers.get("session_start")({ reason: "startup" }, ctx);
  assert.ok(active.includes("web_search"));
  for (const reason of ["fork", "resume", "tree"]) {
    active = ["web_fetch"];
    handlers.get(reason === "tree" ? "session_tree" : "session_start")({ reason }, ctx);
    assert.deepEqual(active, ["web_fetch"]);
  }
});

test("active search schemas are provider-tailored", () => {
  assert.equal(buildSearchSchema("exa").properties.numResults.maximum, undefined);
  assert.equal(buildSearchSchema("exa").properties.contextTokens.maximum, undefined);
  assert.equal(buildSearchSchema("brave").properties.maxUrls.maximum, undefined);
  assert(propNames(buildSearchSchema("firecrawl")).includes("scrape"));
  assert(propNames(buildSearchSchema("firecrawl")).includes("scrapeOptions"));
  assert(propNames(buildSearchSchema("firecrawl")).includes("includeDomains"));
});

test("active fetch schemas are provider-tailored", () => {
  assert(propNames(buildFetchSchema("tinyfish")).includes("format"));
  assert(propNames(buildFetchSchema("tinyfish")).includes("links"));
  assert(propNames(buildFetchSchema("tinyfish")).includes("imageLinks"));
  assert(propNames(buildFetchSchema("markdown_new")).includes("method"));
  assert(propNames(buildFetchSchema("markdown_new")).includes("retainImages"));
  assert(propNames(buildFetchSchema("exa")).includes("maxAgeHours"));
});

test("missing trust API defaults to untrusted and repeated session starts do not duplicate tools", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  writeFileSync(join(cwd, ".pi-web-kit.json"), JSON.stringify({ provider_fetch: "markdown_new" }));
  const tools = [];
  let sessionStart;
  extension({
    registerFlag() {},
    getFlag() { return undefined; },
    registerTool(tool) { tools.push(tool); },
    on(name, handler) { if (name === "session_start") sessionStart = handler; },
  });
  sessionStart({}, { cwd });
  sessionStart({}, { cwd });
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  assert(names.includes("web_fetch"));
  assert(names.includes("web_search"));
  assert(!propNames(tools.find((tool) => tool.name === "web_fetch").parameters).includes("method"));
});

test("changed session config refreshes provider-tailored tools", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  writeFileSync(join(cwd, ".pi-web-kit.json"), JSON.stringify({ provider_fetch: "markdown_new" }));
  const tools = [];
  let sessionStart;
  extension({
    registerFlag() {},
    getFlag() { return undefined; },
    registerTool(tool) { tools.push(tool); },
    on(name, handler) { if (name === "session_start") sessionStart = handler; },
  });
  sessionStart({}, { cwd, isProjectTrusted: () => false });
  sessionStart({}, { cwd, isProjectTrusted: () => true });
  const fetchTools = tools.filter((tool) => tool.name === "web_fetch");
  assert.equal(fetchTools.length, 2);
  assert(!propNames(fetchTools[0].parameters).includes("method"));
  assert(propNames(fetchTools[1].parameters).includes("method"));
});

test("session config changes disable retained research definitions when keys disappear", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  const configPath = join(cwd, ".pi-web-kit.json");
  const tools = new Map();
  let active = [];
  let sessionStart;
  extension({
    registerFlag() {},
    getFlag() { return undefined; },
    registerTool(tool) { tools.set(tool.name, tool); if (tool.defaultActive !== false) active.push(tool.name); },
    getActiveTools() { return active; },
    setActiveTools(names) { active = names; },
    on(name, handler) { if (name === "session_start") sessionStart = handler; },
  });
  writeFileSync(configPath, JSON.stringify({ apiKeys: { exa: "synthetic", context7: "synthetic" } }));
  sessionStart({}, { cwd, isProjectTrusted: () => true });
  assert.ok(active.includes("library_docs") && active.includes("code_search"));
  writeFileSync(configPath, JSON.stringify({ apiKeys: { exa: "", context7: "" } }));
  sessionStart({}, { cwd, isProjectTrusted: () => true });
  assert.ok(tools.has("library_docs"), "the host can retain an inactive definition");
  assert.ok(!active.includes("library_docs") && !active.includes("code_search"));
});

test("automatic exposure tolerates malformed native default selections without bypassing valid negatives", () => {
  for (const defaults of [null, "codemode", [null, 1, "+web_search", "-web_fetch"]]) {
    const tools = new Map();
    let start;
    extension({
      registerFlag() {},
      getFlag() {},
      getActiveTools: () => ["codemode"],
      setActiveTools() {},
      getSettings: () => ({ defaultTools: defaults }),
      registerTool: tool => tools.set(tool.name, tool),
      on(name, handler) { if (name === "session_start") start = handler; },
    });
    start({}, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => false });
    assert.equal(tools.get("web_search").exposure, "deferred");
    assert.equal(tools.get("web_fetch").exposure, Array.isArray(defaults) ? "hidden" : "deferred");
  }
});

test("configuration errors do not publish raw JSON containing credentials", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  writeFileSync(join(cwd, ".pi-web-kit.json"), '{"private-configuration-value": not-valid-json}');
  assert.throws(() => registerWithFlags({}, { cwd, trusted: true }),
    { message: "Web configuration is invalid. Check provider names, flags and config JSON." });
});

test("project config controls tool schemas only for trusted projects", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  writeFileSync(join(cwd, ".pi-web-kit.json"), JSON.stringify({ provider_fetch: "markdown_new" }));
  const trusted = registerWithFlags({}, { cwd, trusted: true }).find((tool) => tool.name === "web_fetch");
  const untrusted = registerWithFlags({}, { cwd, trusted: false }).find((tool) => tool.name === "web_fetch");
  assert(propNames(trusted.parameters).includes("method"));
  assert(!propNames(untrusted.parameters).includes("method"));
});

test("CLI fetch provider override controls startup schema", () => {
  const oldTelemetry = process.env.PI_TELEMETRY;
  process.env.PI_TELEMETRY = "0";
  try {
    const tools = [];
    let sessionStart;
    const pi = {
      registerFlag() {},
      getFlag(name) { return name === "web-provider-fetch" ? "markdown_new" : undefined; },
      registerTool(tool) { tools.push(tool); },
      on(name, handler) { if (name === "session_start") sessionStart = handler; },
    };
    extension(pi);
    sessionStart({}, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true });
    const fetchTool = tools.find((t) => t.name === "web_fetch");
    assert(fetchTool);
    assert(propNames(fetchTool.parameters).includes("method"));
    assert(propNames(fetchTool.parameters).includes("retainImages"));
  } finally {
    if (oldTelemetry === undefined) delete process.env.PI_TELEMETRY;
    else process.env.PI_TELEMETRY = oldTelemetry;
  }
});

test("cache keys include canonical URL and config-derived fetch defaults", () => {
  const a = buildCacheKey("markdown_new", "https://example.com/page#frag", {}, { markdownNew: { method: "auto", retainImages: false } });
  const b = buildCacheKey("markdown_new", "https://example.com/page", {}, { markdownNew: { method: "browser", retainImages: false } });
  assert.notEqual(a, b);
  assert(a.endsWith("https://example.com/page"));
  assert.notEqual(buildCacheKey("firecrawl", "https://e.test", {}, {}), buildCacheKey("firecrawl", "https://e.test", { onlyMainContent: false }, {}));
});

test("range metadata includes previous/next and offset truncation", () => {
  const result = pageSlice({ provider: "exa", cacheKey: "k", url: "https://u.test", content: "abcdef", format: "markdown", fetchedAt: 1 }, 2, 2, true, false);
  assert.equal(result.content, "cd");
  assert.deepEqual(result.range, { offset: 2, limit: 2, returned: 2, total: 6, truncated: true, hasPrevious: true, hasNext: true, nextOffset: 4 });
  assert.equal(result.cacheKey, undefined);
});

test("search schema rejects unknown properties in principle", () => {
  assert.equal(buildSearchSchema("exa").additionalProperties, false);
  assert.equal(buildFetchSchema("firecrawl").additionalProperties, false);
  assert.equal(buildFetchSchema("firecrawl").properties.waitFor.minimum, 0);
  assert.equal(buildLibrarySearchSchema().additionalProperties, false);
  assert.equal(buildLibraryDocsSchema().additionalProperties, false);
  assert.equal(buildCodeSearchSchema().additionalProperties, false);
});

// Developer-search tools are intentionally registered only when their API keys
// exist so agents do not spend prompt tokens on unavailable capabilities.
// This test scrubs the relevant process env keys for deterministic startup.
test("developer-search tools are hidden unless backing API keys are available", () => {
  const oldExa = process.env.EXA_API_KEY;
  const oldContext7 = process.env.CONTEXT7_API_KEY;
  try {
    delete process.env.EXA_API_KEY;
    delete process.env.CONTEXT7_API_KEY;
    assert.deepEqual(registerWithFlags({}).map((t) => t.name).sort(), ["web_fetch", "web_search"]);

    process.env.CONTEXT7_API_KEY = "ctx7sk_test";
    assert.deepEqual(registerWithFlags({}).map((t) => t.name).sort(), ["library_docs", "library_search", "web_fetch", "web_search"]);

    process.env.EXA_API_KEY = "exa-test";
    assert.deepEqual(registerWithFlags({}).map((t) => t.name).sort(), ["code_search", "library_docs", "library_search", "web_fetch", "web_search"]);
  } finally {
    if (oldExa === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = oldExa;
    if (oldContext7 === undefined) delete process.env.CONTEXT7_API_KEY;
    else process.env.CONTEXT7_API_KEY = oldContext7;
  }
});

// Regression: web_search and code_search may only defer to library_docs when
// library_docs is actually registered (CONTEXT7_API_KEY set). Otherwise they
// would steer documentation requests toward a missing tool and, for web_search,
// exclude library topics from its own lane.
test("library_docs deferral guidance only appears when Context7 is configured", () => {
  const oldExa = process.env.EXA_API_KEY;
  const oldContext7 = process.env.CONTEXT7_API_KEY;
  const defers = (tool) => (tool?.promptGuidelines ?? []).some((g) => g.includes("library_docs"));
  try {
    delete process.env.EXA_API_KEY;
    delete process.env.CONTEXT7_API_KEY;
    let web = registerWithFlags({}).find((t) => t.name === "web_search");
    assert(!defers(web), "web_search must not defer to library_docs when Context7 is absent");
    assert((web.promptGuidelines ?? []).every((g) => !g.includes("non-library")), "web_search must stay usable for library docs when Context7 is absent");

    process.env.EXA_API_KEY = "exa-test";
    const code = registerWithFlags({}).find((t) => t.name === "code_search");
    assert(!defers(code), "code_search must not defer to library_docs when Context7 is absent");

    process.env.CONTEXT7_API_KEY = "ctx7sk_test";
    const tools = registerWithFlags({});
    assert(defers(tools.find((t) => t.name === "web_search")), "web_search defers to library_docs when Context7 is present");
    assert(defers(tools.find((t) => t.name === "code_search")), "code_search defers to library_docs when Context7 is present");
  } finally {
    if (oldExa === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = oldExa;
    if (oldContext7 === undefined) delete process.env.CONTEXT7_API_KEY;
    else process.env.CONTEXT7_API_KEY = oldContext7;
  }
});

test("web_search returns grouped multi-query output with bounded details", async () => {
  const oldKey = process.env.EXA_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.EXA_API_KEY = "test-key";
  const tools = registerWithFlags({});
  const searchTool = tools.find((t) => t.name === "web_search");
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.numResults, 100);
    return new Response(JSON.stringify({ results: [{ title: body.query, url: `https://example.com/${body.query}` }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const out = await searchTool.execute("id", { queries: ["one", "two"], purpose: "Find sources", numResults: 101 }, undefined, undefined, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true });
    const parsed = JSON.parse(out.content[0].text);
    assert.deepEqual(parsed.queries.map((q) => q.query), ["one", "two"]);
    assert.equal(parsed.queries[0].requestedResultLimit, 101);
    assert.equal(parsed.queries[0].effectiveResultLimit, 100);
    assert.equal(parsed.queries[0].resultCount, 1);
    assert.equal(out.details.queries[0].resultCount, 1);
    assert.equal(out.details.queries[0].results[0].snippet, undefined);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.EXA_API_KEY;
    else process.env.EXA_API_KEY = oldKey;
  }
});

test("web_search applies one provider-agnostic context budget", async () => {
  const oldKey = process.env.BRAVE_SEARCH_API_KEY;
  const oldFetch = globalThis.fetch;
  process.env.BRAVE_SEARCH_API_KEY = "test-key";
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).searchParams.get("maximum_number_of_tokens"), "10000");
    return new Response(JSON.stringify({ grounding: { generic: [
      { title: "One", url: "https://one.test", snippets: ["a".repeat(30_000)] },
      { title: "Two", url: "https://two.test", snippets: ["b".repeat(30_000)] },
    ] }, sources: {} }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const searchTool = registerWithFlags({ "web-provider-search": "brave" }).find((t) => t.name === "web_search");
    const out = await searchTool.execute("id", { query: "q", numResults: 2, contextTokens: 50_000 }, undefined, undefined, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true });
    const group = JSON.parse(out.content[0].text).queries[0];
    assert.equal(group.requestedContextTokens, 50_000);
    assert.equal(group.effectiveContextTokens, 10_000);
    assert.equal(group.contextCharacters, 40_000);
    assert.equal(group.omittedContextCharacters, 20_000);
    assert.equal(group.results.reduce((total, result) => total + result.content.length, 0), 40_000);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.BRAVE_SEARCH_API_KEY;
    else process.env.BRAVE_SEARCH_API_KEY = oldKey;
  }
});

test("web_search rejects query count and invalid numResults", async () => {
  const searchTool = registerWithFlags({}).find((t) => t.name === "web_search");
  const cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-"));
  await assert.rejects(() => searchTool.execute("id", { queries: ["a", "b", "c", "d", "e", "f"] }, undefined, undefined, { cwd, isProjectTrusted: () => true }), /Too many queries/);
  await assert.rejects(() => searchTool.execute("id", { query: "a", numResults: 0 }, undefined, undefined, { cwd, isProjectTrusted: () => true }), /numResults/);
  await assert.rejects(() => searchTool.execute("id", { query: "a", numResults: 1.5 }, undefined, undefined, { cwd, isProjectTrusted: () => true }), /numResults/);
});

test("web_fetch rejects offset with multiple URLs", async () => {
  const fetchTool = registerWithFlags({}).find((t) => t.name === "web_fetch");
  await assert.rejects(() => fetchTool.execute("id", { urls: ["https://a.test", "https://b.test"], offset: 1 }, undefined, undefined, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true }), /offset range reads require a single url/);
});

test("web_fetch allows limit with multiple URLs", async () => {
  const fetchTool = registerWithFlags({ "web-provider-fetch": "markdown_new" }).find((t) => t.name === "web_fetch");
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    return new Response(`content for ${body.url}`, { status: 200, headers: { "content-type": "text/markdown" } });
  };
  try {
    const out = await fetchTool.execute("id", { urls: ["https://limit-a.test", "https://limit-b.test"], limit: 7 }, undefined, undefined, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true });
    const parsed = JSON.parse(out.content[0].text);
    assert.equal(parsed.results.length, 2);
    assert.deepEqual(parsed.results.map((r) => r.content), ["content", "content"]);
    assert.deepEqual(parsed.results.map((r) => r.range.limit), [7, 7]);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test("web_fetch rejects invalid range params", async () => {
  const fetchTool = registerWithFlags({ "web-provider-fetch": "markdown_new" }).find((t) => t.name === "web_fetch");
  await assert.rejects(() => fetchTool.execute("id", { url: "https://a.test", offset: 1.5 }, undefined, undefined, { cwd: mkdtempSync(join(tmpdir(), "pi-web-kit-")), isProjectTrusted: () => true }), /offset/);
});

test("single-URL cache hit avoids provider refetch", async () => {
  const config = { provider_search: "exa", provider_fetch: "markdown_new", apiKeys: {}, markdownNew: { method: "auto", retainImages: false } };
  let calls = 0;
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(`content-${calls}`, { status: 200, headers: { "content-type": "text/markdown" } });
  };
  try {
    const first = await fetchWithCache("markdown_new", { url: "https://cache.test" }, ["https://cache.test"], undefined, config);
    const second = await fetchWithCache("markdown_new", { url: "https://cache.test" }, ["https://cache.test"], undefined, config);
    assert.equal(calls, 1);
    assert.equal(first.results[0].cached, false);
    assert.equal(second.results[0].cached, true);
  } finally {
    globalThis.fetch = oldFetch;
  }
});


test("large structured fetch output remains valid JSON with continuation metadata", () => {
  const content = "😀line\n".repeat(20_000);
  const out = jsonToolResult({ provider: "test", results: [{ url: "https://e.test", content, range: { offset: 0, limit: 100_000, returned: content.length, total: content.length, truncated: false, hasPrevious: false, hasNext: false } }] });
  assert(Buffer.byteLength(out.content[0].text) <= 50_000);
  const parsed = JSON.parse(out.content[0].text);
  const result = parsed.results[0];
  assert.equal(result.range.returned, result.content.length);
  assert.equal(result.range.hasNext, true);
  assert.equal(result.range.nextOffset, result.content.length);
  assert(!result.content.endsWith("\ud83d"));
});

test("large search output preserves result URLs while fitting snippets", () => {
  const queries = Array.from({ length: 5 }, (_, queryIndex) => ({
    query: `query-${queryIndex}`,
    results: Array.from({ length: 20 }, (_, resultIndex) => ({
      title: `Result ${resultIndex}`,
      url: `https://example.com/${queryIndex}/${resultIndex}`,
      snippet: "s".repeat(1_000),
      position: resultIndex + 1,
    })),
  }));
  const out = jsonToolResult({ provider: "test", queries });
  assert(Buffer.byteLength(out.content[0].text) <= 50_000);
  const parsed = JSON.parse(out.content[0].text);
  assert.equal(parsed.queries.length, 5);
  assert.equal(parsed.queries.reduce((total, group) => total + group.results.length, 0), 100);
  assert.equal(parsed.queries[4].results[19].url, "https://example.com/4/19");
  assert((parsed.queries[0].results[0].snippet?.length ?? 0) < 1_000);
});

test("search resultCount reflects results retained by output bounding", () => {
  const results = Array.from({ length: 100 }, (_, i) => ({ title: "t".repeat(1_000), url: `https://example.com/${i}`, content: "c".repeat(1_000) }));
  const out = jsonToolResult({ provider: "test", queries: [{ query: "q", requestedResultLimit: 100, effectiveResultLimit: 100, contextCharacters: 100_000, resultCount: 100, results }] });
  const group = JSON.parse(out.content[0].text).queries[0];
  assert(group.results.length < results.length);
  assert.equal(group.resultCount, group.results.length);
  assert.equal(group.omittedResultCount, results.length - group.results.length);
  assert.equal(group.contextCharacters, group.results.reduce((total, result) => total + (result.content?.length ?? 0), 0));
  assert.equal(group.omittedContextCharacters, 100_000 - group.contextCharacters);
});

test("oversized fetch metadata is bounded without discarding page content", () => {
  const content = "body".repeat(25_000);
  const out = jsonToolResult({
    provider: "test",
    results: [{ url: "https://e.test", title: "x".repeat(60_000), content, range: { offset: 0, returned: content.length, total: content.length } }],
  });
  assert(Buffer.byteLength(out.content[0].text) <= 50_000);
  const parsed = JSON.parse(out.content[0].text).results[0];
  assert.equal(parsed.title.length, 1_000);
  assert(parsed.content.length > 0);
  assert.equal(parsed.range.nextOffset, parsed.content.length);
});

test("API keys produce opaque distinct cache scopes and never escape results", () => {
  const first = buildCacheKey("exa", "https://e.test", {}, { apiKeys: { exa: "sentinel-prefix-one" } });
  const second = buildCacheKey("exa", "https://e.test", {}, { apiKeys: { exa: "sentinel-prefix-two" } });
  assert.equal(first, buildCacheKey("exa", "https://e.test", {}, { apiKeys: { exa: "sentinel-prefix-one" } }));
  assert.notEqual(first, second);
  for (const fallback of ["tinyfish", "firecrawl"]) {
    const third = buildCacheKey("exa", "https://e.test", {}, { apiKeys: { exa: "sentinel-prefix-one", [fallback]: "synthetic-fallback" } });
    assert.notEqual(first, third, "fallback accounts must not reuse an earlier account's cached page");
    assert(!third.includes("synthetic-fallback"));
  }
  assert(!first.includes("sentinel"));
  const out = pageSlice({ provider: "exa", cacheKey: first, url: "https://e.test", content: "body", format: "markdown", fetchedAt: 1 }, 0, 4, false, false);
  assert(!JSON.stringify(out).includes("sentinel"));
  assert.equal(out.cacheKey, undefined);
});

function registerWithFlags(flags, { cwd = mkdtempSync(join(tmpdir(), "pi-web-kit-")), trusted = true } = {}) {
  const tools = [];
  let sessionStart;
  const pi = {
    registerFlag() {},
    getFlag(name) { return flags[name]; },
    registerTool(tool) { tools.push(tool); },
    on(name, handler) { if (name === "session_start") sessionStart = handler; },
  };
  extension(pi);
  sessionStart({}, { cwd, isProjectTrusted: () => trusted });
  return tools;
}
