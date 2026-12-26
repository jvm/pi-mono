import assert from "node:assert/strict";
import test from "node:test";
import extension from "../extensions/index.ts";

process.env.CI = "1";
process.env.PI_OFFLINE = "1";

function fixture(modelChanges = {}, flagOverride, thresholdOverride) {
  const handlers = new Map();
  const flags = new Map();
  const commands = new Map();
  const entries = [];
  const notices = [];
  let authCalls = 0;
  const pi = {
    on: (name, handler) => handlers.set(name, handler),
    registerFlag: (name, definition) => flags.set(name, definition),
    getFlag: (name) => name === "server-compaction-threshold" && thresholdOverride !== undefined ? thresholdOverride
      : name === "server-compaction" && flagOverride !== undefined ? flagOverride : flags.get(name)?.default,
    registerCommand: (name, definition) => commands.set(name, definition),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
    getSettings: () => ({ compaction: { enabled: true, reserveTokens: 8192 } }),
  };
  const ctx = {
    model: { provider: "openai", api: "openai-responses", id: "gpt-6-astra",
      baseUrl: "https://api.openai.com/v1", contextWindow: 100_000, ...modelChanges },
    modelRegistry: {
      async getApiKeyAndHeaders() { authCalls++; return { ok: true, apiKey: "synthetic-test-credential" }; },
      isUsingOAuth: () => true,
    },
    sessionManager: {
      getSessionId: () => "fixture",
      getLeafId: () => "user",
      getBranch: () => entries,
      buildSessionProjection: () => ({ entries: [], messages: [] }),
    },
    hasUI: true,
    isProjectTrusted: () => true,
    ui: { notify: (message) => notices.push(message) },
    waitForIdle: async () => {},
  };
  extension(pi);
  const dispatch = (name, event = {}) => handlers.get(name)?.(event, ctx);
  dispatch("session_start");
  dispatch("turn_start");
  return {
    flags, commands, handlers, ctx, notices, authCalls: () => authCalls,
    payload: () => ({ model: ctx.model.id, input: [] }),
    request: (payload) => dispatch("before_provider_request", { payload }),
    warm: () => dispatch("cache_warming_decision", { action: "warm" }),
    toggle: (args) => commands.get("server-compaction").handler(args, ctx),
    context: (names) => dispatch("context_with_system", { messages: [
      { role: "system", content: "Synthetic", timestamp: 0, toolsAdded: names.map(name => ({
        name, description: "Synthetic tool", parameters: { type: "object", properties: {} },
      })) },
    ] }),
  };
}

test("status shows the effective manual and recovery modes after a branch toggle", async () => {
  const h = fixture();
  await h.toggle("status");
  assert.match(h.notices.at(-1), /\/compact: server · Server recovery: on · Background: off/);
  assert.match(h.notices.at(-1), /Portable handoff: on/);
  await h.toggle("off");
  assert.match(h.notices.at(-1), /\/compact: local · Server recovery: off · Background: off/);
  assert.match(h.notices.at(-1), /Portable handoff: off/);
  assert.doesNotMatch(h.notices.at(-1), /Use \/compact server/);
  assert.equal(h.authCalls(), 0);
});

for (const why of ["untrusted", "missing", "custom endpoint", "wrong API", "wrong model"]) {
  test(`portable handoff skips ${why} source without probing credentials and warns once`, async () => {
    const h = fixture();
    const original = h.ctx.model;
    h.ctx.model = { ...original, provider: "anthropic", id: "foreign" };
    const entry = { id: "saved", type: "compaction", summary: "PRIVATE_EXCERPT", firstKeptEntryId: "kept",
      details: { kind: "pi-codex-compaction:explicit:v1", identity: "binding", provider: original.provider, model: original.id,
        summary: "PRIVATE_EXCERPT", firstKeptEntryId: "kept", retained: [],
        replay: [{ type: "compaction", id: "cmp_1", encrypted_content: "PRIVATE_DATA" }] } };
    const messages = [{ role: "compactionSummary", summary: entry.summary }];
    h.ctx.sessionManager.getBranch = () => [entry];
    h.ctx.sessionManager.buildSessionProjection = () => ({ entries: [{ sourceEntry: entry, messages }] });
    h.ctx.isProjectTrusted = () => why !== "untrusted";
    h.ctx.modelRegistry.find = () => {
      if (why === "missing") return;
      if (why === "custom endpoint") return { ...original, baseUrl: "https://proxy.invalid" };
      if (why === "wrong API") return { ...original, api: "openai-completions" };
      if (why === "wrong model") return { ...original, id: "gpt-6-other" };
      return original;
    };
    for (let i = 0; i < 2; i++) {
      assert.equal(await h.handlers.get("context_with_system")({ messages }, h.ctx), undefined);
    }
    assert.equal(h.authCalls(), 0);
    assert.equal(h.notices.length, 1);
    assert.match(h.notices[0], /limited excerpt/);
    assert.doesNotMatch(h.notices[0], /PRIVATE/);
  });
}

