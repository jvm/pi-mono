import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { codexHarness, requestBody, testToken, textResponse } from "../../../tests/codex-harness.mjs";

process.env.CI = "1";
process.env.PI_OFFLINE = "1";
const { default: reasoning } = await import("../extensions/index.ts");
const { STATE_TYPE, registerLegacyReasoning, rewriteReasoning, supportsReasoningUpdates } = await import("../src/reasoning.ts");
const { default: compaction } = await import("../../pi-codex-compaction/extensions/index.ts");
const { default: fast } = await import("../../pi-fast/extensions/index.ts");
const { default: tools } = await import("../../pi-codex-tools/extensions/index.ts");
const model = {
  id: "gpt-6-astra", provider: "openai-codex", api: "openai-codex-responses",
  baseUrl: "https://chatgpt.com/backend-api", reasoning: true,
};
const user = (text) => ({ role: "user", content: [{ type: "input_text", text }] });
const assistant = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const body = (input, effort = "low") => ({
  model: model.id, input, reasoning: { effort, summary: "auto" }, tools: [],
  service_tier: "priority", prompt_cache_key: "fixture", stream: true, store: false,
});
const stateEntry = (state) => ({ type: "custom", customType: STATE_TYPE, data: state });
const updates = (payload) => payload.input.filter((item) => item.type === "configuration_update");
const effectiveEffort = payload => updates(payload).at(-1)?.reasoning.effort ?? payload.reasoning.effort;

test("native hosts do not register a request hook, even for a first request without updates", () => {
  const pi = { on() { assert.fail("native host must own all effort updates"); } };
  reasoning(pi); // Check the actual entry point and installed host VERSION.
  for (const version of ["1.6.0", "1.6.1", "1.10.0", "2.0.0", "unknown"]) {
    registerLegacyReasoning(pi, version);
  }
});

test("real Pi thinking controls pin effort and replay changes in a standalone install", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init));
    return textResponse();
  });
  const h = await codexHarness([reasoning]);
  try {
    for (const level of ["low", "high", "max", "medium", "xhigh", "low"]) {
      h.session.setThinkingLevel(level);
      await h.session.prompt(`Reply OK at ${level}.`);
      assert.equal(h.session.messages.at(-1).stopReason, "stop");
      assert.equal(requests.at(-1).reasoning.effort, requests[0].reasoning.effort);
      assert.equal(effectiveEffort(requests.at(-1)), level);
      assert.equal(h.session.thinkingLevel, level);
    }
    for (let n = 1; n < requests.length; n++) {
      assert.deepEqual(
        requests[n].input.slice(0, requests[n - 1].input.length),
        requests[n - 1].input,
        "a later request must not move existing updates or history",
      );
    }
    const state = h.sessionManager.getBranch().filter((entry) => entry.customType === STATE_TYPE);
    assert.equal(state.length, 0);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("identical retries and repeated toggles do not duplicate or move updates", () => {
  const first = rewriteReasoning(body([user("first")]), model, []);
  const input = [user("first"), assistant("answer"), user("second")];
  const changed = rewriteReasoning(body(input, "high"), model, [stateEntry(first.state)]);
  const retry = rewriteReasoning(body(input, "max"), model, [stateEntry(changed.state)]);
  assert.deepEqual(retry.payload, changed.payload);
  assert.equal(retry.state, undefined);
  assert.equal(rewriteReasoning(changed.payload, model, [stateEntry(changed.state)]), undefined);
  const next = rewriteReasoning(body([...input, assistant("answer"), user("third")], "max"), model, [stateEntry(changed.state)]);
  assert.deepEqual(updates(next.payload).map((u) => u.reasoning.effort), ["high", "max"]);
});

test("actual provider retries resend the same update without another state entry", async (t) => {
  const requests = [];
  let failNext = false;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init));
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ error: { message: "Service unavailable", code: "server_error" } }), {
        status: 503, headers: { "retry-after-ms": "0" },
      });
    }
    return textResponse();
  });
  const h = await codexHarness([reasoning], { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
  try {
    await h.session.prompt("first");
    h.session.setThinkingLevel("high");
    failNext = true;
    await h.session.prompt("retry");
    assert.equal(h.session.messages.at(-1).stopReason, "stop");
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[1], requests[2]);
    assert.equal(effectiveEffort(requests[2]), "high");
    assert.equal(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE).length, 0);
  } finally { await h.close(); }
});

