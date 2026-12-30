import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as checkpoint } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { codexHarness, requestBody, testToken, textResponse } from "./codex-harness.mjs";
import goal from "../packages/pi-goal/extensions/index.ts";
import { reconstructGoalState } from "../packages/pi-goal/src/state.ts";
import fast from "../packages/pi-fast/extensions/index.ts";
import compaction from "../packages/pi-codex-compaction/extensions/index.ts";
import transport from "../packages/pi-openai-transport/extensions/index.ts";
import patch from "../packages/pi-codex-tools/extensions/index.ts";
import policy from "../packages/pi-dcg/extensions/index.ts";
import inhibit from "../packages/pi-insomnia/extensions/index.ts";
import processes from "../packages/pi-processes/extensions/index.ts";
import { CompletionCoordinator } from "../packages/pi-processes/src/completion.ts";
import usage from "../packages/pi-subs-usage/extensions/index.ts";

process.env.CI = "1";
process.env.PI_OFFLINE = "1";
const modelId = "gpt-6.3-astra";
const deadline = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 86400000).toISOString() };

function sample(hosted = true, name = "get_goal", args = {}, streamedOnly = false) {
  const item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name, arguments: JSON.stringify(args) };
  const output_index = hosted ? 1 : 0;
  return new Response([
    ...(streamedOnly && hosted ? [{ type: "response.output_item.done", output_index: 0, item: deadline }] : []),
    { type: "response.output_item.added", output_index, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", output_index, item },
    { type: "response.completed", response: { id: "resp_tool", status: "completed", output: streamedOnly ? [] : hosted ? [deadline, item] : [item],
      usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
  ].map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

// Inject only OS inhibition and external policy decisions. All Pi hooks,
// loadouts, process execution, serializers and scheduling are real.
// Exercise the transport's explicit SSE opt-out across the same loadouts.
// The transport package tests the active WebSocket path with in-memory peers.
const companions = [fast, compaction, patch, processes, policy, usage, inhibit, transport];
const stack = [goal, ...companions];
const routes = ["key", "siwc", "codex", "client"];
const stateOf = h => reconstructGoalState(h.sessionManager.getBranch());
async function setup(t, provider, factories, { decision = "allow", bindings } = {}) {
  const checks = [];
  const client = {
    probe: async () => ({ version: "1.0.0" }),
    check: async command => {
      checks.push(command);
      return { decision, hook: { permissionDecision: decision, permissionDecisionReason: "Fixture policy" } };
    },
  };
  const inhibitor = {
    isInhibiting: false,
    acquire() { this.isInhibiting = true; return true; },
    release() { this.isInhibiting = false; },
    forceStop() { this.isInhibiting = false; },
  };
  const loaders = factories.map(f => f === inhibit ? pi => inhibit(pi, inhibitor) :
    f === policy ? pi => policy(pi, { client, config: { onError: "block", guardUserBash: false } }) : f);
  const credentials = new InMemoryCredentialStore();
  const oauth = { type: "oauth", access: testToken, refresh: "fixture", expires: Date.now() + 3600000 };
  await credentials.modify("openai-codex", async () => oauth);
  await credentials.modify("openai", async () => provider === "key" ? { type: "api_key", key: "sk-fixture" } : oauth);
  await credentials.modify("mistral", async () => ({ type: "api_key", key: "fixture" }));
  const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, modelsStorePath: null });
  const h = await codexHarness(loaders, { bindings, modelRuntime, modelId: provider === "client" ? "gpt-6-astra" : modelId });
  t.after(async () => {
    try { await h.session.extensionRunner.emit({ type: "session_shutdown" }); }
    finally { await h.close(); }
    assert.equal(inhibitor.isInhibiting, false);
    assert.deepEqual(h.errors, []);
  });
  if (provider === "key" || provider === "siwc") await h.session.setModel(modelRuntime.getModel("openai", modelId));
  if (factories.includes(fast)) await h.session.prompt("/fast on");
  return { ...h, checks, inhibitor };
}

for (const provider of routes) for (const factories of [[goal], stack, stack.toReversed()]) {
  for (const compact of [false, true]) {
    test(`recovery ${provider} ${factories.map(f => f.name).join("/")}: cancel mid-loop, ${compact ? "compact, " : ""}reload and resume`, { timeout: 10000 }, async t => {
      const requests = [];
      const started = Promise.withResolvers();
      t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
      t.mock.method(globalThis, "fetch", async (_url, init) => {
        requests.push(requestBody(init));
        if (requests.length === 1) return sample(provider === "key", "get_goal", {}, compact && provider === "key");
        if (requests.length === 2) return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          started.resolve();
        });
        return textResponse();
      });
      const summarize = pi => pi.on("session_before_compact", event => ({
        compaction: { summary: "Tool work summarized.", firstKeptEntryId: event.branchEntries.at(-1).id,
          tokensBefore: event.preparation.tokensBefore },
      }));
      const h = await setup(t, provider, [summarize, ...factories]);
      const state = () => reconstructGoalState(h.sessionManager.getBranch());
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await h.session.prompt("/goal --persistent --time 5m --budget 22 fixture");
      const original = state();
      const run = h.session.prompt("Proceed.");
      await started.promise;
      if (provider === "key") assert.deepEqual(requests[1].input.filter(i => i.type === "reasoning_deadline"), [deadline]);
      assert.equal(h.inhibitor.isInhibiting, factories.includes(inhibit));
      await h.session.abort();
      await run;
      assert.equal(h.inhibitor.isInhibiting, false);
      assert.equal(state().status, "active");
      if (compact) await h.session.compact("local");
      await h.session.reload();
      t.mock.timers.tick(1000);
      await checkpoint();
      assert.equal(requests.length, 2, "cancellation must survive reload");
      assert.equal(state().deadline, original.deadline);
      if (factories.includes(fast)) await h.session.prompt("/fast on");
      await h.session.prompt("/goal resume");
      t.mock.timers.tick(1);
      await checkpoint();
      await h.session.waitForIdle();
      assert.deepEqual(h.errors, []);
      assert.equal(requests.length, 3);
      const p = requests[2];
      assert.equal(state().status, "budget_limited");
      assert.equal(state().deadline, original.deadline);
      assert.equal(JSON.stringify(p.input).includes("Tool work summarized."), compact);
      assert.equal(p.input.some(i => i.type === "function_call_output"), !compact);
      assert.match(JSON.stringify(p.input), new RegExp(original.deadline));
      if (provider === "key") {
        assert.deepEqual(p.input.filter(i => i.type === "reasoning_deadline"), [deadline]);
        assert.equal(p.reasoning.experimental.persistent.deadline, "24h");
        assert.equal(p.tools.filter(t => t.type === "clock").length, 1);
        assert.equal(p.input.some(i => i.type === "configuration_update"), false);
      } else if (provider === "client") {
        assert.equal(p.reasoning?.experimental, undefined);
        assert.notEqual(p.reasoning?.effort, "disabled");
        assert.equal(!!p.service_tier, factories.includes(fast));
      } else {
        assert.equal(p.reasoning.effort, "disabled");
        assert.match(p.input.at(-1).content, /<persistent_mode>/);
      }
    });
  }
}

