import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.ts";
import fast from "../../pi-fast/extensions/index.ts";
import piGoal from "../../pi-goal/extensions/index.ts";
import { reconstructGoalState } from "../../pi-goal/src/state.ts";
import codexTools from "../../pi-codex-tools/extensions/index.ts";
import { simulate } from "./astra-context.mjs";

process.env.CI = "1";
process.env.PI_OFFLINE = "1";
beforeEach((t) => t.mock.method(globalThis, "fetch", async () => { throw new Error("Unmocked network blocked"); }));
const kind = "pi-codex-compaction:automatic:v1";
const codex = "openai-codex";
const codexToken = `fixture.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
})).toString("base64url")}.fixture`;
const checkpoint = (id = "cmp_1") => ({ id, type: "compaction", encrypted_content: `opaque-${id}` });
const text = (id, value) => ({ type: "message", id, role: "assistant", status: "completed",
  content: [{ type: "output_text", text: value, annotations: [] }] });
const usage = { input_tokens: 900, output_tokens: 100, total_tokens: 1000,
  input_tokens_details: { cached_tokens: 200, cache_write_tokens: 50 },
  output_tokens_details: { reasoning_tokens: 30 } };

function responseEvents(output, { id = "resp_1", status = "completed", malformed = false, terminalOutput = [],
  usage: reportedUsage = usage } = {}) {
  const events = [{ type: "response.created", response: { id, status: "in_progress" } }];
  output.forEach((item, output_index) => {
    events.push({ type: "response.output_item.added", output_index,
      item: item.type === "message" ? { ...item, content: [] } : item });
    events.push({ type: "response.output_item.done", output_index, item });
  });
  if (!malformed) events.push({ type: `response.${status}`, response: { id, status, output: terminalOutput, usage: reportedUsage } });
  return events;
}

function response(output, options) {
  const events = responseEvents(output, options);
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

async function harness({ factories = [], enabled = true, settings = {}, sessionManager, modelId = "gpt-6-astra", provider = "openai",
  extensionLast = false, thinkingLevel = "low" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-auto-compact-"));
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai", async () => ({ type: "api_key", key: "sk-fixture-not-a-real-key" }));
  await credentials.modify(codex, async () => ({
    type: "oauth", access: codexToken, refresh: "fixture", expires: Date.now() + 3600000,
  }));
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStorePath: join(dir, "models.json") });
  const model = runtime.getModel(provider, modelId);
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 8192, keepRecentTokens: 1 },
    retry: { enabled: false }, transport: "sse", ...settings,
  });
  const manager = sessionManager ?? SessionManager.inMemory(dir);
  const errors = [];
  let api;
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPromptOverride: () => "You are a test assistant.",
    extensionFactories: [...(extensionLast ? [...factories, extension] : [extension, ...factories]), (pi) => { api = pi; }],
  });
  await loader.reload();
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model, modelRuntime: runtime,
    sessionManager: manager, settingsManager, resourceLoader: loader, thinkingLevel });
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  if (enabled) await session.prompt("/server-compaction on 1000");
  else if (enabled === false) await session.prompt("/server-compaction off");
  return { session, manager, api, errors, credentials, model, runtime,
    async close() { session.dispose(); await rm(dir, { recursive: true, force: true }); } };
}

function mockResponses(t, outputs, provider = "openai") {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const route = Array.isArray(provider) ? provider[requests.length] : provider;
    assert.equal(String(url), route === codex ? "https://chatgpt.com/backend-api/codex/responses" : "https://api.openai.com/v1/responses");
    const raw = new Headers(init.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(init.body) : init.body;
    requests.push(JSON.parse(raw));
    assert.ok(outputs.length, "unexpected additional request");
    const next = outputs.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(requests.at(-1), init);
    return next instanceof Response ? next : response(next, { id: `resp_${requests.length}` });
  });
  return requests;
}

test("zero-budget deferred discovery survives checkpoints, activation and reload without leaking intermediates", async t => {
  const code = `
    const ns=await describeNamespace("fixture_research");
    if(!ns.tools.includes("fixture_deferred") || ns.tools.includes("fixture_hidden")) throw new Error("Bad discovery");
    if(ALL_TOOLS.some(t=>t.name==="fixture_model_only")) throw new Error("Model-only tool leaked");
    const r=await tools.fixture_deferred({}); text({length:r.value.length});
  `;
  const script = id => ({ type: "custom_tool_call", id: `ct_${id}`, call_id: id, name: "codemode", input: code, status: "completed" });
  const requests = mockResponses(t, [
    [checkpoint(), script("before")], [text("msg_1", "done")],
    [{ type: "function_call", id: "fc_search", call_id: "search", name: "tool_search",
      arguments: '{"query":"fixture_deferred","limit":1}', status: "completed" }],
    [text("msg_2", "loaded")],
    [checkpoint("cmp_2"), script("after")], [text("msg_3", "done")],
  ]);
  const h = await harness({
    settings: { defaultTools: ["codemode", "tool_search"] },
    factories: [
      createCodemodeExtension({ mode: "only", inlineBudget: 0 }), createToolSearchExtension(),
      pi => {
        for (const [name, exposure] of [["fixture_deferred", "deferred"], ["fixture_hidden", "hidden"], ["fixture_model_only", "model-only"]]) {
          pi.registerTool({
            name, exposure, label: name, description: name,
            namespace: { name: "fixture_research", instructions: "Synthetic discovery contract." },
            parameters: { type: "object", properties: {}, additionalProperties: false },
            outputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
            async execute() {
              const data = { value: "PRIVATE_INTERMEDIATE_SENTINEL".repeat(4000) };
              return { content: [{ type: "text", text: "Private fixture" }], structuredContent: data, details: undefined };
            },
          });
        }
      },
    ],
  });
  t.after(() => h.close());
  await h.session.prompt("discover before checkpoint");
  const initial = JSON.stringify(requests[0].tools);
  assert.ok(!initial.includes('"name":"fixture_deferred"'), "discovery must not promote deferred schemas");
  await h.session.prompt("activate fixture_deferred");
  assert.ok(h.api.getActiveTools().includes("fixture_deferred"));
  await h.session.reload();
  await h.session.prompt("discover after reload");
  assert.deepEqual(h.errors, []);
  assert.ok(h.session.messages.filter(m => m.role === "toolResult").every(m => !m.isError));
  assert.ok(!JSON.stringify(requests).includes("PRIVATE_INTERMEDIATE_SENTINEL"), "consumed intermediate values are not transcript entries");
  assert.ok(!JSON.stringify(requests).includes('"name":"fixture_hidden"'));
  assert.equal(requests.length, 6);
});

test("real Pi enables public server compaction by default without a command or saved setting", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]]);
  const h = await harness({ enabled: null });
  try {
    assert.equal(h.manager.getBranch().some((entry) => entry.customType === `${kind}:config`), false);
    await h.session.prompt("old");
    assert.deepEqual(requests[0].context_management, [{
      type: "compaction", compact_threshold: Math.floor((h.model.contextWindow - 8192) * 0.6),
    }]);
    await h.session.prompt("continue");
    assert.deepEqual(requests[1].input.find((item) => item.type === "compaction"), checkpoint());
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("real Pi adopts a mid-response checkpoint and replays its exact suffix without another request", async (t) => {
  const suffix = text("msg_after", "retained answer");
  const requests = mockResponses(t, [
    [text("msg_before", "already compacted"), checkpoint(), suffix],
    [text("msg_next", "next answer")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("old private fixture", { expandPromptTemplates: false });
    const entry = h.manager.getBranch().find((e) => e.type === "compaction");
    assert.equal(entry?.details.kind, kind);
    assert.match(entry.details.identity, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(JSON.stringify(entry.details), /sk-fixture-not-a-real-key/);
    assert.equal(entry.usage, undefined, "ordinary response owns usage");
    assert.equal(requests.length, 1, "no separate compaction inference");
    assert.deepEqual(requests[0].context_management, [{ type: "compaction", compact_threshold: 1000 }]);
    assert.equal(requests[0].store, false);
    await h.session.prompt("continue");
    const input = requests[1].input;
    assert.equal(JSON.stringify(input).includes("old private fixture"), false);
    assert.equal(JSON.stringify(input).includes("already compacted"), false);
    assert.equal(input.filter((i) => i.id === suffix.id).length, 1);
    assert.deepEqual(input.find((i) => i.id === suffix.id), suffix);
    assert.deepEqual(input.find((i) => i.type === "compaction"), checkpoint());
    assert.equal(h.session.getSessionStats().tokens.total, 2000);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("real Pi tool continuation retains raw calls and tool results around the checkpoint", async (t) => {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "fixture",
    arguments: '{"value":"ok"}', status: "completed" };
  const requests = mockResponses(t, [[checkpoint(), call], [text("msg_final", "done")]]);
  const h = await harness({ factories: [(pi) => pi.registerTool({
    name: "fixture", label: "Fixture", description: "Fixture tool",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    async execute(_id, args) { return { content: [{ type: "text", text: args.value }], details: undefined }; },
  })] });
  try {
    await h.session.prompt("use fixture");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].input.find((i) => i.type === "function_call"), call);
    assert.equal(requests[1].input.find((i) => i.type === "function_call_output").output, "ok");
    assert.equal(requests[1].input.filter((i) => i.type === "compaction").length, 1);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

// Pi 1.4 carries even the initial declarations in input.additional_tools rather
// than the top-level tools field used by our Pi 1.1 development dependency.
// Emulate that public payload shape, not the host's private serializer.
function inlineTools(payload) {
  if (!payload.tools?.length) return;
  payload.input.unshift({ type: "additional_tools", role: "developer", tools: payload.tools });
  delete payload.tools;
}
const definitions = tools => tools.flatMap(tool => tool.type === "namespace" ? tool.tools : [tool]);

const updates = input => input.filter(item => item.type === "configuration_update");
// Records Pi's own payload before this package rewrites it (load it first).
const observe = seen => pi => pi.on("before_provider_request", event => { seen.push(structuredClone(event.payload)); });

// Live API: a request with context_management and any configuration_update item
// is rejected with HTTP 400. Effort updates are hoisted to reasoning.effort.
test("an earlier transformer's effort update is hoisted around checkpoint replay", async t => {
  const update = { type: "configuration_update", reasoning: { effort: "low" } };
  const requests = mockResponses(t, [[checkpoint(), text("msg_effort", "kept")], [text("msg_next", "next")]]);
  const h = await harness({ extensionLast: true, factories: [pi => pi.on("before_provider_request", event => {
    inlineTools(event.payload);
    const summary = event.payload.input.findIndex(item => JSON.stringify(item).includes("<summary>"));
    if (summary >= 0) event.payload.input.splice(summary + 1, 0, structuredClone(update));
    else event.payload.input.push(structuredClone(update));
  })] });
  t.after(() => h.close());
  await h.session.prompt("old");
  await h.session.prompt("next");
  for (const request of requests) {
    assert.equal(request.context_management?.[0]?.type, "compaction");
    assert.deepEqual(updates(request.input), []);
    assert.equal(request.reasoning.effort, "low");
  }
  const input = requests[1].input;
  const index = input.findIndex(item => item.type === "compaction");
  assert.ok(index >= 0);
  assert.equal(input[index + 1].id, "msg_effort");
  assert.deepEqual(h.errors, []);
});

// Regression: Pi sends configuration_update on GPT-6 models even at the default
// level, so the user's first turn used to fail with HTTP 400.
test("Pi's own default-level effort update on the first GPT-6 turn is hoisted, not sent with compaction", async t => {
  const pi = [];
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "first")]]);
  const h = await harness({ thinkingLevel: "medium", extensionLast: true, factories: [observe(pi)] });
  t.after(() => h.close());
  await h.session.prompt("first turn");
  assert.deepEqual(updates(pi[0].input), [{ type: "configuration_update", reasoning: { effort: "medium" } }],
    "fixture needs Pi's native update");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].context_management?.[0]?.type, "compaction");
  assert.deepEqual(updates(requests[0].input), []);
  assert.deepEqual(requests[0].reasoning, { ...pi[0].reasoning, effort: "medium" });
  assert.deepEqual(requests[0].include, pi[0].include);
  assert.deepEqual(requests[0].input,
    pi[0].input.filter(item => !["configuration_update", "additional_tools"].includes(item.type)));
  assert.equal(h.manager.getBranch().some(entry => entry.type === "compaction"), true);
  assert.deepEqual(h.errors, []);
});

test("effort changes low, high, max and off keep compaction and a stable update-free input prefix", async t => {
  const pi = [];
  const requests = mockResponses(t, [
    [checkpoint("cmp_1"), text("msg_1", "a")], [text("msg_2", "b")], [checkpoint("cmp_3"), text("msg_3", "c")],
    [text("msg_4", "d")], [text("msg_5", "e")],
  ]);
  const h = await harness({ modelId: "gpt-6-sol", thinkingLevel: "medium", extensionLast: true, factories: [observe(pi)] });
  t.after(() => h.close());
  const levels = ["medium", "low", "high", "max", "off"];
  for (const [i, level] of levels.entries()) {
    h.session.setThinkingLevel(level);
    await h.session.prompt(`turn ${i}`);
  }
  assert.equal(requests.length, levels.length);
  assert.ok(pi.slice(0, 4).every(payload => updates(payload.input).length > 0), "fixture needs Pi's native updates");
  for (const [i, request] of requests.entries()) {
    assert.equal(request.context_management?.[0]?.type, "compaction", levels[i]);
    assert.deepEqual(updates(request.input), [], levels[i]);
    assert.equal(request.reasoning.effort, levels[i] === "off" ? "none" : levels[i]);
  }
  // Each compacted request extends the previous one, apart from a new checkpoint.
  const shape = input => JSON.stringify(input.slice(0, -1));
  assert.ok(JSON.stringify(requests[2].input).startsWith(shape(requests[1].input).slice(0, -1)));
  assert.ok(JSON.stringify(requests[4].input).startsWith(shape(requests[3].input).slice(0, -1)));
  assert.deepEqual(h.errors, []);
});

// Regression #221: Pi maps thinking level max to effort max on GPT-5.6+/GPT-6.
test("Pi's own max-effort update keeps server compaction and replays in order", async t => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_max", "kept")], [text("msg_next", "next")]]);
  const h = await harness({ modelId: "gpt-6-sol", thinkingLevel: "max" });
  t.after(() => h.close());
  await h.session.prompt("old");
  await h.session.prompt("next");
  for (const request of requests) {
    assert.equal(request.context_management?.[0]?.type, "compaction");
    assert.deepEqual(updates(request.input), []);
    assert.equal(request.reasoning.effort, "max");
  }
  const input = requests[1].input;
  const index = input.findIndex(item => item.type === "compaction");
  assert.ok(index >= 0);
  assert.ok(input.slice(index + 1).some(item => item.id === "msg_max"));
  assert.deepEqual(h.errors, []);
});