test("real Pi request hooks reject an oversized user item before full traversal", async (t) => {
  let oversized = false;
  let original;
  let injected;
  let laterReads = 0;
  let checked = 0;
  const hugeText = "x".repeat(16 * 1024 * 1024);
  const inject = (pi) => pi.on("before_provider_request", (event) => {
    if (!oversized) return;
    original = event.payload;
    injected = {
      ...original,
      input: [{
        ...user(hugeText),
        get later() { laterReads++; return "must not traverse after the limit"; },
      }],
    };
    return injected;
  });
  const inspect = (pi) => pi.on("before_provider_request", (event, ctx) => {
    if (!oversized) return;
    checked++;
    assert.equal(event.payload, injected, "unsupported history must retain ordinary Pi effort handling");
    assert.equal(event.payload.reasoning.effort, original.reasoning.effort);
    assert.equal(laterReads, 0);
    assert.equal(ctx.sessionManager.getBranch().filter((entry) => entry.customType === STATE_TYPE).length, 0);
    // Do not serialize or send the oversized fixture through the mock transport.
    return original;
  });
  t.mock.method(globalThis, "fetch", async () => textResponse());
  const h = await codexHarness([inject, reasoning, inspect]);
  try {
    await h.session.prompt("first");
    oversized = true;
    h.session.setThinkingLevel("high");
    await h.session.prompt("bounded fixture");
    assert.equal(checked, 1);
    assert.equal(laterReads, 0);
    assert.equal(h.session.messages.at(-1).stopReason, "stop");
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("tool-only continuations and retry recovery never produce adjacent updates", () => {
  let input = [user("first")];
  let result = rewriteReasoning(body(input), model, []);
  input = [...input, { type: "function_call", name: "fixture", call_id: "c", arguments: "{}" },
    { type: "function_call_output", call_id: "c", output: "ok" }];
  result = rewriteReasoning(body(input, "high"), model, [stateEntry(result.state)]);
  assert.equal(result.payload.input.at(-1).type, "configuration_update");
  input = [...input, user("recovery")];
  result = rewriteReasoning(body(input, "max"), model, [stateEntry(result.state)]);
  assert.equal(updates(result.payload).at(-1).reasoning.effort, "max");
  for (let i = 1; i < result.payload.input.length; i++) {
    assert.ok(!(result.payload.input[i].type === "configuration_update" &&
      result.payload.input[i - 1].type === "configuration_update"));
  }
});

test("resume, fork and branch traversal use only surviving Pi entries", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init)); return textResponse();
  });
  const h = await codexHarness([reasoning]);
  let entries;
  try {
    await h.session.prompt("first");
    const forkPoint = h.sessionManager.getLeafId();
    h.session.setThinkingLevel("high");
    await h.session.prompt("second");
    entries = structuredClone(h.sessionManager.getBranch());
    h.sessionManager.branch(forkPoint);
    h.session.agent.state.messages = h.sessionManager.buildSessionContext().messages;
    h.session.setThinkingLevel("medium");
    await h.session.prompt("branch");
    assert.equal(effectiveEffort(requests.at(-1)), "medium");
    assert.ok(!updates(requests.at(-1)).some(u => u.reasoning.effort === "high"));
  } finally { await h.close(); }
  // Same Pi session format used by resume/import/fork. No runtime state is shared.
  const restored = SessionManager.inMemory("/tmp", { id: "restored-fixture" }, entries);
  const resumed = await codexHarness([reasoning], { sessionManager: restored });
  try {
    resumed.session.setThinkingLevel("max");
    await resumed.session.prompt("resumed");
    assert.equal(effectiveEffort(requests.at(-1)), "max");
    assert.ok(updates(requests.at(-1)).some(u => u.reasoning.effort === "high"));
    assert.deepEqual(resumed.errors, []);
  } finally { await resumed.close(); }
});