test("default-on registration uses only the public request pipeline", async () => {
  const h = fixture();
  assert.equal(h.flags.get("server-compaction").default, true);
  assert.deepEqual([...h.flags.keys()].sort(), ["server-compaction", "server-compaction-threshold"]);
  assert.equal(h.handlers.has("before_provider_headers"), false, "no legacy beta header hook");
  const payload = h.payload();
  const result = await h.request(payload);
  assert.deepEqual(result.context_management, [{ type: "compaction", compact_threshold: 55084 }]);
  assert.equal(payload.context_management, undefined);
  assert.equal(result.store, false);
  assert.equal(result.stream, true);
});

  test("automatic adaptation promotes the initial base and preserves later updates without a strategy flag", async () => {
    const h = fixture();
    await h.context(["base", "late", "hidden"]);
    const tool = name => ({ type: "function", name, parameters: { type: "object", properties: {} } });
    const payload = { ...h.payload(), prompt_cache_key: "synthetic-affinity", input: [
      { type: "additional_tools", role: "developer", tools: [tool("base")] },
      { role: "developer", content: "An anchored prompt update" },
      { type: "additional_tools", role: "developer", tools: [tool("late")] },
    ] };
    const before = JSON.stringify(payload);
    const result = await h.request(payload);
    assert.ok(result.context_management);
    assert.deepEqual(result.input, payload.input.slice(1));
    assert.equal(JSON.stringify(payload), before);
    assert.equal(result.prompt_cache_key, payload.prompt_cache_key);
    assert.deepEqual(result.tools[0].tools.map(t => t.name), ["base"]);
    assert.deepEqual(h.warm(), { action: "stop" });
  });
  for (const variant of ["off", "invalid-threshold", "foreign-policy", "foreign-tools"]) {
    test(`automatic inline adaptation leaves ${variant} requests untouched without auth resolution`, async () => {
      const h = fixture({}, variant === "off" ? false : undefined, variant === "invalid-threshold" ? "0" : undefined);
      await h.context(["base"]);
      const payload = { ...h.payload(), input: [{ type: "additional_tools", role: "developer", tools: [
        { type: "function", name: "base", parameters: { type: "object", properties: {} } },
      ] }], ...(variant === "foreign-policy" ? { context_management: [{ type: "compaction", compact_threshold: 9999 }] } : {}),
        ...(variant === "foreign-tools" ? { tools: [{ type: "web_search" }] } : {}) };
      const before = JSON.stringify(payload);
      assert.equal(await h.request(payload), undefined);
      assert.equal(JSON.stringify(payload), before);
      assert.equal(h.authCalls(), 0);
      assert.equal(h.warm(), undefined);
    });
  }

const codex = { provider: "openai-codex", api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" };

test("Codex uses the ordinary payload hook, honors off and only stops warming its own requests", async () => {
  const h = fixture(codex);
  const original = h.ctx.model;
  await h.toggle("status");
  assert.doesNotMatch(h.notices.at(-1), /unavailable|Public OpenAI Responses only/);
  assert.equal(h.handlers.has("before_provider_headers"), false);
  assert.deepEqual((await h.request(h.payload())).context_management, [{ type: "compaction", compact_threshold: 55084 }]);
  assert.deepEqual(h.warm(), { action: "stop" });
  h.ctx.model = fixture().ctx.model;
  assert.equal(h.warm(), undefined);
  h.ctx.model = original;
  await h.toggle("off");
  assert.equal(await h.request(h.payload()), undefined);
  assert.equal(h.authCalls(), 1);
  assert.equal(h.warm(), undefined);
});

test("changing provider during auth resolution cancels the rewrite even with the same model ID", async () => {
  const h = fixture(codex);
  h.ctx.modelRegistry.getApiKeyAndHeaders = async () => {
    h.ctx.model = fixture().ctx.model;
    return { ok: true, apiKey: "test" };
  };
  assert.equal(await h.request(h.payload()), undefined);
  assert.equal(h.warm(), undefined);
});

for (const model of [{}, codex]) {
  test(`auth cannot redirect compaction to another endpoint: ${model.provider ?? "openai"}`, async () => {
    const h = fixture(model);
    h.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "test",
      baseUrl: model === codex ? "https://api.openai.com/v1" : codex.baseUrl });
    assert.equal(await h.request(h.payload()), undefined);
    assert.equal(h.warm(), undefined);
  });
}