for (const effort of ["max", "ultra"]) {
  test(`a ${effort} reasoning update from an earlier transformer becomes reasoning.effort`, async t => {
    const requests = mockResponses(t, [[text("msg_1", "answer")]]);
    const h = await harness({ extensionLast: true, factories: [pi => pi.on("before_provider_request", event => {
      event.payload.input.push({ type: "configuration_update", reasoning: { effort } });
    })] });
    t.after(() => h.close());
    await h.session.prompt("test");
    assert.equal(requests[0].context_management?.[0]?.type, "compaction");
    assert.deepEqual(updates(requests[0].input), []);
    assert.equal(requests[0].reasoning.effort, effort);
  });
}

test("compaction off leaves Pi's effort updates and reasoning untouched", async t => {
  const pi = [];
  const requests = mockResponses(t, [[text("msg_1", "answer")]]);
  const h = await harness({ enabled: false, thinkingLevel: "high", extensionLast: true, factories: [observe(pi)] });
  t.after(() => h.close());
  await h.session.prompt("test");
  assert.equal(requests[0].context_management, undefined);
  assert.deepEqual(requests[0].input, pi[0].input);
  assert.deepEqual(requests[0].reasoning, pi[0].reasoning);
  assert.equal(updates(requests[0].input).length, 1);
});

// Live GPT-6: response.completed re-encrypts reasoning items, so their ciphertext
// differs from output_item.done. That must not pause compaction.
test("re-encrypted reasoning in the terminal output keeps the checkpoint and compaction on", async t => {
  const reasoning = (id, enc) => ({ id, type: "reasoning", content: [], encrypted_content: enc, summary: [] });
  const done = [checkpoint("cmp_1"), reasoning("rs_1", "done-cipher"), checkpoint("cmp_2"), text("msg_1", "ok")];
  const terminal = done.map(item => item.type === "reasoning" ? { ...item, encrypted_content: "terminal-cipher" } : item);
  const requests = mockResponses(t, [response(done, { terminalOutput: terminal }), [text("msg_2", "next")]]);
  const h = await harness({ thinkingLevel: "max" });
  t.after(() => h.close());
  await h.session.prompt("old");
  await h.session.prompt("next");
  const entry = h.manager.getBranch().find(e => e.type === "compaction");
  assert.ok(entry, "checkpoint adopted");
  assert.equal(requests[1].context_management?.[0]?.type, "compaction", "compaction not paused");
  assert.deepEqual(requests[1].input.find(item => item.type === "compaction"), checkpoint("cmp_2"));
  assert.deepEqual(h.errors, []);
});

test("a terminal output that differs in anything else still pauses compaction", async t => {
  const done = [checkpoint("cmp_1"), text("msg_1", "ok")];
  const terminal = [checkpoint("cmp_1"), text("msg_1", "different")];
  const requests = mockResponses(t, [response(done, { terminalOutput: terminal }), [text("msg_2", "next")]]);
  const h = await harness();
  t.after(() => h.close());
  await h.session.prompt("old");
  await h.session.prompt("next");
  assert.equal(h.manager.getBranch().some(e => e.type === "compaction"), false);
  assert.equal(requests[1].context_management, undefined);
});

const rejected = () => new Response(JSON.stringify({ error: {
  message: "The 'configuration_update' item type is not supported with compaction.",
  type: "invalid_request_error", param: "input[2].type", code: "unsupported_value" } }),
{ status: 400, headers: { "content-type": "application/json" } });

test("matching diagnostic text without a 400 does not retry the turn", async t => {
  const requests = mockResponses(t, [new Response(await rejected().text(), {
    status: 403, headers: { "content-type": "application/json" },
  }), [text("msg_1", "unexpected repeat")]]);
  const h = await harness();
  t.after(() => h.close());
  await h.session.prompt("first turn");
  assert.equal(requests.length, 1);
});

// Defense in depth: a later extension can add an update after this package ran.
test("the configuration_update 400 is retried once without compaction and the turn succeeds", async t => {
  const requests = mockResponses(t, [rejected(), [text("msg_1", "recovered")], [text("msg_2", "next")]]);
  const h = await harness({ factories: [pi => pi.on("before_provider_request", event => {
    if (event.payload.context_management) event.payload.input.push({ type: "configuration_update", reasoning: { effort: "low" } });
  })] });
  t.after(() => h.close());
  await h.session.prompt("first turn");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].context_management?.[0]?.type, "compaction");
  assert.equal(requests[1].context_management, undefined);
  assert.ok(JSON.stringify(requests[1].input).includes("first turn"));
  assert.deepEqual(h.session.messages.filter(m => m.role !== "system").map(m => [m.role, m.stopReason ?? null]),
    [["user", null], ["assistant", "stop"]]);
  await h.session.prompt("second turn");
  assert.equal(requests.length, 3);
  assert.equal(requests[2].context_management, undefined, "compaction stays paused for the session");
  assert.deepEqual(h.errors, []);
});

test("other 400 responses are not retried", async t => {
  const requests = mockResponses(t, [new Response(JSON.stringify({ error: { message: "Invalid value", type: "invalid_request_error" } }),
    { status: 400, headers: { "content-type": "application/json" } })]);
  const h = await harness();
  t.after(() => h.close());
  await h.session.prompt("first turn");
  assert.equal(requests.length, 1);
  assert.equal(h.session.messages.at(-1).stopReason, "error");
});

for (const provider of ["openai", codex]) test(`default-on for installed ${provider} GPT-5/GPT-6 Responses models`, async t => {
  const h = await harness({ enabled: null });
  const ids = h.runtime.getModels(provider)
    .filter(model => model.api === `${provider}-responses` && /^gpt-[56]/.test(model.id)).map(model => model.id);
  await h.close();
  assert.ok(ids.includes("gpt-6-sol") && ids.includes("gpt-5.6-sol"), `unexpected catalog: ${ids}`);
  for (const modelId of ids) {
    const requests = mockResponses(t, [[text("msg_1", "answer")]], provider);
    const m = await harness({ enabled: null, modelId, provider });
    try {
      await m.session.prompt("test");
      assert.equal(requests[0].context_management?.[0]?.type, "compaction", modelId);
    } finally { await m.close(); }
  }
});

test("Codex auto transport crosses the threshold on a cached WebSocket and resets to full checkpoint input", async t => {
  const requests = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      assert.equal(String(url), "wss://chatgpt.com/backend-api/codex/responses");
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(data) {
      requests.push(JSON.parse(data));
      const id = `resp_${requests.length}`;
      const output = [text(`msg_${requests.length}`, "answer")];
      if (requests.length === 2) output.push(checkpoint());
      const events = responseEvents(output, { id, terminalOutput: output });
      // Pi exposes the raw Codex event before normalizing this terminal alias.
      if (requests.length === 2) events.at(-1).type = "response.done";
      setImmediate(() => {
        for (const event of events) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
      });
    }
    close() {}
  };
  const h = await harness({ provider: codex, modelId: "gpt-6.3-astra", settings: { transport: "auto" } });
  t.after(() => h.close());
  await h.session.prompt("short");
  await h.session.prompt("cross threshold");
  await h.session.prompt("continue");
  assert.deepEqual(h.errors, []);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.type === "response.create" && r.context_management?.[0].compact_threshold === 1000));
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.equal(requests[2].previous_response_id, undefined);
  assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint()]);
  assert.doesNotMatch(JSON.stringify(requests[2].input), /cross threshold/);
});

test("Codex SSE adopts only the last checkpoint, replays after reload and preserves a tool continuation", async t => {
  const call = { type: "function_call", id: "fc_check", call_id: "call_check", name: "check_fixture",
    arguments: "{}", status: "completed", namespace: "functions" };
  const first = [checkpoint("cmp_early"), text("msg_1", "ready"), checkpoint("cmp_last")];
  const requests = mockResponses(t, [
    response(first, { terminalOutput: first }),
    [checkpoint("cmp_tool"), call], [text("msg_2", "done")],
  ], codex);
  let executions = 0;
  const h = await harness({ provider: codex, modelId: "gpt-6.3-astra", enabled: null, extensionLast: true,
    factories: [fast, pi => pi.registerTool({
      name: "check_fixture", label: "Fixture", description: "Synthetic fixture",
      parameters: { type: "object", properties: {} },
      async execute() {
        executions++;
        return { content: [{ type: "text", text: "checked" }], details: undefined };
      },
    })] });
  t.after(() => h.close());
  await h.session.prompt("/fast on");
  await h.session.prompt("preserve these facts");
  assert.equal(requests[0].context_management?.[0].compact_threshold, Math.floor((h.model.contextWindow - 8192) * 0.6));
  assert.deepEqual(h.manager.getBranch().find(e => e.type === "compaction")?.details.replay, [checkpoint("cmp_last")]);
  await h.session.reload();
  await h.session.prompt("/fast on");
  await h.session.setThinkingLevel("high");
  await h.session.prompt("use the fixture");
  assert.deepEqual(h.errors, []);
  assert.equal(requests.length, 3);
  assert.equal(executions, 1);
  assert.equal(requests[1].reasoning.effort, "high");
  for (const payload of requests) {
    assert.ok(payload.context_management);
    assert.equal(payload.store, false);
    assert.equal(payload.service_tier, "priority");
    assert.match(JSON.stringify(payload.tools), /check_fixture/);
    assert.ok(!payload.input.some(item => item.type === "configuration_update"));
  }
  assert.deepEqual(requests[1].input.filter(i => i.type === "compaction"), [checkpoint("cmp_last")]);
  assert.doesNotMatch(JSON.stringify(requests[1].input), /preserve these facts|msg_1/);
  const suffix = requests[2].input.slice(requests[2].input.findIndex(i => i.type === "compaction"));
  assert.deepEqual(suffix.slice(0, 2), [checkpoint("cmp_tool"), call]);
  assert.equal(suffix[2].type, "function_call_output");
  assert.equal(suffix[2].output, "checked");
  assert.equal(h.session.getSessionStats().tokens.total, 3000);
});