for (const factories of [[reasoning, compaction, fast, tools], [tools, fast, compaction, reasoning]]) {
  test(`Codex automatic compaction preserves effort, grammar, Fast and manual summaries (${factories[0].name} first)`, async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const next = requestBody(init); requests.push(next);
      return textResponse();
    });
    const h = await codexHarness(factories);
    try {
      await h.session.prompt("/fast on");
      await h.session.prompt("first");
      h.session.setThinkingLevel("high");
      await h.session.prompt("second");
      h.session.setThinkingLevel("max");
      const before = structuredClone(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE));
      assert.equal(requests.length, 2);
      for (const request of requests) {
        assert.equal(request.context_management?.[0]?.type, "compaction");
        assert.deepEqual(updates(request), []);
        assert.equal(request.service_tier, "priority");
        const declarations = request.tools.flatMap(tool => tool.type === "namespace" ? tool.tools : [tool]);
        assert.equal(declarations.find(t => t.name === "apply_patch")?.type, "custom");
      }
      assert.equal(requests[1].reasoning.effort, "high");
      const result = await h.session.compact();
      assert.notEqual(result.details?.kind, "pi-codex-compaction:automatic:v1");
      assert.ok(requests.length > 2);
      assert.ok(requests.slice(2).every(r => r.context_management === undefined));
      assert.ok(requests.every(r => !r.input.some(i => i.type === "compaction_trigger")));
      assert.deepEqual(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE), before);
      await h.session.prompt("after checkpoint");
      assert.equal(requests.at(-1).context_management?.[0]?.type, "compaction");
      assert.equal(effectiveEffort(requests.at(-1)), "max");
      assert.notEqual(requests.at(-1).input[0].type, "compaction");
      const input = requests.at(-1).input;
      const summaryIndex = input.findIndex(item => item.role === "user" && item.content?.some(block =>
        block.type === "input_text" && block.text.startsWith("The conversation history before this point was compacted")));
      assert.ok(summaryIndex >= 0, "Pi's summary must be retained after its inline declarations");
      h.session.setThinkingLevel("low");
      await h.session.prompt("after checkpoint change");
      assert.equal(requests.at(-1).context_management?.[0]?.type, "compaction");
      assert.equal(effectiveEffort(requests.at(-1)), "low");
      assert.deepEqual(h.sessionManager.getBranch().filter(e => e.customType === STATE_TYPE), []);
      assert.deepEqual(h.errors, []);
    } finally { await h.close(); }
  });
}

test("unsupported models, endpoints, modes and malformed payloads remain untouched", async () => {
  for (const other of [
    { ...model, provider: "openai" }, { ...model, api: "openai-responses" },
    { ...model, id: "gpt-5.5" }, { ...model, id: "gpt-6-astra-pro" },
    { ...model, id: "gpt-6-sol" }, { ...model, id: "gpt-6-luna" }, { ...model, id: "gpt-5.6-sol" },
    { ...model, compat: { supportsMidConvoEffort: false } },
    { ...model, baseUrl: "https://example.com/backend-api" },
    { ...model, baseUrl: "http://chatgpt.com/backend-api" },
    { ...model, baseUrl: "https://chatgpt.com:444/backend-api" },
  ]) {
    assert.equal(supportsReasoningUpdates(other), false);
    assert.equal(rewriteReasoning(body([user("test")]), other, []), undefined);
  }
  for (const payload of [
    undefined, null, [], { ...body([]), input: "prompt" },
    body([user("test")], "none"), body([user("test")], "minimal"),
    { ...body([user("test")]), reasoning: { effort: "high", mode: "pro" } },
    { ...body([user("test")]), multi_agent: {} },
    { ...body([user("test")]), context_management: [] },
    { ...body([user("test")]), truncation: "auto" },
    { ...body([user("test")]), previous_response_id: "id" },
    { ...body([user("test")]), conversation: "id" },
    body([{ type: "agent_message" }]),
  ]) assert.equal(rewriteReasoning(payload, model, []), undefined);

  const handlers = new Map();
  registerLegacyReasoning({
    on: (name, handler) => handlers.set(name, handler), events: { on() {} },
    appendEntry() { assert.fail("must not persist with API-key authentication"); },
  }, "1.5.2");
  assert.equal(handlers.get("before_provider_request")({ payload: body([user("test")]) }, {
    model, modelRegistry: { isUsingOAuth: () => false },
  }), undefined);
});

