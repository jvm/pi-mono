import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { requestBody } from "../../../tests/codex-harness.mjs";
import compaction from "../../pi-codex-compaction/extensions/index.ts";
import tools from "../../pi-codex-tools/extensions/index.ts";
import fast from "../../pi-fast/extensions/index.ts";
import goal from "../../pi-goal/extensions/index.ts";
import { reconstructGoalState } from "../../pi-goal/src/state.ts";
import processes from "../../pi-processes/extensions/index.ts";
import { automatic, call, closeReasoning, created, fixture, openReasoning, sse, steerOn, terminal, text } from "./fixture.mjs";

const stack = [compaction, fast, processes, goal, tools];
const options = { timeout: 10000 };
const checkpoint = { type: "compaction", id: "cmp_test", encrypted_content: "checkpoint-fixture" };
const state = h => reconstructGoalState(h.manager.getBranch());
const sequence = h => h.sent.map(b => b.type);
const script = (body, ws) => body.type === "response.create" ? openReasoning(ws) : automatic(ws);

for (const order of ["first", "last"]) {
  for (const route of ["key", "signin", "codex"]) {
    test(`${route}: steering + Fast + compaction + goal + processes + grammar tools (${order})`, options, async t => {
      const h = await fixture(t, { route, [order]: order === "first" ? stack : stack.toReversed(),
        tools: ["get_goal", "process_wait", "apply_patch"], send: script });
      await h.session.prompt("/fast on");
      steerOn(h);
      await h.session.prompt("initial");
      assert.deepEqual(sequence(h), ["response.create", "response.steer"]);
      assert.equal(h.sent[0].service_tier, route === "key" ? "fast" : "priority");
      assert.equal(h.sent[0].context_management, undefined);
      const declarations = h.sent[0].input.filter(i => i.type === "additional_tools").flatMap(i => i.tools)
        .flatMap(tool => tool.tools ?? tool);
      assert.equal(declarations.find(t => t.name === "apply_patch")?.format.type, "grammar");
      assert.ok(declarations.some(t => t.name === "process_wait"));
      assert.equal(h.history().at(-1).content[0].text, "new");
      assert.equal(state(h), null);
      assert.deepEqual(h.requests, []);
      assert.deepEqual(h.errors, []);
    });

    test(`${route}: persistent deadline and budget win over live steering and Fast (${order})`, options, async t => {
      let n = 0;
      const deadline = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 86400000).toISOString() };
      const h = await fixture(t, { route, [order]: order === "first" ? stack : stack.toReversed(), tools: ["get_goal"],
        send(body, ws) {
          const id = `resp_${++n}`;
          const output = n === 1 ? [...(route === "key" ? [deadline] : []), call("get_goal")] : [text("done")];
          ws.receive(created(id, body.previous_response_id), ...terminal(id, output, undefined, { output: [] }));
        } });
      await h.session.prompt("/fast on");
      await h.session.prompt("/goal --persistent --budget 200 test");
      await h.session.prompt("initial");
      assert.equal(state(h).status, "budget_limited");
      assert.equal(state(h).tokensUsed, 200);
      assert.equal(h.sent.length, 2);
      for (const body of h.sent) {
        assert.equal(body.context_management, undefined);
        assert.equal(body.service_tier, undefined);
        assert.equal(body.previous_response_id, undefined);
        if (route === "key") {
          assert.equal(body.reasoning.experimental.persistent.deadline, "24h");
          assert.equal(body.tools.filter(t => t.type === "clock").length, 1);
        } else {
          assert.equal(body.reasoning.effort, "disabled");
          assert.match(body.input.at(-1).content, /persistent_mode/);
        }
      }
      if (route === "key") assert.deepEqual(h.sent[1].input.filter(i => i.type === "reasoning_deadline"), [deadline]);
      assert.deepEqual(h.requests, []);
      assert.deepEqual(h.errors, []);
    });

    test(`${route}: automatic compaction permits deltas until a checkpoint changes history (${order})`, options, async t => {
      let n = 0;
      const h = await fixture(t, { route, [order]: [compaction], flags: { "openai-transport": "socket" },
        send(body, ws) {
          const id = `resp_${++n}`;
          ws.receive(created(id, body.previous_response_id), ...terminal(id,
            [...(n === 2 ? [checkpoint] : []), text("short", `msg_${n}`)], undefined, { output: [] }));
        } });
      for (const prompt of ["first", "next", "after"]) await h.session.prompt(prompt);
      assert.ok(h.sent.every(b => b.context_management));
      assert.deepEqual(h.sent.map(b => b.previous_response_id), [undefined, "resp_1", undefined]);
      assert.deepEqual(h.sent[1].input.filter(i => i.role === "user").map(i => i.content[0].text), ["next"]);
      assert.deepEqual(h.sent[2].input.filter(i => i.type === "compaction"), [checkpoint]);
      assert.doesNotMatch(JSON.stringify(h.sent[2].input), /"first"|"next"/);
      assert.deepEqual(h.requests, []);
    });

    test(`${route}: threshold saves encrypted output, reload replays, off keeps replay (${order})`, options, async t => {
      let n = 0;
      const h = await fixture(t, { route, [order]: [compaction, fast], send(body, ws) {
        const id = `resp_${++n}`;
        ws.receive(created(id, body.previous_response_id), ...terminal(id, n === 1 ? [checkpoint, text("short")] :
          [text("new", `msg_${n}`)], undefined, { output: [] }));
      } });
      await h.session.prompt("/server-compaction on 1000");
      await h.session.prompt("synthetic padding ".repeat(600));
      assert.equal(h.sent[0].context_management[0].compact_threshold, 1000);
      const saved = h.manager.getBranch().filter(e => e.type === "compaction");
      assert.equal(saved.length, 1);
      assert.equal(saved[0].usage, undefined);
      assert.deepEqual(saved[0].details.replay[0], checkpoint);
      await h.session.reload();
      await h.session.prompt("/server-compaction off");
      await h.session.prompt("continue");
      const body = h.sent[1];
      assert.equal(body.previous_response_id, undefined);
      assert.equal(body.context_management, undefined);
      assert.deepEqual(body.input.filter(i => i.type === "compaction"), [checkpoint]);
      assert.equal(body.input.filter(i => i.role === "assistant").length, 1);
      assert.doesNotMatch(JSON.stringify(body.input), /synthetic padding|bounded readable fallback/);
      assert.equal(h.history().at(-1).content[0].text, "new");
      assert.equal(h.sockets[0].readyState, 3);
      assert.deepEqual(h.requests, []);
    });
  }

  for (const companion of [fast, compaction, processes, goal]) {
    test(`independent companion ${companion.name}, ${order}, before and after reload`, options, async t => {
      const h = await fixture(t, { [order]: [companion], send: script });
      for (let i = 0; i < 2; i++) {
        if (i) await h.session.reload();
        steerOn(h);
        await h.session.prompt("initial");
        assert.equal(h.history().at(-1).content[0]?.text, "new");
      }
      assert.deepEqual(sequence(h), ["response.create", "response.steer", "response.create", "response.steer"]);
      assert.equal(h.sockets.length, 2);
      assert.deepEqual(h.requests, []);
    });
  }

  for (const behavior of ["unknown", "unresponsive", "incompatible", "wrong count", "async", "redactor"]) {
    test(`${behavior} request hook blocks early input, not ordinary steering (${order})`, options, async t => {
      const hook = pi => {
        pi.registerCommand("other", { description: "fixture", async handler() {} });
        pi.on("before_provider_request", ({ payload }) => {
          if (behavior === "redactor") return JSON.parse(JSON.stringify(payload).replaceAll("sensitive", "redacted"));
        });
        if (behavior === "unknown" || behavior === "redactor") return;
        pi.events.on("pi-openai-transport:input-safety:v1", async ({ reply }) => {
          if (behavior === "unresponsive") return;
          if (behavior === "async") await tick();
          reply(behavior === "incompatible" ? "other-v0" : "other", { before_provider_request: behavior === "wrong count" ? 2 : 1 });
        });
      };
      let n = 0;
      const h = await fixture(t, { [order]: [hook, compaction], send(body, ws) {
        if (!n++) return openReasoning(ws);
        ws.receive(created("resp_b", body.previous_response_id), ...terminal("resp_b", [text("ok")]));
      } });
      steerOn(h, "thinking_start", async () => {
        await h.session.steer("sensitive");
        await tick();
        h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
      });
      await h.session.prompt("initial");
      assert.deepEqual(sequence(h), ["response.create", "response.create"]);
      assert.ok(h.sent.every(b => b.context_management));
      assert.equal(h.history().at(-1).content[0].text, "ok");
      if (behavior === "redactor") {
        assert.doesNotMatch(JSON.stringify(h.sent), /sensitive/);
        assert.match(JSON.stringify(h.sent[1]), /redacted/);
      }
    });
  }
}