for (const [from, to] of [["openai", codex], [codex, "openai"]]) {
  test(`handoff disabled: switching ${from} to ${to} never replays the other route's checkpoint`, async t => {
    const requests = mockResponses(t, [
      [checkpoint("cmp_private"), text("msg_1", "one")], [checkpoint("cmp_new"), text("msg_2", "two")],
      [text("msg_3", "three")],
    ], [from, to, to]);
    const h = await harness({ provider: from, settings: { serverCompaction: { portableHandoff: false } } });
    t.after(() => h.close());
    // Isolate endpoint binding: neither the key, headers, nor auth mode changes.
    t.mock.method(h.runtime, "getAuth", async () => ({ auth: { apiKey: codexToken } }));
    t.mock.method(h.runtime, "isUsingOAuth", () => true);
    await h.session.prompt("first");
    assert.ok(h.manager.getBranch().some(e => e.type === "compaction"));
    await h.session.setModel(h.runtime.getModel(to, h.model.id));
    await h.session.prompt("second");
    assert.doesNotMatch(JSON.stringify(requests[1]), /opaque-cmp_private/);
    assert.match(JSON.stringify(requests[1].input), /bounded readable fallback/);
    await h.session.prompt("third");
    assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint("cmp_new")]);
    assert.deepEqual(h.errors, []);
  });
}

test("Codex keeps inline tools and adopts a checkpoint with over 4 MiB of image history", async t => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_large", "done")], [text("msg_next", "next")]], codex);
  const image = "data:image/png;base64," + "A".repeat(5 * 1024 * 1024);
  let first = true;
  const h = await harness({ provider: codex, extensionLast: true, factories: [pi =>
    pi.on("before_provider_request", ({ payload }) => {
      inlineTools(payload);
      if (first) payload.input.push({ role: "user", content: [{ type: "input_image", image_url: image }] });
      first = false;
    })] });
  try {
    await h.session.prompt("inspect");
    assert.equal(requests[0].context_management?.[0].type, "compaction");
    assert.ok(requests[0].tools.some(tool => tool.type === "namespace"));
    assert.equal(requests[0].input.at(-1).content[0].image_url.length, image.length);
    await h.session.prompt("continue");
    assert.ok(requests[1].input.some(item => item.type === "compaction"));
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("inline tool declarations automatically gain a stable namespace base and adopt checkpoints", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")]]);
  const h = await harness({ extensionLast: true, factories: [(pi) =>
    pi.on("before_provider_request", (event) => inlineTools(event.payload))] });
  try {
    await h.session.prompt("use the current tools");
    assert.ok(requests[0].context_management);
    assert.equal(requests[0].tools[0].type, "namespace");
    assert.ok(requests[0].tools[0].tools.length > 0);
    assert.equal(requests[0].input.some(i => i.type === "additional_tools"), false);
    assert.equal(h.manager.getBranch().some((entry) => entry.type === "compaction"), true);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("checkpoint continuation preserves inline positions and tools during new automatic compaction", async (t) => {
  const call = { type: "function_call", id: "fc_inline", call_id: "call_inline", name: "inline_fixture",
    arguments: "{}", status: "completed" };
  const requests = mockResponses(t, [[checkpoint(), call], [text("msg_final", "done")]]);
  let calls = 0;
  const h = await harness({ extensionLast: true, factories: [(pi) => {
    pi.registerTool({
      name: "inline_fixture", label: "Inline fixture", description: "Harmless fixture",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "fixture result" }], details: undefined }; },
    });
    pi.on("before_provider_request", (event) => {
      if (++calls > 1) inlineTools(event.payload);
    });
  }] });
  try {
    await h.session.prompt("use the fixture");
    assert.equal(requests.length, 2);
    assert.ok(requests[0].context_management);
    assert.ok(requests[1].context_management);
    assert.deepEqual(definitions(requests[1].tools), definitions(requests[0].tools));
    const input = requests[1].input;
    const index = input.findIndex((item) => item.type === "compaction");
    assert.ok(index >= 0);
    const suffix = input.slice(index + 1);
    const configs = suffix.filter(item => item.type === "configuration_update");
    assert.ok(configs.every(item => Object.keys(item).length === 2 && Object.keys(item.reasoning).length === 1));
    const replayed = suffix.filter(item => item.type !== "configuration_update");
    assert.deepEqual(replayed[0], call);
    assert.equal(replayed[1].type, "function_call_output");
    assert.equal(replayed[1].output, "fixture result");
    assert.equal(input.filter((item) => item.type === "additional_tools").length, 0);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("mode-off and reload repair saved checkpoint replay with inline tool declarations", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]]);
  let calls = 0;
  const h = await harness({ extensionLast: true, factories: [(pi) =>
    pi.on("before_provider_request", (event) => {
      if (++calls > 1) inlineTools(event.payload);
    })] });
  try {
    await h.session.prompt("old");
    await h.session.prompt("/server-compaction off");
    await h.session.reload();
    await h.session.prompt("call a current tool");
    const input = requests[1].input;
    const index = input.findIndex((item) => item.type === "compaction");
    assert.ok(index >= 0);
    assert.equal(input[index + 1].type, "additional_tools");
    assert.deepEqual(input[index + 1].tools, definitions(requests[0].tools));
    assert.equal(requests[1].context_management, undefined);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("last checkpoint wins, including a checkpoint after all assistant output", async (t) => {
  const requests = mockResponses(t, [
    [checkpoint("cmp_old"), text("msg_between", "between"), checkpoint("cmp_last")],
    [text("msg_next", "continued")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("old");
    await h.session.prompt("new");
    assert.deepEqual(requests[1].input.filter((i) => i.type === "compaction"), [checkpoint("cmp_last")]);
    assert.equal(JSON.stringify(requests[1].input).includes("between"), false);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const [fault, patch] of [
  ["unfinished item", { status: "in_progress" }],
  ["missing ID", { id: "" }],
  ["blank ciphertext", { encrypted_content: "   " }],
]) {
  for (const mode of ["automatic", "explicit"]) {
    test(`${mode} rejects checkpoint with ${fault} even when the response completed`, async t => {
      const bad = { ...checkpoint(), ...patch };
      const requests = mockResponses(t, [mode === "automatic" ? [bad, text("msg_bad", "answer")] : [bad]]);
      const h = await harness();
      t.after(() => h.close());
      seedHistory(h);
      if (mode === "automatic") await h.session.prompt("save");
      else await assert.rejects(h.session.compact("server"), /cancelled/i);
      assert.equal(requests.length, 1);
      assert.ok(!h.manager.getBranch().some(e => e.type === "compaction"));
      assert.match(JSON.stringify(h.manager.buildSessionProjection().messages), /ORCHID ledger/);
      assert.deepEqual(h.errors, []);
    });
  }
}

for (const variant of ["disabled", "incomplete", "malformed", "oversized", "unknown-output"]) {
  test(`does not discard history on ${variant}`, async (t) => {
    const items = [checkpoint(), text("msg_1", "answer")];
    if (variant === "oversized") items[0].encrypted_content = "x".repeat(2_000_001);
    if (variant === "unknown-output") items.push({ type: "unknown_future_item", id: "x" });
    const requests = mockResponses(t, [response(items, {
      status: variant === "incomplete" ? "incomplete" : "completed",
      malformed: variant === "malformed",
    })]);
    const h = await harness({ enabled: variant !== "disabled" });
    try {
      await h.session.prompt("preserve me");
      assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
      assert.ok(h.manager.buildSessionProjection().messages.some((m) => m.role === "user" && m.content === "preserve me" ||
        JSON.stringify(m.content).includes("preserve me")));
      assert.equal(requests.length, 1);
    } finally { await h.close(); }
  });
}

for (const provider of ["openai", codex]) test(`${provider}: reload restores replay even with automatic mode off`, async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]], provider);
  const h = await harness({ provider });
  try {
    await h.session.prompt("old");
    await h.session.prompt("/server-compaction off");
    await h.session.reload();
    await h.session.prompt("new");
    assert.equal(requests[1].context_management, undefined);
    assert.equal(requests[1].input.filter((i) => i.type === "compaction").length, 1);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const provider of ["openai", codex]) test(`${provider}: credential rotation uses readable fallback`, async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]], provider);
  const h = await harness({ provider });
  try {
    h.manager.appendCustomMessageEntry("pi-goal-context", "obsolete-continuation-marker", false);
    const goal = { goalId: "fixture" };
    h.manager.appendCustomMessageEntry("pi-goal-continuation", "hidden-continuation", false, goal);
    h.manager.appendCustomMessageEntry("goal-summary", "hidden-summary-request", false, goal);
    h.manager.appendCustomMessageEntry("pi-goal-continuation", "visible-continuation", true, goal);
    h.manager.appendCustomMessageEntry("goal-summary", "visible-summary", true, goal);
    h.manager.appendCustomMessageEntry("goal-summary", "unrelated-summary", false);
    h.manager.appendCustomMessageEntry("another-extension", "unrelated-hidden-context", false, goal);
    await h.session.prompt("old");
    if (provider === codex) {
      await h.credentials.modify(codex, async previous => ({ ...previous, access: `${codexToken}-rotated` }));
    } else await h.runtime.setRuntimeApiKey("openai", "sk-other-fixture");
    await h.session.prompt("new");
    assert.equal(requests[1].input.some((i) => i.type === "compaction"), false);
    const fallback = JSON.stringify(requests[1].input);
    assert.match(fallback, /bounded readable fallback/);
    assert.doesNotMatch(fallback, /obsolete-continuation-marker|hidden-continuation|hidden-summary-request/);
    assert.match(fallback, /visible-continuation/);
    assert.match(fallback, /visible-summary/);
    assert.match(fallback, /unrelated-summary/);
    assert.match(fallback, /unrelated-hidden-context/);
  } finally { await h.close(); }
});

for (const change of ["headers", "auth-mode"]) {
  test(`${change} changes invalidate replay even with the same API credential`, async (t) => {
    const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]]);
    const h = await harness();
    try {
      await h.session.prompt("old");
      if (change === "headers") await h.session.setModel({ ...h.model, headers: { "x-fixture-scope": "changed" } });
      else t.mock.method(h.runtime, "isUsingOAuth", () => true);
      await h.session.prompt("new");
      assert.equal(requests[1].input.some((item) => item.type === "compaction"), false);
      assert.match(JSON.stringify(requests[1].input), /bounded readable fallback/);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("context edits to the retained assistant prevent stale raw replay", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "secret")], [text("msg_2", "next")]]);
  const h = await harness();
  try {
    await h.session.prompt("old");
    const entry = h.manager.getBranch().find((e) => e.type === "compaction");
    h.manager.appendContextEdit(entry.firstKeptEntryId, { content: [{ type: "text", text: "redacted" }] });
    await h.session.prompt("new");
    assert.equal(requests[1].input.some((i) => i.type === "compaction"), false);
    assert.equal(JSON.stringify(requests[1].input).includes("secret"), false);
  } finally { await h.close(); }
});

// Pi dispatches transforms by extension load order, not registration time.
test("Astra's offline window comparison matches the real default threshold", async t => {
  const requests = mockResponses(t, [[text("msg_1", "answer")]]);
  const h = await harness({ modelId: "gpt-6.3-astra", enabled: null,
    settings: { compaction: { enabled: false, reserveTokens: 16_384 } } });
  try {
    await h.session.prompt("test");
    const baseline = simulate(h.model.contextWindow, false);
    assert.equal(requests[0].context_management[0].compact_threshold, baseline.threshold);
    assert.equal(baseline.longRequests, 0);
    assert.ok(simulate(872_000, false).longRequests > 0);
    assert.ok(simulate(1_050_000, true).modeledUSD < simulate(1_050_000, false).modeledUSD);
  } finally { await h.close(); }
});

test("client timed goals retain their original deadline across an automatic Astra checkpoint", async t => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "first")], [text("msg_2", "second")]]);
  const h = await harness({ modelId: "gpt-6-astra", factories: [piGoal] });
  try {
    await h.session.prompt("/goal --persistent --time 1h --budget 2000 check fixture");
    const initial = reconstructGoalState(h.manager.getBranch());
    await h.session.prompt("Proceed.");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].reasoning?.experimental, undefined);
    assert.ok(requests[1].input.some(i => i.type === "compaction"));
    assert.ok(JSON.stringify(requests[1].input).includes(initial.deadline));
    const final = reconstructGoalState(h.manager.getBranch());
    assert.equal(final.deadline, initial.deadline);
    assert.equal(final.status, "budget_limited");
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("a persistent turn skips even a saved ordinary checkpoint", async t => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "first")], [text("msg_2", "second")]]);
  let turn = 0;
  const h = await harness({ modelId: "gpt-6.3-astra", extensionLast: true, factories: [
    pi => pi.on("before_provider_request", event => {
      if (++turn === 2) event.payload.reasoning = { experimental: { persistent: { deadline: "24h" } } };
    }),
  ] });
  try {
    await h.session.prompt("ordinary");
    assert.ok(h.manager.getBranch().some(e => e.details?.kind === kind));
    await h.session.prompt("different protocol");
    assert.equal(requests[1].reasoning.experimental.persistent.deadline, "24h");
    assert.equal(requests[1].context_management, undefined);
    assert.equal(requests[1].input.some(i => i.type === "compaction"), false);
  } finally { await h.close(); }
});