test("malformed persisted state and rewritten history cannot place unchecked updates", () => {
  const first = rewriteReasoning(body([user("first")]), model, []);
  for (const malformed of [
    null, {}, { ...first.state, version: 9 },
    { ...first.state, baseline: "pro" },
    { ...first.state, extra: "must not copy unknown state fields" },
    { ...first.state, last: { ...first.state.last, extra: "not allowed" } },
    { ...first.state, last: { offset: -1, hash: "not a hash" } },
    { ...first.state, updates: [{ offset: 1, hash: "x", effort: "high" }] },
  ]) {
    const result = rewriteReasoning(body([user("rewritten")], "high"), model, [stateEntry(malformed)]);
    assert.equal(result.payload.reasoning.effort, "high");
    assert.deepEqual(updates(result.payload), []);
  }
  const result = rewriteReasoning(body([user("rewritten")], "high"), model, [stateEntry(first.state)]);
  assert.equal(result.payload.reasoning.effort, "high");
  assert.deepEqual(updates(result.payload), []);
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(rewriteReasoning(body([cyclic]), model, []), undefined);
  assert.equal(rewriteReasoning(body(Array(20_001).fill(user("x"))), model, []), undefined);
  assert.equal(rewriteReasoning(body([user("x".repeat(16 * 1024 * 1024))]), model, []), undefined);
});

test("a user-authored summary prefix is still fingerprinted as user input", () => {
  const prefix = "The conversation history before this point was compacted into the following summary:";
  const first = rewriteReasoning(body([user(`${prefix} original`)]), model, []);
  const result = rewriteReasoning(body([user(`${prefix} different`)], "high"), model, [stateEntry(first.state)]);
  assert.equal(result.payload.reasoning.effort, "high");
  assert.deepEqual(updates(result.payload), []);
});

test("checkpoint detection preserves and fingerprints leading inline declarations", () => {
  const declarations = { type: "additional_tools", tools: [
    { type: "function", name: "fixture", parameters: { type: "object", properties: {} } },
  ] };
  const summary = user("The conversation history before this point was compacted into the following summary: fixture");
  const input = [declarations, summary, assistant("retained"), user("after")];
  const original = structuredClone(input);
  const checkpoint = { type: "compaction", id: "fixture-checkpoint" };
  const first = rewriteReasoning(body(input, "max"), model, [checkpoint]);
  assert.deepEqual(input, original);
  assert.deepEqual(first.payload.input, [
    declarations, summary, { type: "configuration_update", reasoning: { effort: "max" } },
    assistant("retained"), user("after"),
  ]);
  const next = [...input, assistant("answer"), user("next")];
  const entries = [checkpoint, stateEntry(first.state)];
  const continued = rewriteReasoning(body(next, "low"), model, entries);
  assert.deepEqual(updates(continued.payload).map(update => update.reasoning.effort), ["max", "low"]);
  const redefined = [{ ...declarations, tools: [] }, ...next.slice(1)];
  const reset = rewriteReasoning(body(redefined, "high"), model, entries);
  assert.deepEqual(updates(reset.payload).map(update => update.reasoning.effort), ["high"],
    "changed declarations must invalidate the old fingerprint, not replay old effort");
});