// CI: standalone, each alone, each omitted, both extremes and the two
// payload mutators together. Opt in to every subset in both directions.
function* combinations() {
  for (let mask = 0; mask < 2 ** companions.length; mask++) {
    const subset = companions.filter((_, n) => mask & (1 << n));
    if (!process.env.PI_GOAL_ALL_SUBSETS && ![0, 1, companions.length - 1, companions.length].includes(subset.length)
      && !(subset.length === 2 && subset.includes(fast) && subset.includes(compaction))) continue;
    yield [goal, ...subset];
    if (mask) yield [...subset.toReversed(), goal];
  }
}

function offline(t, respond) {
  const requests = [];
  t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(requestBody(init));
    if (requests.length > 6) throw Error("Unexpected repeated fixture request");
    return respond(requests.length, requests.at(-1), init);
  });
  return requests;
}

function mistralResponse(_n, body) {
  const chunk = { id: "fixture", model: body.model,
    choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function mistralModel(h) {
  const model = h.modelRuntime.getModel("mistral", "mistral-5-nano");
  assert.ok(model, "Pi catalog must include Mistral 5 Nano");
  return model;
}

for (const factories of [stack, stack.toReversed()]) {
  const order = factories[0].name;
  test(`active tool and backend switches through Mistral, ${order} first`, { timeout: 10000 }, async t => {
    const requests = offline(t, mistralResponse);
    const h = await setup(t, "key", factories);
    const mistral = mistralModel(h);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await h.session.prompt("/goal --persistent --budget 11 switching fixture");
    const original = stateOf(h);
    for (const model of [mistral, h.model, h.modelRuntime.getModel("openai", modelId), mistral]) {
      await h.session.setModel(model);
      const active = h.api.getActiveTools();
      assert.ok(active.includes("goal_sleep") && active.includes("process_wait"));
      assert.equal(active.includes("apply_patch"), model !== mistral);
      assert.ok(active.includes("edit") && active.includes("write"), "native tools remain callable by codemode");
      assert.equal(stateOf(h).deadline, original.deadline);
    }
    await h.session.prompt("Proceed on Mistral.");
    assert.equal(requests.length, 1);
    const [body] = requests;
    assert.equal(body.model, mistral.id);
    assert.ok(body.tools.some(tool => tool.function?.name === "edit"));
    assert.ok(!body.tools.some(tool => tool.function?.name === "apply_patch"));
    assert.match(JSON.stringify(body.messages), new RegExp(original.deadline));
    assert.doesNotMatch(JSON.stringify(body.messages), /<persistent_mode>/);
    assert.equal(body.context_management ?? body.service_tier ?? body.reasoning?.experimental, undefined);
    assert.equal(stateOf(h).status, "budget_limited");
  });

  test(`TUI subscription display is advisory; HTTP 429 stops persistence, ${order} first`, { timeout: 10000 }, async t => {
    const previous = process.env.PI_MONO_FOOTER;
    process.env.PI_MONO_FOOTER = "text";
    t.after(() => {
      if (previous === undefined) delete process.env.PI_MONO_FOOTER;
      else process.env.PI_MONO_FOOTER = previous;
    });
    const statuses = new Map();
    const widgets = new Map();
    const bindings = { mode: "tui", uiContext: {
      setStatus: (key, value) => statuses.set(key, value),
      setWidget: (key, value) => widgets.set(key, value),
      notify() {},
    } };
    const calls = [];
    t.mock.method(globalThis, "WebSocket", function () { throw Error("offline"); });
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (String(url) === "https://chatgpt.com/backend-api/wham/usage") {
        return Response.json({ rate_limit: { primary_window: {
          used_percent: 100, limit_window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600,
        } } });
      }
      if (init.method !== "POST") return new Response(null, { status: 404 });
      calls.push({ payload: requestBody(init), awake: statuses.get("pi-insomnia") });
      return Response.json({ error: { type: "rate_limit_exceeded", message: "Rate limit reached" } }, { status: 429 });
    });
    const h = await setup(t, "codex", factories, { bindings });
    const env = process.env;
    try {
      process.env = { CI: "1", PI_CODING_AGENT_DIR: h.ctx.cwd, PI_TELEMETRY: "0" };
      await h.session.prompt("/subs-usage refresh");
    } finally { process.env = env; }
    assert.match(statuses.get("pi-subs-usage") ?? "", /100%/);
    assert.equal(statuses.get("pi-fast"), "Fast: on");
    assert.equal(statuses.get("pi-dcg"), "DCG: active");
    await h.session.prompt("/goal --persistent quota fixture");
    assert.equal(statuses.get("pi-goal"), "Goal: active");
    assert.ok(widgets.get("pi-goal"));
    assert.equal(stateOf(h).status, "active");
    await h.session.prompt("Proceed.");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].payload.reasoning.effort, "disabled");
    assert.equal(calls[0].awake, "Awake");
    assert.equal(stateOf(h).status, "usage_limited");
    assert.equal(statuses.get("pi-insomnia"), undefined);
    assert.equal(statuses.get("pi-goal"), "Goal: usage limited");
  });

  for (const decision of ["deny", "ask", "allow"]) {
    test(`managed bash under OpenAI persistence: ${decision}, ${order} first`, { timeout: 10000 }, async t => {
      const command = "printf approved-result";
      const requests = offline(t, n => n === 1 ? sample(true, "bash", { command, mode: "foreground" }) : textResponse());
      const h = await setup(t, "key", factories, { decision });
      await h.session.prompt("/goal --persistent --budget 22 policy fixture");
      await h.session.prompt("Check authorization.");
      assert.deepEqual(h.checks, [command]);
      assert.equal(requests.length, 2);
      const replay = requests[1].input;
      assert.deepEqual(replay.find(i => i.type === "reasoning_deadline"), deadline);
      const output = JSON.stringify(replay.find(i => i.type === "function_call_output").output);
      assert.match(output, decision === "deny" ? /Blocked by dcg/ : decision === "ask" ? /No interactive UI/ : /approved-result/);
      assert.equal(stateOf(h).status, "budget_limited");
    });
  }

  for (const scenario of ["waiting", "budget", "boundary", "expired", "ordinary", "consumed"]) {
    test(`background completion ${scenario}, ${order} first`, { timeout: 10000 }, async t => {
      const command = "while ! test -f release; do sleep 0.02; done; printf finished-job";
      const exited = Promise.withResolvers();
      const complete = CompletionCoordinator.prototype.complete;
      t.mock.method(CompletionCoordinator.prototype, "complete", function (result) {
        complete.call(this, result);
        exited.resolve();
      });
      const requests = offline(t, async n => {
        if (n === 1) return sample(false, "bash", { command, mode: "background", timeout: 5 });
        if (n === 2 && scenario === "boundary") {
          await writeFile(join(h.ctx.cwd, "release"), "");
          await exited.promise;
        }
        if (n === 2 && scenario === "consumed") {
          const launch = h.session.messages.find(m => m.role === "toolResult");
          await writeFile(join(h.ctx.cwd, "release"), "");
          return sample(false, "process_wait", { session_ids: [launch.details.session_id] });
        }
        return textResponse();
      });
      const h = await setup(t, "codex", scenario === "ordinary" ? factories.filter(f => f !== goal) : factories);
      const completed = Promise.withResolvers();
      let released = false;
      const take = CompletionCoordinator.prototype.take;
      t.mock.method(CompletionCoordinator.prototype, "take", function () {
        const batch = take.call(this);
        if (released && (batch.length || !this.armed)) completed.resolve();
        return batch;
      });
      if (scenario !== "ordinary") {
        const budget = ["budget", "boundary"].includes(scenario) ? 22 : scenario === "consumed" ? 44 : 33;
        await h.session.prompt(`/goal --persistent --budget ${budget} background fixture`);
      }
      await h.session.prompt("Run validation in the background.");
      assert.equal(h.inhibitor.isInhibiting, false);
      if (scenario === "consumed") {
        assert.equal(requests.length, 4, "a direct wait restores normal goal continuation");
        assert.match(JSON.stringify(requests[2].input), /finished-job/);
        assert.ok(!h.session.messages.some(m => m.customType === "pi-processes-completed"));
        assert.equal(stateOf(h).status, "budget_limited");
        return;
      }
      assert.equal(requests.length, 2, "no speculative goal request while the job owns the next wake");
      assert.deepEqual(h.checks, [command]);
      const [launch] = h.session.messages.filter(m => m.role === "toolResult");
      assert.equal(launch.details.completion_delivery, "automatic");
      if (scenario === "boundary") {
        assert.ok(!h.session.messages.some(m => m.customType === "pi-processes-completed"));
        assert.equal(stateOf(h).status, "budget_limited");
        return;
      }
      if (scenario === "expired") {
        t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stateOf(h).deadline) + 1 });
      }
      if (scenario === "waiting") assert.equal(stateOf(h).status, "active");
      if (scenario === "ordinary") assert.ok(requests[0].service_tier && requests[0].context_management);
      // Observe the next actual delivery decision, not a timed absence of traffic.
      const settled = Promise.withResolvers();
      h.session.subscribe(e => { if (e.type === "agent_settled") settled.resolve(); });
      released = true;
      await writeFile(join(h.ctx.cwd, "release"), "");
      const suppressed = scenario === "budget" || scenario === "expired";
      if (suppressed) await completed.promise;
      else await settled.promise;
      await checkpoint();
      await h.session.waitForIdle();
      assert.equal(requests.length, suppressed ? 2 : 3);
      const notices = h.session.messages.filter(m => m.customType === "pi-processes-completed");
      assert.equal(notices.length, suppressed ? 0 : 1);
      if (notices.length) assert.match(JSON.stringify(requests[2].input), /finished-job/);
      if (scenario === "waiting") assert.equal(requests[2].reasoning.effort, "disabled");
      if (!["ordinary", "expired"].includes(scenario)) assert.equal(stateOf(h).status, "budget_limited");
    });
  }
}