// The documented contract requires this package after incompatible transforms.
for (const field of ["persistent", "persistent_effort", "reasoning_deadline", "configuration_update", "previous_response_id", "truncation", "context_management"]) {
    test(`does not enable automatic compaction with ${field} from an earlier transformer`, async (t) => {
      const requests = mockResponses(t, [[text("msg_1", "answer")]]);
      const h = await harness({ extensionLast: true, factories: [(pi) => pi.on("before_provider_request", (event) => {
        const payload = event.payload;
        if (field === "configuration_update") payload.input.push({ type: field, reasoning: { effort: "low" }, unsupported: true });
        else if (field === "persistent") payload.reasoning = { experimental: { persistent: { deadline: "24h" } } };
        else if (field === "persistent_effort") payload.input.push({ type: "configuration_update", reasoning: { effort: "persistent" } });
        else if (field === "reasoning_deadline") payload.input.push({ type: field, reason: "activated" });
        else payload[field] = field === "context_management" ? [{ type: "compaction", compact_threshold: 5555 }] : "fixture";
      })] });
      try {
        await h.session.prompt("test");
        assert.deepEqual(requests[0].context_management, field === "context_management"
          ? [{ type: "compaction", compact_threshold: 5555 }] : undefined);
      } finally { await h.close(); }
    });
}

for (const provider of ["openai", codex]) for (const mode of ["off", "on", "only"]) {
  test(`${provider}: automatic requests preserve Pi's effective ${mode} codemode loadout and Fast`, async (t) => {
    const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]], provider);
    const h = await harness({ provider, modelId: "gpt-6.3-astra", thinkingLevel: "max", settings: {
      defaultTools: ["read", "bash", "edit", "write", ...(mode === "off" ? [] : ["codemode"])],
    }, factories: [fast, ...(mode === "off" ? [] : [createCodemodeExtension({ mode })]), codexTools] });
    try {
      await h.session.prompt("/fast on");
      await h.session.prompt("old");
      await h.session.prompt("new");
      assert.deepEqual(requests[1].tools, requests[0].tools);
      assert.equal(requests[1].service_tier, requests[0].service_tier);
      assert.equal(requests[1].service_tier, provider === codex ? "priority" : "fast");
      const wire = JSON.stringify(requests[0].tools);
      if (mode !== "off") assert.match(wire, /codemode/);
      if (mode === "only") assert.equal(requests[0].tools.some((tool) => tool.name === "read"), false);
      assert.equal(requests[1].input.some((i) => i.type === "compaction"), true);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("repeated checkpoints replace the old window once and do not double-count usage", async (t) => {
  const requests = mockResponses(t, [
    [checkpoint("cmp_1"), text("msg_1", "one")],
    [text("msg_2", "two"), checkpoint("cmp_2")],
    [text("msg_3", "three")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("first");
    await h.session.prompt("second");
    await h.session.prompt("third");
    assert.deepEqual(requests[2].input.filter((i) => i.type === "compaction"), [checkpoint("cmp_2")]);
    assert.equal(JSON.stringify(requests[2].input).includes("opaque-cmp_1"), false);
    assert.equal(JSON.stringify(requests[2].input).includes('"two"'), false);
    assert.equal(h.session.getSessionStats().tokens.total, 3000);
  } finally { await h.close(); }
});

test("model switches use a single handoff instead of replaying an incompatible checkpoint", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "one")], [text("msg_h", "prior facts")], [text("msg_2", "two")]]);
  const h = await harness();
  try {
    await h.session.prompt("first");
    await h.session.setModel({ ...h.model, id: "gpt-5.6-sol" });
    await h.session.prompt("second");
    assert.equal(requests.length, 3);
    assert.equal(requests[1].model, h.model.id);
    assert.equal(requests[2].model, "gpt-5.6-sol");
    assert.equal(requests[2].input.some((i) => i.type === "compaction"), false);
    assert.match(JSON.stringify(requests[2].input), /prior facts/);
  } finally { await h.close(); }
});