test("real compaction failure and cancellation leave saved effort metadata intact", async (t) => {
  let compacting = false;
  let cancel = false;
  let h;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const next = requestBody(init);
    assert.equal(next.input.some((i) => i.type === "compaction_trigger"), false);
    if (!compacting) return textResponse();
    if (cancel) {
      queueMicrotask(() => h.session.abortCompaction());
      return new Promise((_resolve, reject) => {
        const abort = () => reject(new Error("fixture cancellation"));
        init.signal.addEventListener("abort", abort, { once: true });
        if (init.signal.aborted) abort();
      });
    }
    return new Response("", { status: 400 });
  });
  h = await codexHarness([reasoning, compaction]);
  try {
    await h.session.prompt("first");
    h.session.setThinkingLevel("high");
    await h.session.prompt("second");
    const before = structuredClone(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE));
    compacting = true;
    cancel = true;
    await assert.rejects(() => h.session.compact(), /cancel|abort/i);
    assert.deepEqual(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE), before);
    assert.equal(h.sessionManager.getBranch().some((e) => e.type === "compaction"), false);
    cancel = false;
    await assert.rejects(() => h.session.compact());
    assert.deepEqual(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE), before);
  } finally { await h.close(); }
});

// Issue #219: the upstream Codex catalog marks GPT-6.1 Sol and Terra with
// supports_reasoning_effort_updates. Pi 1.4 lacks Terra, so derive it from Astra.
const codexModel = (h, id, overrides = {}) =>
  ({ ...(h.modelRuntime.getModel("openai-codex", id) ?? { ...h.model, id }), ...overrides });

for (const id of ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(`installed extension preserves stock Codex effort history on ${id}`, async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      requests.push(requestBody(init)); return textResponse();
    });
    async function probe(factories) {
      requests.length = 0;
      const h = await codexHarness(factories);
      try {
        await h.session.setModel(codexModel(h, id));
        for (const level of ["low", "high", "max"]) {
          h.session.setThinkingLevel(level);
          await h.session.prompt(`Reply OK at ${level}.`);
          assert.equal(requests.at(-1).model, id);
          assert.equal(effectiveEffort(requests.at(-1)), level);
        }
        assert.deepEqual(h.sessionManager.getBranch().filter(e => e.customType === STATE_TYPE), []);
        assert.deepEqual(h.errors, []);
        return requests.map(r => ({ reasoning: r.reasoning, updates: updates(r) }));
      } finally { await h.close(); }
    }
    assert.deepEqual(await probe([reasoning]), await probe([]));
  });
}