for (const provider of [...routes, "mistral"]) {
  for (const factories of combinations()) {
    const companionsOnly = factories.filter(f => f !== goal);
    if (process.env.PI_GOAL_ALL_SUBSETS || [0, companions.length].includes(companionsOnly.length)) {
      test(`without goal ${provider} ${companionsOnly.map(f => f.name).join("/")}`, { timeout: 10000 }, async t => {
        const requests = offline(t, provider === "mistral" ? mistralResponse : () => textResponse());
        const h = await setup(t, provider, companionsOnly);
        if (provider === "mistral") await h.session.setModel(mistralModel(h));
        await h.session.prompt("Ordinary request.");
        assert.equal(requests.length, 1);
        const [p] = requests;
        assert.equal(p.reasoning?.experimental, undefined);
        assert.notEqual(p.reasoning?.effort, "disabled");
        assert.equal(!!p.service_tier, provider !== "mistral" && companionsOnly.includes(fast));
        assert.equal(!!p.context_management, provider !== "mistral" && companionsOnly.includes(compaction));
        assert.equal(h.api.getActiveTools().includes("process_wait"), companionsOnly.includes(processes));
        assert.equal(h.api.getActiveTools().includes("goal_sleep"), false);
        assert.doesNotMatch(JSON.stringify(p), /wall_deadline|<persistent_mode>/);
      });
    }
    test(`persistent ${provider} ${factories.map(f => f.name).join("/")}`, { timeout: 10000 }, async t => {
      if (provider === "mistral") {
        const requests = offline(t, mistralResponse);
        const h = await setup(t, provider, factories);
        await h.session.setModel(mistralModel(h));
        await h.session.prompt("/goal --persistent --budget 22 fixture");
        await h.session.prompt("Proceed.");
        assert.equal(requests.length, 2, "client settlement must continue once");
        for (const p of requests) {
          assert.match(JSON.stringify(p.messages), /wall_deadline/);
          assert.doesNotMatch(JSON.stringify(p.messages), /<persistent_mode>/);
          assert.equal(p.context_management ?? p.service_tier ?? p.reasoning?.experimental, undefined);
        }
        assert.equal(stateOf(h).status, "budget_limited");
        return;
      }
      const requests = offline(t, n => n === 1 ? sample(provider === "key") : textResponse());
      const h = await setup(t, provider, factories);
      await h.session.prompt("/goal --persistent --budget 22 fixture");
      const active = h.api.getActiveTools();
      assert.ok(active.includes("goal_sleep"));
      assert.equal(active.includes("process_wait"), factories.includes(processes));
      assert.equal(active.includes("apply_patch"), factories.includes(patch));
      await h.session.prompt("Proceed.");
      assert.deepEqual(h.errors, []);
      assert.equal(requests.length, 2);
      assert.equal(stateOf(h).status, "budget_limited");
      assert.equal(h.api.getActiveTools().includes("goal_sleep"), false);
      assert.equal(h.inhibitor.isInhibiting, false);
      const tools = [...requests[0].tools, ...requests[0].input.filter(i => i.type === "additional_tools").flatMap(i => i.tools)]
        .flatMap(tool => tool.tools ?? tool).map(tool => tool.name);
      assert.equal(tools.includes("apply_patch"), factories.includes(patch));
      assert.equal(tools.includes("edit"), !factories.includes(patch));
      for (const p of requests) {
        assert.match(JSON.stringify(p.input), /wall_deadline/);
        assert.equal(JSON.stringify(p.input).includes("Prefer process_wait over goal_sleep"), factories.includes(processes));
        if (provider === "client") {
          assert.equal(!!p.service_tier, factories.includes(fast));
          assert.equal(!!p.context_management, factories.includes(compaction));
          assert.equal(p.reasoning?.experimental, undefined);
          assert.notEqual(p.reasoning?.effort, "disabled");
          continue;
        }
        assert.equal(p.service_tier, undefined);
        assert.equal(p.context_management, undefined);
        assert.equal(p.input.some(i => i.type === "configuration_update"), false);
        if (provider === "key") {
          assert.deepEqual(p.reasoning, { experimental: { persistent: { deadline: "24h" } } });
          assert.equal(p.tools.filter(t => t.type === "clock").length, 1);
        } else {
          assert.deepEqual(p.reasoning, { effort: "disabled" });
          assert.match(p.input.at(-1).content, /<persistent_mode>/);
        }
      }
      if (provider === "key") {
        const replay = requests[1].input.filter(i => i.type === "reasoning_deadline" || i.call_id === "call_fixture");
        assert.deepEqual(replay.map(i => i.type), ["reasoning_deadline", "function_call", "function_call_output"]);
        assert.deepEqual(replay[0], deadline);
      }
      await h.session.prompt("Ordinary request.");
      const ordinary = requests.at(-1);
      assert.equal(requests.length, 3);
      assert.equal(ordinary.reasoning?.experimental, undefined);
      assert.notEqual(ordinary.reasoning?.effort, "disabled");
      assert.equal(!!ordinary.service_tier, factories.includes(fast));
      assert.equal(!!ordinary.context_management, factories.includes(compaction));
    });
  }
}