for (const failure of ["fetch failed", "terminated: Body Timeout Error (UND_ERR_BODY_TIMEOUT)",
  "WebSocket stream closed before response.completed", 408, 429, 503]) {
  test(`automatic mode survives ${failure} without issuing a retry`, async t => {
    const requests = mockResponses(t, [
      typeof failure === "number" ? new Response('{"error":{"message":"temporary failure"}}', { status: failure })
        : new TypeError(failure),
      [checkpoint(), text("msg_recovered", "done")],
    ]);
    const h = await harness();
    try {
      await h.session.prompt("first");
      assert.equal(requests.length, 1);
      assert.equal(h.session.messages.at(-1).stopReason, "error");
      assert.equal(h.manager.getBranch().some(e => e.type === "compaction"), false);
      await h.session.prompt("second");
      assert.equal(requests[1].context_management?.[0].type, "compaction");
      assert.ok(h.manager.getBranch().some(e => e.type === "compaction"));
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("a rejected request pauses automatic mode but preserves history and does not add paid retries", async (t) => {
  const requests = mockResponses(t, [
    new Response(JSON.stringify({ error: { message: "fixture rejection", type: "invalid_request_error" } }), { status: 400 }),
    [text("msg_2", "two")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("first");
    assert.equal(requests.length, 1);
    await h.session.prompt("second");
    assert.equal(requests[1].context_management, undefined);
    assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
  } finally { await h.close(); }
});

test("automatic compaction saves a separate inference compared with standard Pi compaction", async (t) => {
  const requests = mockResponses(t, [
    [checkpoint(), text("msg_auto", "ORCHID port 4317")],
    [text("msg_summary", "ORCHID uses port 4317.")],
    [text("msg_standard", "ORCHID port 4317")],
  ]);
  const automatic = await harness();
  const standard = await harness({ enabled: false });
  try {
    for (const h of [automatic, standard]) {
      h.manager.appendMessage({ role: "user", content: "ORCHID port 4317", timestamp: 1 });
      h.manager.appendMessage({ role: "user", content: "Keep the port.", timestamp: 2 });
    }
    await automatic.session.prompt("Which port?");
    assert.equal(requests.length, 1);
    await standard.session.compact();
    await standard.session.prompt("Which port?");
    assert.equal(requests.length, 3);
    assert.equal(requests[1].context_management, undefined);
    assert.equal(requests[2].context_management, undefined);
    assert.equal(automatic.session.getSessionStats().tokens.total, 1000);
    assert.equal(standard.session.getSessionStats().tokens.total, 2000);
    // Fixture usage tests accounting only; it is not a real cost/latency result.
  } finally { await automatic.close(); await standard.close(); }
});

for (const mode of ["on", "only"]) {
  for (const position of ["before", "after"]) {
    test(`raw codemode calls survive a checkpoint ${position} the call (${mode})`, async (t) => {
      const call = { type: "custom_tool_call", id: "ctc_code", call_id: "call_code",
        name: "codemode", input: 'text("safe fixture");', status: "completed" };
      const requests = mockResponses(t, [
        position === "before" ? [checkpoint(), call] : [call, checkpoint()],
        [text("msg_done", "done")],
      ]);
      const h = await harness({ settings: { defaultTools: ["read", "codemode"] },
        factories: [createCodemodeExtension({ mode })] });
      try {
        await h.session.prompt("Run the fixture");
        const next = requests[1].input;
        assert.equal(next.filter((i) => i.type === "compaction").length, 1);
        assert.equal(next.filter((i) => i.type === "custom_tool_call").length, position === "before" ? 1 : 0);
        assert.match(JSON.stringify(next.find((i) => i.type === "custom_tool_call_output")), /safe fixture/);
        assert.deepEqual(h.errors, []);
      } finally { await h.close(); }
    });
  }
}

test("branch navigation drops abandoned checkpoints and can restore the selected checkpoint", async (t) => {
  const requests = mockResponses(t, [
    [checkpoint(), text("msg_1", "one")], [text("msg_2", "two")], [text("msg_3", "three")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("first");
    const compact = h.manager.getBranch().find((e) => e.type === "compaction");
    const previous = h.manager.getBranch().find((e) => e.type === "message" && e.message.role === "user");
    await h.session.navigateTree(previous.id, { summarize: false });
    await h.session.prompt("other branch");
    assert.equal(requests[1].input.some((i) => i.type === "compaction"), false);
    await h.session.navigateTree(compact.id, { summarize: false });
    await h.session.prompt("restored");
    assert.equal(requests[2].input.filter((i) => i.type === "compaction").length, 1);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("late tool registration changes the current declaration without reintroducing old history", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "one")], [text("msg_2", "two")]]);
  const h = await harness();
  try {
    await h.session.prompt("old");
    h.api.registerTool({ name: "late_fixture", label: "Late", description: "Late tool override",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [], details: undefined }; } });
    await h.session.prompt("new");
    // Pi can carry a late declaration in an additional_tools input item.
    assert.match(JSON.stringify(requests[1]), /Late tool override/);
    assert.equal(requests[1].input.filter((i) => i.type === "compaction").length, 1);
  } finally { await h.close(); }
});

const explicitKind = "pi-codex-compaction:explicit:v1";
const handoffKind = "pi-codex-compaction:handoff:v1";
const handoffs = h => h.manager.getBranch().filter(e => e.type === "custom" && e.customType === handoffKind);
function seedHistory(h) {
  h.manager.appendMessage({ role: "user", content: "Remember the ORCHID ledger.", timestamp: 1 });
  h.manager.appendMessage({ role: "user", content: "old record ".repeat(600), timestamp: 2 });
  h.manager.appendMessage({ role: "user", content: "latest instruction", timestamp: 3 });
}

// Exercise the real Messages serializer and standard Pi summarizer when leaving
// Responses. The wrapped fetch is the offline Responses fixture, never the network.
async function mockAnthropic(t, h) {
  const model = h.runtime.getModel("anthropic", "claude-sonnet-4-6");
  assert.ok(model);
  await h.credentials.modify("anthropic", async () => ({ type: "api_key", key: "offline-test-fixture" }));
  const responses = globalThis.fetch;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).hostname !== "api.anthropic.com") return responses(url, init);
    const body = JSON.parse(init.body);
    requests.push(body);
    const events = [
      { type: "message_start", message: { id: `msg_other_${requests.length}`, type: "message", role: "assistant",
        model: model.id, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Claude result ${requests.length}` } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  return { model, requests };
}

for (const from of [codex, "openai"]) for (const method of ["in-stream", "explicit"]) {
  for (const to of ["anthropic", from === codex ? "openai" : codex]) {
    test(`${method} checkpoint round trip ${from} → ${to} → ${from}`, async t => {
      const h = await harness({ provider: from, enabled: null });
      t.after(() => h.close());
      const first = method === "explicit" ? [checkpoint()] : [checkpoint(), text("msg_before", "saved answer")];
      const last = [text("msg_after", "back")];
      const other = to === "anthropic";
      const transfer = [text("msg_h", "Confirmed: omitted middle fact. Reference: ORCHID/4317. Next: verify date.")];
      const requests = mockResponses(t, other ? [first, transfer, last] : [first, transfer, [text("msg_away", "away result")], last],
        other ? from : [from, from, to, from]);
      const anthropic = other ? await mockAnthropic(t, h) : undefined;
      h.manager.appendMessage({ role: "user", timestamp: 1,
        content: `first fact ${"a".repeat(9000)} omitted middle fact ${"b".repeat(9000)} final fact` });
      h.manager.appendMessage({ role: "user", timestamp: 2, content: "recent instruction" });
      if (method === "explicit") await h.session.compact("server");
      else await h.session.prompt("save history");
      await h.session.setModel(anthropic?.model ?? h.runtime.getModel(to, h.model.id));
      assert.equal(requests.length, 1, "browsing models is free");
      await h.session.prompt("away question");
      assert.deepEqual(h.errors, []);
      assert.equal(requests.length, other ? 2 : 3);
      const bridge = requests[1];
      assert.equal(bridge.model, h.model.id);
      assert.equal(bridge.input.length, 2);
      assert.deepEqual(bridge.input[0], checkpoint());
      assert.match(bridge.instructions, /objectives.*constraints/);
      assert.equal(bridge.store, false);
      assert.equal(bridge.context_management, undefined);
      assert.equal(bridge.tools?.length ?? 0, 0);
      assert.doesNotMatch(JSON.stringify(bridge), /first fact|saved answer|save history|recent instruction|away question|test assistant|compaction_trigger/);
      const away = other ? anthropic.requests[0] : requests[2];
      assert.ok(away);
      assert.equal(!!away.context_management, !other);
      const wire = JSON.stringify(away);
      assert.match(wire, /omitted middle fact.*ORCHID\/4317.*verify date/);
      assert.match(wire, /away question/);
      assert.match(wire, method === "explicit" ? /recent instruction/ : /saved answer/);
      assert.doesNotMatch(wire, /opaque-cmp|bounded readable fallback|compaction_trigger/);
      const usageEntries = h.manager.getBranch().filter(e => e.type === "usage" && e.kind === "portable_handoff");
      assert.equal(usageEntries.length, 1);
      assert.equal(usageEntries[0].usage.totalTokens, 1000);
      assert.equal(usageEntries[0].provider, from);
      assert.doesNotMatch(JSON.stringify(handoffs(h)), /opaque-cmp|away question|fixture-account|sk-fixture/);
      if (other) {
        await assert.rejects(h.session.compact("server"), /cancelled/i);
        assert.equal(anthropic.requests.length, 1);
      }
      await h.session.setModel(h.model);
      await h.session.prompt("back again");
      assert.equal(requests.length, other ? 3 : 4);
      const back = requests.at(-1);
      assert.ok(back.context_management);
      assert.deepEqual(back.input.filter(i => i.type === "compaction"), [checkpoint()]);
      assert.doesNotMatch(JSON.stringify(back.input), /bounded readable fallback|ORCHID\/4317/);
      assert.match(JSON.stringify(back.input), /away question/);
      assert.match(JSON.stringify(back.input), other ? /Claude result 1/ : /away result/);
      assert.deepEqual(h.errors, []);
    });
  }
}

test("one portable handoff survives reload and multiple destinations; native summary inherits it", async t => {
  const summaries = [];
  const h = await harness({ provider: codex, factories: [pi => pi.on("context_with_system", (e, ctx) => {
    if (ctx.model.provider === "anthropic") summaries.push(e.messages.find(m => m.role === "compactionSummary")?.summary);
  })] });
  t.after(() => h.close());
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "private reasoning", summary: [] };
  const answer = text("msg_facts", "Archive A/13 confirms 1902; 1903 is a hypothesis.");
  const requests = mockResponses(t, [
    [checkpoint(), text("msg_seed", "start")],
    response([reasoning, answer], { terminalOutput: [{ ...reasoning, encrypted_content: "re-encrypted" }, answer] }),
    [text("msg_away", "second destination")],
  ], [codex, codex, "openai"]);
  const anthropic = await mockAnthropic(t, h);
  await h.session.prompt("source");
  await h.session.setModel(anthropic.model);
  await h.session.setModel(h.model);
  await h.session.setModel(anthropic.model);
  assert.equal(requests.length, 1);
  await h.session.prompt("first destination");
  await h.session.reload();
  await h.session.prompt("after reload");
  await h.session.setModel(h.runtime.getModel("openai", h.model.id));
  await h.session.prompt("next destination");
  await h.session.setModel(anthropic.model);
  await h.session.compact("local");
  assert.equal(requests.length, 3);
  // Anthropic can send only the delta on its existing thread. Pi may
  // summarize the retained turn prefix in a separate concurrent request.
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0], summaries[1]);
  assert.match(summaries[1], /Archive A\/13/);
  const native = anthropic.requests.find(b => JSON.stringify(b).includes("<previous-summary>"));
  assert.ok(native);
  for (const body of [requests[2], anthropic.requests[0], native]) {
    assert.match(JSON.stringify(body), /Archive A\/13 confirms 1902/);
    assert.doesNotMatch(JSON.stringify(body), /opaque-cmp|private reasoning|re-encrypted|bounded readable fallback/);
  }
  assert.equal(handoffs(h).filter(e => e.data.summary).length, 1);
  assert.equal(h.manager.getBranch().filter(e => e.kind === "portable_handoff").length, 1);
  assert.doesNotMatch(JSON.stringify(handoffs(h)), /private reasoning|re-encrypted/);
  assert.deepEqual(h.errors, []);
});

test("a forced server checkpoint can use a cached handoff, never the source ciphertext or retained requests", async t => {
  const h = await harness({ provider: codex, settings: { serverCompaction: { retainUserTokens: 100 } } });
  t.after(() => h.close());
  const requests = mockResponses(t, [[checkpoint()], [text("msg_facts", "portable evidence")],
    [text("msg_away", "other route")], [checkpoint("cmp_second")], [text("msg_next", "continued")]],
  [codex, codex, "openai", "openai", "openai"]);
  seedHistory(h);
  await h.session.compact("server");
  await h.session.setModel(h.runtime.getModel("openai", h.model.id));
  h.manager.appendMessage({ role: "user", timestamp: 4, content: "extra retained instruction" });
  await assert.rejects(h.session.compact("server"), /cancelled/i);
  assert.equal(requests.length, 1, "manual attempt cannot spend on an unrelated route");
  await h.session.prompt("foreign question");
  await h.session.compact("server");
  assert.equal(requests.length, 4);
  assert.equal(requests[3].input.at(-1).type, "compaction_trigger");
  assert.match(JSON.stringify(requests[3]), /portable evidence/);
  assert.doesNotMatch(JSON.stringify(requests.slice(1)), /ORCHID ledger/);
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /opaque-cmp|bounded readable fallback/);
  await h.session.prompt("next");
  assert.deepEqual(requests[4].input.filter(i => i.type === "compaction"), [checkpoint("cmp_second")]);
  assert.deepEqual(h.errors, []);
});

test("a sibling branch cannot use another branch's portable handoff", async t => {
  const h = await harness();
  t.after(() => h.close());
  const requests = mockResponses(t, [[checkpoint()], [text("msg_a", "first branch only")], [text("msg_b", "second branch only")]]);
  const anthropic = await mockAnthropic(t, h);
  seedHistory(h);
  await h.session.compact("server");
  const fork = h.manager.getLeafId();
  await h.session.setModel(anthropic.model);
  await h.session.prompt("first branch");
  const firstLeaf = h.manager.getLeafId();
  h.manager.branch(fork);
  await h.session.reload();
  await h.session.setModel(anthropic.model);
  await h.session.prompt("second branch");
  h.manager.branch(firstLeaf);
  await h.session.reload();
  await h.session.setModel(anthropic.model);
  await h.session.prompt("resume branch");
  assert.equal(requests.length, 3);
  assert.equal(anthropic.requests.length, 3);
  for (const [i, body] of anthropic.requests.entries()) {
    assert.match(JSON.stringify(body), i === 1 ? /second branch only/ : /first branch only/);
    assert.doesNotMatch(JSON.stringify(body), i === 1 ? /first branch only/ : /second branch only/);
  }
  assert.deepEqual(h.errors, []);
});

for (const reason of ["off", "credential", "headers", "legacy anchor", "edited anchor", "removed summary", "edited prefix"]) {
  test(`portable handoff eligibility: ${reason}`, async t => {
    const h = await harness({ factories: [pi => pi.on("context", e => {
      if (reason === "removed summary") return { messages: e.messages.filter(m => m.role !== "compactionSummary") };
    })] });
    t.after(() => h.close());
    const requests = mockResponses(t, [[checkpoint(), text("msg_anchor", "reply")], [text("msg_facts", "verified facts")]]);
    const anthropic = await mockAnthropic(t, h);
    await h.session.prompt("source");
    const branch = h.manager.getBranch();
    const entry = branch.find(e => e.type === "compaction");
    if (reason === "off") await h.session.prompt("/server-compaction off");
    if (reason === "credential") await h.runtime.setRuntimeApiKey("openai", "rotated-fixture");
    if (reason === "headers") {
      const get = h.runtime.getAuth.bind(h.runtime);
      t.mock.method(h.runtime, "getAuth", async (...args) => {
        const result = await get(...args);
        if (result.auth) return { ...result, auth: { ...result.auth, headers: { "x-scope": "changed" } } };
        return result;
      });
    }
    if (reason === "legacy anchor") delete entry.details.provider;
    if (reason === "edited anchor" || reason === "edited prefix") {
      const id = reason === "edited anchor" ? entry.firstKeptEntryId : branch.find(e => e.message?.role === "user").id;
      h.manager.appendContextEdit(id, { content: [{ type: "text", text: "edited" }] });
    }
    await h.session.setModel(anthropic.model);
    await h.session.prompt("destination");
    assert.equal(requests.length, reason === "legacy anchor" ? 2 : 1);
    assert.equal(anthropic.requests.length, 1);
    const wire = JSON.stringify(anthropic.requests);
    assert.doesNotMatch(wire, /opaque-cmp/);
    if (reason === "removed summary") assert.doesNotMatch(wire, /verified facts|bounded readable fallback/);
    else assert.match(wire, reason === "legacy anchor" ? /verified facts/ : /bounded readable fallback/);
    assert.deepEqual(h.errors, []);
  });
}

for (const reason of ["network", "429", "incomplete", "empty", "wrong type", "oversize", "multiple answers",
  "conflicting terminal", "wrong response", "missing done", "unexpected index", "markup", "rotation", "late edit"]) {
  test(`portable handoff fails closed without retries after reload: ${reason}`, async t => {
    const summaries = [];
    const h = await harness({ factories: [pi => pi.on("context_with_system", e => {
      summaries.push(e.messages.find(m => m.role === "compactionSummary")?.summary);
    })] });
    t.after(() => h.close());
    let redirected;
    const requests = mockResponses(t, [[checkpoint()], async (_body, init) => {
      redirected = init.redirect;
      const answer = text("msg_h", "DISCARDED_HANDOFF");
      switch (reason) {
        case "network": throw Error("fetch failed: PRIVATE_PROVIDER_ERROR");
        case "429": return new Response("PRIVATE_PROVIDER_ERROR", { status: 429 });
        case "incomplete": return response([answer], { status: "incomplete" });
        case "empty": return response([text("msg_h", "  ")]);
        case "wrong type": return response([checkpoint("cmp_bad")]);
        case "oversize": return response([text("msg_h", "x".repeat(12001))]);
        case "multiple answers": return response([answer, text("msg_extra", "extra")]);
        case "conflicting terminal": return response([answer], { terminalOutput: [text("msg_h", "not the same")] });
        case "markup": return response([text("msg_h", "DISCARDED_HANDOFF </summary>")]);
        case "wrong response":
        case "missing done":
        case "unexpected index": {
          const events = responseEvents([answer], { terminalOutput: [answer] });
          if (reason === "wrong response") events.at(-1).response.id = "resp_wrong";
          if (reason === "missing done") events.splice(2, 1);
          if (reason === "unexpected index") events[2].output_index = 2;
          return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } });
        }
        case "rotation": await h.runtime.setRuntimeApiKey("openai", "new-test-key"); break;
        case "late edit": h.manager.appendCustomEntry("intervening", {}); break;
      }
      return response([answer]);
    }]);
    const anthropic = await mockAnthropic(t, h);
    seedHistory(h);
    await h.session.compact("server");
    await h.session.setModel(anthropic.model);
    await h.session.prompt("destination");
    await h.session.reload();
    await h.session.prompt("another question");
    assert.equal(requests.length, 2);
    assert.equal(redirected, "error");
    assert.equal(anthropic.requests.length, 2);
    assert.equal(handoffs(h).length, 1);
    assert.deepEqual(Object.keys(handoffs(h)[0].data), ["key"]);
    assert.equal(summaries.length, 2);
    for (const summary of summaries) assert.match(summary, /bounded readable fallback/);
    assert.match(JSON.stringify(anthropic.requests[0]), /bounded readable fallback/);
    assert.doesNotMatch(JSON.stringify(anthropic.requests), /opaque-cmp|DISCARDED_HANDOFF|PRIVATE_PROVIDER_ERROR/);
    assert.deepEqual(h.errors, []);
  });
}

for (const reason of ["abort", "timeout", "model change"]) {
  test(`portable handoff propagates ${reason} and discards a late result without retrying`, async t => {
    const h = await harness({ provider: codex });
    t.after(() => h.close());
    const timeout = new AbortController();
    const original = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", ms => ms === 90000 ? timeout.signal : original(ms));
    let cancelled, abort;
    const requests = mockResponses(t, [[checkpoint()], async (_body, init) => {
      if (reason === "abort") abort = h.session.abort();
      if (reason === "timeout") timeout.abort();
      if (reason === "model change") {
        await h.session.setModel(h.model);
        await h.session.setModel(anthropic.model);
      }
      cancelled = init.signal.aborted;
      return response([text("msg_late", "MUST_NOT_APPEAR")]);
    }], codex);
    const anthropic = await mockAnthropic(t, h);
    seedHistory(h);
    await h.session.compact("server");
    await h.session.setModel(anthropic.model);
    await h.session.prompt("destination");
    await abort;
    assert.equal(cancelled, true);
    assert.equal(handoffs(h).length, 1);
    assert.equal(handoffs(h)[0].data.summary, undefined);
    await h.session.prompt("resume");
    assert.equal(requests.length, 2);
    assert.ok(anthropic.requests.length);
    assert.match(JSON.stringify(anthropic.requests), /bounded readable fallback/);
    assert.doesNotMatch(JSON.stringify(anthropic.requests), /MUST_NOT_APPEAR|opaque-cmp/);
    assert.deepEqual(h.errors, []);
  });
}

test("first-turn preflight recovers a portable summary before a smaller model replaces the checkpoint", async t => {
  const h = await harness({ provider: codex, settings: {
    compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
  } });
  t.after(() => h.close());
  const requests = mockResponses(t, [[checkpoint()], [text("msg_facts", "portable preflight facts")],
    [checkpoint("cmp_small")], [text("msg_done", "done")]], [codex, codex, "openai", "openai"]);
  seedHistory(h);
  await h.session.compact("server");
  h.manager.appendMessage({ role: "user", timestamp: 4, content: "small window ".repeat(600) });
  h.manager.appendMessage({ role: "user", timestamp: 5, content: "keep me" });
  const model = { ...h.runtime.getModel("openai", h.model.id), contextWindow: 9600 };
  await h.session.setModel(model);
  await h.session.prompt("pending private question");
  assert.deepEqual(h.errors, []);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].input[0], checkpoint());
  assert.equal(requests[2].input.at(-1).type, "compaction_trigger");
  assert.match(JSON.stringify(requests[2]), /portable preflight facts/);
  assert.doesNotMatch(JSON.stringify(requests[2]), /opaque-cmp|bounded readable fallback/);
  assert.doesNotMatch(JSON.stringify(requests.slice(1, 3)), /pending private question/);
  assert.deepEqual(requests[3].input.filter(i => i.type === "compaction"), [checkpoint("cmp_small")]);
  assert.match(JSON.stringify(requests[3]), /pending private question/);
});

test("a newer OpenAI checkpoint supersedes Codex history rather than reviving a stale checkpoint", async t => {
  const h = await harness({ provider: codex });
  t.after(() => h.close());
  const requests = mockResponses(t, [
    [checkpoint("cmp_old")], [text("msg_one", "first handoff")], [checkpoint("cmp_new"), text("msg_second", "new answer")],
    [text("msg_two", "second handoff")],
    [text("msg_back", "back")],
  ], [codex, codex, "openai", "openai", codex]);
  seedHistory(h);
  await h.session.compact("server");
  await h.session.setModel(h.runtime.getModel("openai", h.model.id));
  await h.session.prompt("new question");
  assert.equal(h.manager.getBranch().filter(e => e.type === "compaction").length, 2);
  await h.session.setModel(h.model);
  await h.session.prompt("back again");
  assert.equal(requests.length, 5);
  assert.ok(requests[4].context_management);
  assert.deepEqual(requests[3].input[0], checkpoint("cmp_new"));
  assert.doesNotMatch(JSON.stringify([requests[2], requests[4]]), /opaque-cmp/);
  assert.match(JSON.stringify(requests[2].input), /first handoff/);
  assert.match(JSON.stringify(requests[4].input), /second handoff/);
  assert.doesNotMatch(JSON.stringify(requests[4].input), /first handoff/);
  assert.match(JSON.stringify(requests[4].input), /new answer/);
  assert.deepEqual(h.errors, []);
});

test("bare compact on Anthropic supersedes the earlier Codex checkpoint on return", async t => {
  const h = await harness({ provider: codex });
  t.after(() => h.close());
  const requests = mockResponses(t, [[checkpoint()], [text("msg_back", "back")]], codex);
  const anthropic = await mockAnthropic(t, h);
  seedHistory(h);
  await h.session.compact("server");
  await h.session.setModel(anthropic.model);
  h.manager.appendMessage({ role: "user", timestamp: 4, content: "keep this request" });
  await h.session.compact();
  assert.equal(anthropic.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(anthropic.requests), /opaque-cmp|context_management|compaction_trigger/);
  assert.match(h.manager.getBranch().at(-1).summary, /Claude result 1/);
  await h.session.setModel(h.model);
  await h.session.prompt("resume");
  assert.equal(requests.length, 2);
  assert.ok(requests[1].context_management);
  assert.doesNotMatch(JSON.stringify(requests[1].input), /opaque-cmp/);
  assert.match(JSON.stringify(requests[1].input), /Claude result 1/);
  assert.match(JSON.stringify(requests[1].input), /keep this request/);
  assert.deepEqual(h.errors, []);
});

test("a provider change cancels pending idle work even after switching straight back", async t => {
  const h = await harness({ provider: codex, settings: {
    compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
    serverCompaction: { background: "idle", idleSeconds: 1 },
  } });
  t.after(() => h.close());
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = mockResponses(t, [
    response([text("msg_begin", "started")], { usage: { ...usage, input_tokens: 160000, total_tokens: 160100 } }),
    async (_body, init) => { sent.resolve(init.signal); await release.promise; return response([checkpoint()]); },
    [text("msg_back", "back")],
  ], codex);
  const anthropic = await mockAnthropic(t, h);
  seedHistory(h);
  await h.session.prompt("begin");
  const timer = setTimeout(() => sent.reject(Error("idle request missing")), 4000);
  try {
    const signal = await sent.promise;
    assert.equal(requests[1].input.at(-1).type, "compaction_trigger");
    await h.session.setModel(anthropic.model);
    assert.equal(signal.aborted, true);
    await h.session.setModel(h.model);
  } finally { clearTimeout(timer); release.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  await h.session.prompt("back again");
  assert.equal(requests.length, 3);
  assert.ok(requests[2].context_management);
  assert.match(JSON.stringify(requests[2].input), /ORCHID ledger/);
  assert.equal(anthropic.requests.length, 0);
  assert.ok(!h.manager.getBranch().some(e => e.type === "compaction"));
  assert.deepEqual(h.errors, []);
});

for (const provider of ["openai", codex]) test(`${provider}: /compact server saves the prefix and replays after reload`, async t => {
  const requests = mockResponses(t, [[checkpoint()], [text("msg_reply", "done")]], provider);
  const h = await harness({ provider, settings: { serverCompaction: { manual: "local", retainUserTokens: 20 } } });
  try {
    seedHistory(h);
    await h.session.compact("server");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].input.at(-1).type, "compaction_trigger");
    assert.equal(requests[0].context_management, undefined);
    assert.doesNotMatch(JSON.stringify(requests[0].input), /latest instruction/);
    const saved = h.manager.getBranch().at(-1);
    assert.equal(saved.details.kind, explicitKind);
    assert.equal(saved.usage.totalTokens, 1000);
    await h.session.reload();
    await h.session.prompt("resume");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].input.filter(i => i.type === "compaction").length, 1);
    const wire = JSON.stringify(requests[1].input);
    assert.match(wire, /Remember the ORCHID ledger/);
    assert.match(wire, /latest instruction/);
    assert.doesNotMatch(wire, /old record|compaction_trigger|bounded readable fallback/);
    assert.equal(h.session.getSessionStats().tokens.total, 2000);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const [command, setting] of [["local", "server"], [undefined, "local"]]) {
  test(`manual ${command ?? "default"} uses local summary with manual=${setting}`, async t => {
    const requests = mockResponses(t, [[text("msg_summary", "local")]]);
    const h = await harness({ settings: { serverCompaction: { manual: setting } } });
    try {
      seedHistory(h);
      await h.session.compact(command);
      assert.equal(requests.length, 1);
      assert.ok(!requests[0].input.some(i => i.type === "compaction_trigger"));
      assert.equal(h.manager.getBranch().at(-1).summary, "local");
    } finally { await h.close(); }
  });
}

test("manual default uses a trigger; invalid output falls back to Pi exactly once", async t => {
  const requests = mockResponses(t, [[checkpoint(), checkpoint("cmp_second")], [text("msg_summary", "fallback")]]);
  const h = await harness();
  try {
    seedHistory(h);
    await h.session.compact();
    assert.equal(requests.length, 2);
    assert.equal(requests[0].input.at(-1).type, "compaction_trigger");
    assert.equal(h.manager.getBranch().at(-1).summary, "fallback");
  } finally { await h.close(); }
});

test("explicit server failure keeps history without a second paid request", async t => {
  const requests = mockResponses(t, [[text("msg_wrong", "not a checkpoint")]]);
  const h = await harness();
  try {
    seedHistory(h);
    const leaf = h.manager.getLeafId();
    await assert.rejects(h.session.compact("server"), /cancelled/i);
    assert.equal(requests.length, 1);
    assert.equal(h.manager.getLeafId(), leaf);
  } finally { await h.close(); }
});

test("manual server honors off without a paid request", async t => {
  const requests = mockResponses(t, []);
  const h = await harness({ enabled: false });
  try {
    seedHistory(h);
    await assert.rejects(h.session.compact("server"), /cancelled/i);
    assert.equal(requests.length, 0);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("aborting a server compact does not start the fallback or adopt partial output", async t => {
  const h = await harness();
  const requests = mockResponses(t, [(_body, init) => {
    assert.equal(init.redirect, "error");
    h.session.abortCompaction();
    assert.equal(init.signal.aborted, true);
    return response([checkpoint()]);
  }]);
  try {
    seedHistory(h);
    const leaf = h.manager.getLeafId();
    await assert.rejects(h.session.compact(), /cancelled/i);
    assert.equal(h.manager.getLeafId(), leaf);
    assert.equal(requests.length, 1);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const blockImages of [false, true]) {
  test(`server image budget moves older images into the prefix, blockImages=${blockImages}`, async t => {
    const requests = mockResponses(t, [[checkpoint()], [text("msg_reply", "done")]]);
    const h = await harness({ settings: {
      compaction: { enabled: false, keepRecentTokens: 5000 },
      images: { blockImages }, serverCompaction: { maxRetainedImages: 0 },
    } });
    try {
      h.manager.appendMessage({ role: "user", content: "start the archive", timestamp: 0 });
      h.manager.appendMessage({ role: "user", content: "archived ".repeat(3500), timestamp: 1 });
      h.manager.appendCustomMessageEntry("hidden-test", "do-not-export", false);
      h.manager.appendMessage({ role: "user", timestamp: 2, content: [
        { type: "text", text: "scan caption" }, { type: "image", mimeType: "image/png", data: "YWJjZA==" },
      ] });
      const recent = h.manager.appendMessage({ role: "user", content: "Keep me!", timestamp: 3 });
      await h.session.compact("server");
      const saved = h.manager.getBranch().at(-1);
      assert.equal(saved.firstKeptEntryId, recent);
      assert.doesNotMatch(saved.summary, /do-not-export|YWJjZA==/);
      const wire = JSON.stringify(requests[0]);
      assert.doesNotMatch(wire, /do-not-export|Keep me!/);
      assert.match(wire, /scan caption/);
      assert.equal(wire.includes("YWJjZA=="), !blockImages);
      await h.session.prompt("resume");
      assert.match(JSON.stringify(requests[1]), /Keep me!/);
      assert.doesNotMatch(JSON.stringify(requests[1]), /scan caption|YWJjZA==/);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("explicit compaction continues through an in-stream checkpoint and its exact suffix", async t => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_first", "preserve this suffix")],
    [checkpoint("cmp_b")], [text("msg_reply", "done")]]);
  const h = await harness();
  try {
    await h.session.prompt("original history");
    h.manager.appendMessage({ role: "user", content: "last request", timestamp: 4 });
    await h.session.compact("server");
    assert.deepEqual(requests[1].input.filter(i => i.type === "compaction"), [checkpoint()]);
    assert.equal(JSON.stringify(requests[1]).split("preserve this suffix").length, 2);
    assert.doesNotMatch(JSON.stringify(requests[1]), /last request|bounded readable fallback/);
    await h.session.prompt("resume");
    assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint("cmp_b")]);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("a second explicit checkpoint compacts through the first without restoring old history", async t => {
  const requests = mockResponses(t, [[checkpoint()], [checkpoint("cmp_b")], [text("msg_reply", "done")]]);
  const h = await harness({ settings: { serverCompaction: { retainUserTokens: 12 } } });
  try {
    seedHistory(h);
    await h.session.compact();
    h.manager.appendMessage({ role: "user", content: "newest request", timestamp: 4 });
    await h.session.compact();
    await h.session.prompt("resume");
    assert.deepEqual(requests[1].input.filter(i => i.type === "compaction"), [checkpoint()]);
    assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint("cmp_b")]);
    assert.equal(JSON.stringify(requests[2].input).split("Remember the ORCHID ledger.").length, 2);
    assert.doesNotMatch(JSON.stringify(requests.slice(1)), /old record|bounded readable fallback/);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("threshold recovery spends one trigger before Pi's summarizer and records its usage once", async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } } });
  const high = { ...usage, input_tokens: h.model.contextWindow - 4096, total_tokens: h.model.contextWindow - 3996 };
  const requests = mockResponses(t, [
    response([text("msg_answer", "done")], { usage: high }), [checkpoint()], [text("msg_next", "continued")],
  ]);
  try {
    seedHistory(h);
    await h.session.prompt("continue");
    assert.equal(requests.length, 2);
    assert.ok(requests[0].context_management);
    assert.equal(requests[1].input.at(-1).type, "compaction_trigger");
    assert.equal(h.manager.getBranch().at(-1).details.kind, explicitKind);
    await h.session.prompt("next");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint()]);
    assert.equal(h.session.getSessionStats().tokens.total, high.total_tokens + 2000);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("overflow recovery keeps the unanswered prompt for Pi's single retry", async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } } });
  const overflow = new Response(JSON.stringify({ error: {
    code: "context_length_exceeded", message: "This model's maximum context length is 262144 tokens.",
  } }), { status: 400, headers: { "content-type": "application/json" } });
  const requests = mockResponses(t, [overflow, [checkpoint()], [text("msg_retry", "answer")]]);
  try {
    seedHistory(h);
    await h.session.prompt("unanswered question");
    assert.equal(requests.length, 3);
    assert.equal(requests[1].input.at(-1).type, "compaction_trigger");
    assert.doesNotMatch(JSON.stringify(requests[1].input), /unanswered question/);
    assert.deepEqual(requests[2].input.filter(i => i.type === "compaction"), [checkpoint()]);
    assert.equal(JSON.stringify(requests[2].input).split("unanswered question").length, 2);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("explicit checkpoint never crosses an OAuth credential change", async t => {
  const requests = mockResponses(t, [[checkpoint()], [text("msg_reply", "done")]], codex);
  const h = await harness({ provider: codex });
  try {
    seedHistory(h);
    await h.session.compact("server");
    await h.credentials.modify(codex, async () => ({ type: "oauth", access: `${codexToken}2`,
      refresh: "fixture", expires: Date.now() + 3600000 }));
    await h.session.prompt("resume");
    assert.doesNotMatch(JSON.stringify(requests[1]), /opaque-cmp/);
    assert.match(JSON.stringify(requests[1]), /bounded readable fallback/);
  } finally { await h.close(); }
});

test("a large incoming prompt compacts before inference, without summarizing the new prompt", async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } } });
  const requests = mockResponses(t, [
    response([text("msg_start", "working")], { usage: { ...usage, input_tokens: h.model.contextWindow - 10000,
      total_tokens: h.model.contextWindow - 9900 } }),
    [checkpoint()], [text("msg_done", "done")],
  ]);
  try {
    seedHistory(h);
    await h.session.prompt("begin");
    assert.equal(requests.length, 1);
    await h.session.prompt("pending input ".repeat(1100));
    assert.equal(requests.length, 3);
    assert.equal(requests[1].input.at(-1).type, "compaction_trigger");
    assert.doesNotMatch(JSON.stringify(requests[1]), /pending input/);
    assert.ok(requests[2].input.some(i => i.type === "compaction"));
    assert.match(JSON.stringify(requests[2]), /pending input/);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("a model downshift prepares the projected history on the newly selected route", async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } } });
  const smaller = { ...h.model, id: "gpt-6-small-fixture", contextWindow: 9600 };
  const requests = mockResponses(t, [[checkpoint()], [text("msg_done", "done")]]);
  try {
    seedHistory(h);
    await h.session.setModel(smaller);
    await h.session.prompt("continue on new model");
    assert.equal(requests[0].model, smaller.id);
    assert.equal(requests[0].input.at(-1).type, "compaction_trigger");
    assert.ok(requests[1].input.some(i => i.type === "compaction"));
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("a failed turn does not rearm idle work or spend a recovery request", async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
    serverCompaction: { background: "idle", idleSeconds: 1337 } } });
  const requests = mockResponses(t, [
    response([text("msg_start", "working")], { usage: { ...usage, input_tokens: 160000, total_tokens: 160100 } }),
    new Error("fetch failed"),
  ]);
  const timers = t.mock.method(globalThis, "setTimeout");
  const idleTimers = () => timers.mock.calls.filter(call => call.arguments[1] === 1337000).length;
  try {
    seedHistory(h);
    await h.session.prompt("begin");
    assert.equal(idleTimers(), 1);
    await h.session.prompt("continue");
    assert.equal(idleTimers(), 1);
    assert.equal(requests.length, 2);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const state of ["current", "edited", "pending"]) test(`idle checkpoint handoff: ${state}`, async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
    serverCompaction: { background: "idle", idleSeconds: 1 } } });
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = mockResponses(t, [
    response([text("msg_start", "working")], { usage: { ...usage, input_tokens: 160000, total_tokens: 160100 } }),
    async () => {
      ready.resolve();
      if (state === "pending") await release.promise;
      return response([checkpoint()]);
    }, [text("msg_done", "done")],
  ]);
  try {
    seedHistory(h);
    await h.session.prompt("begin");
    assert.equal(requests.length, 1);
    const timer = setTimeout(() => ready.reject(Error("idle request missing")), 4000);
    try { await ready.promise; } finally { clearTimeout(timer); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests[1].input.at(-1).type, "compaction_trigger");
    assert.ok(!h.manager.getBranch().some(e => e.type === "compaction"));
    if (state === "edited") {
      const old = h.manager.getBranch().find(e => e.type === "message" && e.message.role === "user");
      h.manager.appendContextEdit(old.id, { content: [{ type: "text", text: "edited objective" }] });
    } else if (state === "pending") {
      const manual = h.session.compact("server");
      setImmediate(release.resolve);
      await manual;
      assert.equal(requests.length, 2, "manual compaction must join pending preparation");
    }
    await h.session.prompt("continue");
    assert.equal(requests.length, 3);
    assert.equal(requests[2].input.some(i => i.type === "compaction"), state !== "edited");
    if (state === "edited") assert.match(JSON.stringify(requests[2].input), /edited objective/);
    assert.deepEqual(h.errors, []);
  } finally { release.resolve(); await h.close(); }
});

for (const timing of ["before adoption", "while checking credentials"]) {
  test(`speculative checkpoint yields to steering ${timing}`, async t => {
    const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
      serverCompaction: { background: "speculative" } }, factories: [pi => pi.registerTool({
        name: "test_read", label: "Read", description: "Synthetic read",
        parameters: { type: "object", properties: {} },
        async execute() { return { content: [{ type: "text", text: "fresh tool result" }] }; },
      })] });
    t.after(() => h.close());
    const call = { type: "function_call", id: "fc_read", call_id: "call_read", name: "test_read",
      arguments: "{}", status: "completed" };
    const getAuth = h.runtime.getAuth.bind(h.runtime);
    let injected = false;
    const steer = async () => {
      injected = true;
      await h.session.steer("new instruction");
    };
    const respond = async payload => {
      if (payload.input.at(-1).type === "compaction_trigger") return response([checkpoint()]);
      // Let the parallel request finish before the continuation settles.
      await new Promise(resolve => setImmediate(resolve));
      if (timing === "before adoption") await steer();
      else t.mock.method(h.runtime, "getAuth", async (...args) => {
        if (!injected) await steer();
        return getAuth(...args);
      });
      return response([text("msg_cont", "suffix answer")]);
    };
    const requests = mockResponses(t, [
      response([call], { usage: { ...usage, input_tokens: 160000, total_tokens: 160100 } }),
      respond, respond, [text("msg_done", "done")],
    ]);
    seedHistory(h);
    await h.session.prompt("begin");
    assert.ok(injected);
    assert.equal(requests.length, 4);
    assert.equal(requests.filter(body => body.input.at(-1).type === "compaction_trigger").length, 1);
    assert.ok(!h.manager.getBranch().some(e => e.type === "compaction"));
    assert.match(JSON.stringify(requests[3]), /fresh tool result/);
    assert.match(JSON.stringify(requests[3]), /suffix answer/);
    assert.equal(JSON.stringify(requests[3]).split("new instruction").length, 2);
    assert.equal(h.session.pendingMessageCount, 0);
    assert.deepEqual(h.errors, []);
  });
}

for (const inline of [false, true]) test(`speculation preserves new tool results and yields to in-stream adoption (inline=${inline})`, async t => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 },
    serverCompaction: { background: "speculative" } }, factories: [pi => pi.registerTool({
      name: "test_read", label: "Read", description: "Synthetic read",
      parameters: { type: "object", properties: {} },
      async execute() { return { content: [{ type: "text", text: "fresh tool result" }], details: undefined }; },
    })] });
  const call = { type: "function_call", id: "fc_read", call_id: "call_read", name: "test_read",
    arguments: "{}", status: "completed" };
  const respond = async payload => {
    if (payload.input.at(-1).type === "compaction_trigger") return response([checkpoint()]);
    await new Promise(resolve => setImmediate(resolve));
    return response([...(inline ? [checkpoint("inline")] : []), text("msg_cont", "suffix answer")]);
  };
  const requests = mockResponses(t, [
    response([call], { usage: { ...usage, input_tokens: 160000, total_tokens: 160100 } }),
    respond, respond, [text("msg_done", "done")],
  ]);
  try {
    seedHistory(h);
    await h.session.prompt("begin");
    assert.equal(requests.length, 3);
    await h.session.prompt("next");
    assert.equal(requests.length, 4);
    assert.deepEqual(requests[3].input.filter(i => i.type === "compaction"), [inline ? checkpoint("inline") : checkpoint()]);
    assert.equal(h.manager.getBranch().filter(e => e.type === "compaction").length, 1);
    if (!inline) assert.match(JSON.stringify(requests[3].input), /fresh tool result/);
    assert.match(JSON.stringify(requests[3].input), /suffix answer/);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("custom manual compaction still uses standard Pi without context_management", async (t) => {
  const requests = mockResponses(t, [[text("msg_summary", "focused summary")]]);
  const h = await harness();
  try {
    h.manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    h.manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
    const result = await h.session.compact("Focus on release facts");
    assert.equal(result.summary.includes("focused summary"), true);
    assert.equal(requests[0].context_management, undefined);
    assert.match(JSON.stringify(requests[0]), /Focus on release facts/);
  } finally { await h.close(); }
});

test("invalid or too-late thresholds leave ordinary inference unchanged", async (t) => {
  const requests = mockResponses(t, [[text("msg_1", "one")], [text("msg_2", "two")]]);
  const h = await harness({ enabled: false });
  try {
    await h.session.prompt("/server-compaction on 999");
    await h.session.prompt("first");
    assert.equal(requests[0].context_management, undefined);
    await h.session.prompt("/server-compaction on 999999999");
    await h.session.prompt("second");
    assert.equal(requests[1].context_management, undefined);
  } finally { await h.close(); }
});

test("Pi's enabled threshold safety net still summarizes when both server attempts return no checkpoint", async (t) => {
  const h = await harness({ settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } } });
  const requests = mockResponses(t, [
    [text("msg_initial", "ready")],
    response([text("msg_answer", "done")], { usage: { ...usage,
      input_tokens: h.model.contextWindow - 4096, total_tokens: h.model.contextWindow - 3996 } }),
    [text("msg_wrong", "no checkpoint")],
    [text("msg_summary", "small summary")],
    [text("msg_prefix", "small turn prefix")],
  ]);
  try {
    // Persist the initial loadout before adding old history. Otherwise Pi must
    // declare its tools inline after that history, which is now ineligible.
    await h.session.prompt("initialize the session");
    h.manager.appendMessage({ role: "user", content: "old context ".repeat(3000), timestamp: 1 });
    h.manager.appendMessage({ role: "user", content: "recent", timestamp: 2 });
    h.session.agent.state.messages = h.manager.buildSessionProjection().messages;
    await h.session.prompt("continue");
    assert.equal(requests.length, 5, "initialization, ordinary inference, explicit recovery, two local summaries");
    assert.equal(requests[2].input.at(-1).type, "compaction_trigger");
    assert.ok(requests[0].context_management);
    assert.ok(requests[1].context_management);
    assert.equal(requests[2].context_management, undefined);
    assert.equal(requests[3].context_management, undefined);
    assert.ok(h.manager.getBranch().some((e) => e.type === "compaction" && e.details?.kind !== kind));
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("an adopted checkpoint avoids Pi's compaction pause across a tool continuation with the safety net enabled", async (t) => {
  let localCompactions = 0;
  let toolExecutions = 0;
  const h = await harness({
    settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } },
    factories: [(pi) => {
      pi.on("session_before_compact", () => { localCompactions++; });
      pi.registerTool({
        name: "flow_fixture", label: "Flow fixture", description: "Test uninterrupted tool continuation",
        parameters: { type: "object", properties: {} },
        async execute() {
          toolExecutions++;
          return { content: [{ type: "text", text: "tool finished" }], details: undefined };
        },
      });
    }],
  });
  const events = [];
  const unsubscribe = h.session.subscribe((event) => events.push(event.type));
  // Report pre-compaction usage above Pi's local threshold. It must not cause a
  // second compaction after the server checkpoint has replaced that context.
  const preCompactionUsage = { ...usage, input_tokens: h.model.contextWindow - 4096,
    total_tokens: h.model.contextWindow - 3996 };
  const call = { type: "function_call", id: "fc_flow", call_id: "call_flow",
    name: "flow_fixture", arguments: "{}", status: "completed" };
  const requests = mockResponses(t, [
    response([checkpoint(), call], { usage: preCompactionUsage }),
    [text("msg_final", "continued without a separate summary")],
    [text("msg_next", "next user turn")],
  ]);
  try {
    await h.session.prompt("/server-compaction on"); // Exercise the normal default, not the 1,000-token probe.
    await h.session.prompt("do the work");
    assert.equal(requests.length, 2, "only inference and its tool continuation");
    assert.equal(toolExecutions, 1);
    assert.deepEqual(requests[0].context_management, [{
      type: "compaction", compact_threshold: Math.floor((h.model.contextWindow - 8192) * 0.6),
    }]);
    assert.deepEqual(requests[1].input.find((item) => item.type === "compaction"), checkpoint());
    assert.equal(requests[1].input.find((item) => item.type === "function_call_output").output, "tool finished");
    await h.session.prompt("continue");
    assert.equal(requests.length, 3, "no extra pre-prompt or post-response summary");
    assert.equal(localCompactions, 0);
    assert.equal(events.includes("compaction_start"), false);
    assert.equal(h.session.autoCompactionEnabled, true, "the safety net was not disabled");
    assert.equal(h.session.getSessionStats().tokens.total, preCompactionUsage.total_tokens + 2000);
    assert.deepEqual(h.errors, []);
  } finally { unsubscribe(); await h.close(); }
});

test("text streams before response completion without waiting for turn-end adoption", async (t) => {
  let controller;
  let closed = false;
  let timeout;
  let markText;
  let markCheckpoint;
  const textSeen = new Promise((resolve) => { markText = resolve; });
  const checkpointSeen = new Promise((resolve) => { markCheckpoint = resolve; });
  const encoder = new TextEncoder();
  const send = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  const body = new ReadableStream({ start(value) { controller = value; } });
  const requests = mockResponses(t, [
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
    [text("msg_next", "next")],
  ]);
  const h = await harness({
    settings: { compaction: { enabled: true, reserveTokens: 8192, keepRecentTokens: 1 } },
    factories: [(pi) => pi.on("provider_stream_event", (event) => {
      if (event.data?.type === "response.output_item.done" && event.data.item?.type === "compaction") markCheckpoint();
    })],
  });
  const events = [];
  const unsubscribe = h.session.subscribe((event) => {
    events.push(event.type);
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") markText();
  });
  let running;
  try {
    send({ type: "response.created", response: { id: "resp_stream", status: "in_progress" } });
    send({ type: "response.output_item.added", output_index: 0,
      item: { ...text("msg_before", ""), content: [] } });
    send({ type: "response.content_part.added", output_index: 0, content_index: 0,
      part: { type: "output_text", text: "", annotations: [] } });
    send({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "Working." });
    send({ type: "response.output_item.done", output_index: 0, item: text("msg_before", "Working.") });
    send({ type: "response.output_item.done", output_index: 1, item: checkpoint() });
    running = h.session.prompt("old");
    await Promise.race([
      Promise.all([textSeen, checkpointSeen]),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Text was not streamed")), 3000); }),
    ]);
    clearTimeout(timeout);
    assert.equal(requests.length, 1);
    assert.equal(h.manager.getBranch().some((entry) => entry.type === "compaction"), false,
      "checkpoint is not committed before the response succeeds");
    assert.equal(events.includes("compaction_start"), false);
    send({ type: "response.output_item.added", output_index: 2,
      item: { ...text("msg_after", ""), content: [] } });
    send({ type: "response.output_item.done", output_index: 2, item: text("msg_after", "Done.") });
    send({ type: "response.completed", response: { id: "resp_stream", status: "completed", output: [], usage } });
    controller.close();
    closed = true;
    await running;
    assert.equal(h.manager.getBranch().some((entry) => entry.type === "compaction" && entry.details?.kind === kind), true);
    await h.session.prompt("new");
    assert.deepEqual(requests[1].input.find((item) => item.type === "compaction"), checkpoint());
    assert.equal(requests[1].input.some((item) => item.id === "msg_before"), false);
    assert.equal(requests[1].input.find((item) => item.id === "msg_after").content[0].text, "Done.");
    assert.equal(events.includes("compaction_start"), false);
    assert.deepEqual(h.errors, []);
  } finally {
    clearTimeout(timeout);
    if (!closed) controller.error(new Error("Test stream cleanup"));
    await running?.catch(() => {});
    unsubscribe();
    await h.close();
  }
});

test("message_end redaction prevents adopting an unredacted raw suffix", async (t) => {
  mockResponses(t, [[checkpoint(), text("msg_secret", "sensitive answer")]]);
  const h = await harness({ extensionLast: true, factories: [(pi) => pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    return { message: { ...event.message, content: [{ type: "text", text: "redacted" }] } };
  })] });
  try {
    await h.session.prompt("old");
    assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
    assert.doesNotMatch(JSON.stringify(h.manager.buildSessionProjection().messages), /sensitive answer/);
  } finally { await h.close(); }
});

for (const route of ["openai", codex]) test(`${route}: local verification uses the payload hook without a credential`, async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]], route);
  const h = await harness({ provider: route });
  const provider = h.runtime.getProvider(route);
  let serializations = 0;
  t.mock.method(h.runtime, "getProvider", () => ({ ...provider,
    streamSimple(model, context, options) {
      serializations++;
      if (route === codex) assert.notEqual(options.apiKey, codexToken);
      else assert.equal(options.apiKey, "serialization-only");
      assert.equal(options.transport, "sse");
      assert.equal(options.maxRetries, 0);
      assert.equal(options.cacheRetention, "none");
      assert.equal(options.signal.aborted, false);
      return provider.streamSimple(model, context, { ...options,
        onPayload(payload, selectedModel) {
          assert.equal(serializations, 1);
          assert.ok(payload.input.some((item) => item.id === "msg_1"));
          assert.throws(() => options.onPayload(payload, selectedModel), /Serialization only/);
          assert.equal(options.signal.aborted, true);
          throw new Error("Stopped before inference");
        },
        fetch() { assert.fail("Serialization must stop before fetch"); },
      });
    },
  }));
  try {
    await h.session.prompt("old");
    assert.equal(serializations, 1);
    await h.session.prompt("new");
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].input.find((item) => item.type === "compaction"), checkpoint());
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

for (const route of ["openai", codex]) for (const fault of ["missing-provider", "missing-payload-hook", "serialization-error"]) {
  test(`${route}: serialization ${fault} fails closed without extra inference`, async (t) => {
    const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]], route);
    const h = await harness({ provider: route });
    const provider = h.runtime.getProvider(route);
    let blockedFetches = 0;
    t.mock.method(h.runtime, "getProvider", () => fault === "missing-provider" ? undefined : ({ ...provider,
      streamSimple(model, context, options) {
        if (fault === "serialization-error") throw new Error("Synthetic serialization failure");
        assert.equal(options.transport, "sse");
        return provider.streamSimple(model, context, { ...options, onPayload: undefined,
          fetch(...args) { blockedFetches++; return options.fetch(...args); },
        });
      },
    }));
    try {
      await h.session.prompt("preserve history");
      assert.equal(blockedFetches, fault === "missing-payload-hook" ? 1 : 0);
      assert.equal(h.manager.getBranch().some((item) => item.type === "compaction"), false);
      await h.session.prompt("new");
      assert.equal(requests.length, 2);
      assert.match(JSON.stringify(requests[1].input), /preserve history/);
      assert.equal(requests[1].input.some((item) => item.type === "compaction"), false);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("cancellation after receiving a checkpoint neither commits it nor pauses future requests", async (t) => {
  const requests = mockResponses(t, [[checkpoint(), text("msg_1", "answer")], [text("msg_2", "next")]]);
  const h = await harness({ factories: [(pi) => pi.on("provider_stream_event", (event, ctx) => {
    if (event.data?.type === "response.output_item.done" && event.data.item?.type === "compaction") ctx.abort();
  })] });
  try {
    await h.session.prompt("preserve history");
    assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
    assert.match(JSON.stringify(h.manager.buildSessionProjection().messages), /preserve history/);
    await h.session.prompt("continue");
    assert.equal(requests[1].context_management?.[0].type, "compaction");
    assert.ok(!requests[1].input.some(item => item.type === "compaction"));
  } finally { await h.close(); }
});

test("conflicting turn-end context edits take precedence over automatic adoption", async (t) => {
  mockResponses(t, [[checkpoint(), text("msg_1", "answer")]]);
  const h = await harness({ extensionLast: true, factories: [(pi) => pi.on("turn_end", (event) => ({
    entries: [{ type: "context_edit", targetId: event.messageEntryId, replacement: null }],
  }))] });
  try {
    await h.session.prompt("preserve history");
    assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
  } finally { await h.close(); }
});

for (const fault of ["gap", "duplicate", "terminal-mismatch", "oversized-terminal"]) {
  test(`stream ${fault} leaves the original history intact`, async (t) => {
    const cp = checkpoint();
    const done = { type: "response.output_item.done", output_index: fault === "gap" ? 1 : 0, item: cp };
    const events = [
      { type: "response.created", response: { id: "resp_1", status: "in_progress" } }, done,
      ...(fault === "duplicate" ? [done] : []),
      { type: "response.completed", response: { id: "resp_1", status: "completed", usage,
        output: fault === "terminal-mismatch" ? [checkpoint("cmp_other")] :
          fault === "oversized-terminal" ? Array(1025).fill(cp) : [] } },
    ];
    mockResponses(t, [new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } })]);
    const h = await harness();
    try {
      await h.session.prompt("old");
      assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), false);
    } finally { await h.close(); }
  });
}

test("uses the complete terminal array when a provider emits no done items", async (t) => {
  const cp = checkpoint();
  const requests = mockResponses(t, [
    response([], { terminalOutput: [cp] }), [text("msg_next", "next")],
  ]);
  const h = await harness();
  try {
    await h.session.prompt("old");
    assert.equal(h.manager.getBranch().some((e) => e.type === "compaction"), true);
    await h.session.prompt("new");
    assert.deepEqual(requests[1].input.find((i) => i.type === "compaction"), cp);
  } finally { await h.close(); }
});

for (const modelId of ["gpt-5.6-sol", "gpt-6-astra"]) {
  test(`preserves reasoning and message phases on ${modelId}`, async (t) => {
    const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-reasoning",
      summary: [{ type: "summary_text", text: "Thinking." }] };
    const message = { ...text("msg_answer", "answer"), phase: "final_answer" };
    const requests = mockResponses(t, [
      [checkpoint(), reasoning, message], [text("msg_next", "next")],
    ]);
    const h = await harness({ modelId });
    try {
      await h.session.prompt("old");
      await h.session.prompt("new");
      const input = requests[1].input;
      assert.deepEqual(input.find((i) => i.type === "compaction"), checkpoint());
      assert.deepEqual(input.find((i) => i.type === "reasoning"), reasoning);
      assert.deepEqual(input.find((i) => i.id === message.id), message);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}