test("models.json compat.supportsMidConvoEffort opts Codex models in or out", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init)); return textResponse();
  });
  const dir = await mkdtemp(join(tmpdir(), "pi-openai-reasoning-models-"));
  const modelsPath = join(dir, "models.json");
  await writeFile(modelsPath, JSON.stringify({ providers: { "openai-codex": { modelOverrides: {
    "gpt-6-luna": { compat: { supportsMidConvoEffort: true } },
    "gpt-6-astra": { compat: { supportsMidConvoEffort: false } },
  } } } }));
  const credentials = new InMemoryCredentialStore();
  await credentials.modify("openai-codex", async () => ({
    type: "oauth", access: testToken, refresh: "unused-fixture", expires: Date.now() + 3_600_000,
  }));
  const modelRuntime = await ModelRuntime.create({ credentials, modelsPath, modelsStorePath: join(dir, "store.json") });
  const h = await codexHarness([reasoning], { modelRuntime });
  t.after(() => rm(dir, { recursive: true, force: true }));
  try {
    for (const [id, expected] of [["gpt-6-luna", ["high"]], ["gpt-6-astra", []]]) {
      await h.session.setModel(modelRuntime.getModel("openai-codex", id));
      h.session.setThinkingLevel("low");
      await h.session.prompt(`first ${id}`);
      h.session.setThinkingLevel("high");
      await h.session.prompt(`second ${id}`);
      assert.equal(requests.at(-1).model, id);
      assert.equal(effectiveEffort(requests.at(-1)), "high");
      assert.equal(updates(requests.at(-1)).length > 0, expected.length > 0);
    }
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("thinking off uses Pi's effective none where supported, then updates resume", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init)); return textResponse();
  });
  const h = await codexHarness([reasoning]);
  try {
    const terra = codexModel(h, "gpt-6.1-terra");
    await h.session.setModel({ ...terra, thinkingLevelMap: { ...terra.thinkingLevelMap, off: "none" } });
    await h.session.prompt("first");
    h.session.setThinkingLevel("off");
    await h.session.prompt("off");
    assert.equal(effectiveEffort(requests.at(-1)), "none");
    h.session.setThinkingLevel("high");
    await h.session.prompt("back");
    assert.equal(effectiveEffort(requests.at(-1)), "high");
    assert.equal(JSON.stringify(h.sessionManager.getBranch().filter((e) => e.customType === STATE_TYPE))
      .includes('"none"'), false);
    assert.deepEqual(h.errors, []);
  } finally { await h.close(); }
});

test("an existing configuration update from Pi or another extension is never duplicated", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init)); return textResponse();
  });
  let injectedInput;
  let inject = false;
  const native = (pi) => pi.on("before_provider_request", (event) => {
    if (inject) {
      injectedInput = [...event.payload.input, { type: "configuration_update", reasoning: { effort: "max" } }];
      return { ...event.payload, input: injectedInput };
    }
  });
  const h = await codexHarness([native, reasoning]);
  try {
    await h.session.prompt("first");
    inject = true;
    h.session.setThinkingLevel("high");
    await h.session.prompt("second");
    assert.deepEqual(updates(requests.at(-1)), injectedInput.filter(item => item.type === "configuration_update"));
  } finally { await h.close(); }
});

test("model switches do not apply Astra updates to unsupported models", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init)); return textResponse();
  });
  const h = await codexHarness([reasoning]);
  try {
    await h.session.prompt("first");
    h.session.setThinkingLevel("high");
    await h.session.prompt("second");
    const otherModel = h.modelRuntime.getModel("openai-codex", "gpt-6-sol");
    assert.ok(otherModel, "The pinned Pi catalog must include the unsupported reasoning-update control");
    await h.session.setModel({ ...otherModel, compat: { ...otherModel.compat, supportsMidConvoEffort: false } });
    await h.session.prompt("other model");
    assert.equal(requests.at(-1).reasoning.effort, "high");
    assert.deepEqual(updates(requests.at(-1)), []);
    await h.session.setModel(h.model);
    h.session.setThinkingLevel("medium");
    await h.session.prompt("back");
    assert.equal(updates(requests.at(-1)).at(-1).reasoning.effort, "medium");
  } finally { await h.close(); }
});

test("bounds effort changes and keeps all unrelated fields unchanged", () => {
  let input = [user("start")];
  let result = rewriteReasoning(body(input), model, []);
  for (let n = 0; n < 128; n++) {
    input = [...input, assistant("ok"), user(String(n))];
    const payload = body(input, n % 2 ? "low" : "high");
    const unchanged = structuredClone(payload);
    result = rewriteReasoning(payload, model, [stateEntry(result.state)]);
    assert.deepEqual(payload, unchanged);
    const { input: _i, reasoning: _r, ...other } = result.payload;
    const { input: _j, reasoning: _s, ...expected } = payload;
    assert.deepEqual(other, expected);
    assert.equal(result.payload.reasoning.summary, "auto");
  }
  assert.equal(result.state.updates.length, 128);
  assert.equal(rewriteReasoning(body([...input, assistant("ok"), user("limit")], "max"), model, [stateEntry(result.state)]), undefined);
});