for (const modelChanges of [
  { ...codex, baseUrl: "https://api.openai.com/v1" },
  { ...codex, baseUrl: "https://chatgpt.com/backend-api/other" },
  { ...codex, baseUrl: "https://chatgpt.com.example.org/backend-api" },
  { ...codex, api: "openai-responses" },
  { ...codex, provider: "openai" },
  { ...codex, id: "gpt-4o" },
  { provider: "azure", api: "azure-openai-responses" },
  { provider: "github-copilot" },
  { api: "openai-decisions" },
  { provider: "anthropic", api: "anthropic-messages" },
  { baseUrl: "https://example.com/v1" },
  { api: "openai-completions" },
  { id: "unverified-model" },
]) {
  test(`default-on leaves unrelated route and warming untouched: ${JSON.stringify(modelChanges)}`, async () => {
    const h = fixture(modelChanges);
    assert.equal(await h.request(h.payload()), undefined);
    assert.equal(h.authCalls(), 0);
    assert.equal(h.warm(), undefined);
    await h.toggle("status");
    assert.match(h.notices.at(-1), /unavailable for the current provider\/model/);
  });
}

test("warming follows the actual request, not the default toggle", async () => {
  const h = fixture();
  assert.equal(h.warm(), undefined, "no automatic request was sent");
  await h.request({ ...h.payload(), input: [{ type: "configuration_update", reasoning: { effort: "high" }, unsupported: true }] });
  assert.equal(h.warm(), undefined, "incompatible requests keep their existing warming policy");
  await h.request(h.payload());
  assert.deepEqual(h.warm(), { action: "stop" });
  await h.toggle("off");
  assert.deepEqual(h.warm(), { action: "stop" }, "cached automatic request is still unsafe to warm");
  await h.request(h.payload());
  assert.equal(h.warm(), undefined, "new ordinary request replaces the cached automatic request");
});

test("an explicit false startup flag disables automatic requests and warming interception", async () => {
  const h = fixture({}, false);
  assert.equal(await h.request(h.payload()), undefined);
  assert.equal(h.warm(), undefined);
  assert.equal(h.authCalls(), 0);
});

test("unmapped inline tools skip auth resolution and preserve ordinary cache warming", async () => {
  const h = fixture();
  const payload = { ...h.payload(), input: [{ type: "additional_tools", role: "developer", tools: [] }] };
  assert.equal(await h.request(payload), undefined);
  assert.equal(h.authCalls(), 0);
  assert.equal(h.warm(), undefined);
  await h.request(h.payload());
  assert.deepEqual(h.warm(), { action: "stop" });
  assert.equal(await h.request(payload), undefined);
  assert.equal(h.warm(), undefined, "a new inline-tools request replaces the cached automatic request");
});

for (const position of [0, 1, 2]) {
  test(`inline declaration at input position ${position} preserves history, grammar, Fast and reasoning`, async () => {
    const h = fixture();
    await h.context(["ping"]);
    const input = [{ role: "developer", content: "Synthetic system state" },
      { role: "user", content: "Synthetic user input" }];
    input.splice(position, 0, { type: "additional_tools", role: "developer", tools: [{
      type: "namespace", name: "fixtures", description: "Synthetic tools", tools: [{
        type: "custom", name: "ping", format: { type: "grammar", syntax: "lark", definition: 'start: "PING"' },
      }],
    }] });
    const payload = { ...h.payload(), input, store: true, stream: true, service_tier: "priority",
      reasoning: { effort: "high" } };
    const expected = structuredClone(payload);
    const result = await h.request(payload);
    if (position === 2) {
      assert.ok(result.context_management);
      assert.equal(result.input, payload.input, "Do not remove declarations introduced after user input");
      assert.deepEqual(payload, expected);
      assert.equal(h.authCalls(), 1);
      return;
    }
    assert.ok(result.context_management);
    assert.deepEqual(result.input, input.filter((_, i) => i !== position));
    assert.equal(result.service_tier, "priority");
    assert.deepEqual(result.reasoning, payload.reasoning);
    assert.deepEqual(result.tools, input[position].tools);
    assert.deepEqual(payload, expected);
    assert.equal(h.authCalls(), 1);
    assert.deepEqual(h.warm(), { action: "stop" });
  });
}

test("model switches do not carry an automatic warming veto to another provider", async () => {
  const h = fixture();
  await h.request(h.payload());
  h.ctx.model = { ...h.ctx.model, provider: "anthropic", api: "anthropic-messages" };
  assert.equal(h.warm(), undefined);
  assert.equal(await h.request(h.payload()), undefined);
});

test("package exports no legacy transport or compat serializer helpers", async () => {
  const exports = await import("../src/index.ts");
  assert.deepEqual(Object.keys(exports).sort(), ["PACKAGE_NAME", "registerAutomaticCompaction"]);
});