for (const mode of ["off", "socket", "invalid", "sse", "absent"]) {
  test(`compaction keeps standalone behavior with transport ${mode}`, options, async t => {
    const h = await fixture(t, { first: [compaction], disabled: mode === "absent",
      flags: { "openai-transport": mode === "sse" ? "auto" : mode },
      settings: { transport: mode === "sse" ? "sse" : "auto" },
      http: () => sse(created("resp"), ...terminal("resp", [text("http")])),
      send(_body, ws) { ws.receive(created("resp"), ...terminal("resp", [text("socket")])); } });
    await h.session.prompt("initial");
    const body = mode === "socket" ? h.sent[0] : requestBody(h.requests[0].init);
    assert.ok(body.context_management);
    assert.equal(h.sent.length, mode === "socket" ? 1 : 0);
    assert.equal(h.requests.length, mode === "socket" ? 0 : 1);
  });
}

test("a goal budget cannot race the parent response or cause a third turn", options, async t => {
  let n = 0;
  const h = await fixture(t, { first: [goal], send(body, ws) {
    if (!n++) return openReasoning(ws);
    ws.receive(created("resp_b", body.previous_response_id), ...terminal("resp_b", [text("new")]));
  } });
  await h.session.prompt("/goal --budget 100 fixture");
  steerOn(h, "thinking_start", async () => {
    await h.session.steer("change");
    await tick();
    h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
  });
  await h.session.prompt("initial");
  assert.deepEqual(sequence(h), ["response.create", "response.create"]);
  assert.equal(state(h).status, "budget_limited");
  assert.equal(h.session.pendingMessageCount, 0);
  assert.equal(h.history().at(-1).content[0]?.text, "new");
});

test("the verified compaction/effort conflict gets one clean recovery, never a diagnostic replay", options, async t => {
  let calls = 0;
  const h = await fixture(t, { first: [compaction, pi => {
    pi.on("before_provider_request", ({ payload }) => payload.context_management
      ? { ...payload, input: [...payload.input, { type: "configuration_update", reasoning: { effort: "high" } }] }
      : payload);
  }], send(_body, ws) {
    if (!calls++) ws.receive({ type: "error", status: 400, error: { code: "invalid_request_error",
      message: "configuration_update is not supported with compaction. PRIVATE_DIAGNOSTIC" } });
    else ws.receive(created("resp_ok"), ...terminal("resp_ok", [text("recovered")]));
  } });
  await h.session.prompt("initial");
  assert.deepEqual(sequence(h), ["response.create", "response.create"]);
  assert.ok(h.sent[0].context_management);
  assert.equal(h.sent[1].context_management, undefined);
  assert.equal(h.sent[1].previous_response_id, undefined);
  assert.equal(h.history().at(-1).content[0]?.text, "recovered");
  assert.doesNotMatch(JSON.stringify([h.history(), h.events, h.sent]), /PRIVATE_DIAGNOSTIC/);
});
