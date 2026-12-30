import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { accepted, automatic, call, closeReasoning, created, failed, fixture, openReasoning,
  pending, reasoning, steerOn, terminal, text } from "./fixture.mjs";
import { createFreeformInputSchema, createOpenAILarkSampling } from "../../pi-codex-tools/src/grammar.ts";

const types = h => h.sent.map(b => b.type);
const users = h => h.history().filter(m => m.role === "user")
  .map(m => typeof m.content === "string" ? m.content : m.content[0].text);
const names = h => h.history().map(m => m.role);
const input = value => ({ role: "user", content: [{ type: "input_text", text: value }] });
const options = { timeout: 5000 };

for (const route of ["key", "signin", "codex"]) {
  for (const phase of ["early", "after acceptance", "after completion"]) {
    test(`${route}: explicit failure ${phase} releases only the original Pi queue`, options, async t => {
      let n = 0;
      const h = await fixture(t, { route, send(body, ws) {
        if (body.type === "response.create") {
          if (!n++) return openReasoning(ws);
          ws.receive(created("resp_b", body.previous_response_id), ...terminal("resp_b", [text("next")]));
          return;
        }
        const rejection = failed("resp_a", body.input, phase === "after acceptance" ? "steer_1" : undefined);
        const end = [closeReasoning, ...terminal("resp_a")];
        if (phase === "after acceptance") ws.receive(accepted("resp_a"), rejection, ...end);
        else if (phase === "after completion") ws.receive(...end, rejection);
        else ws.receive(rejection, ...end);
      } });
      steerOn(h);
      await h.session.prompt("initial");
      assert.deepEqual(types(h), ["response.create", "response.steer", "response.create"]);
      assert.deepEqual(h.sent.at(-1).input.filter(i => i.role === "user"), [input("change")]);
      assert.deepEqual(users(h), ["initial", "change"]);
      assert.equal(h.history().at(-1).content[0].text, "next");
      assert.equal(h.events.some(e => e.type === "response.steer.failed"), false);
      assert.deepEqual(h.requests, []);
    });
  }

  for (const variant of ["function", "denied", "grammar"]) {
    test(`${route}: pending ${variant} sends Pi's result once without repeating the accepted input`, options, async t => {
      let checks = 0, calls = 0;
      const raw = variant === "grammar";
      const item = !raw ? call() : { type: "custom_tool_call", id: "ctc_lookup", name: "lookup",
        call_id: "call_lookup", input: "PING", status: "completed" };
      const required = [{ type: raw ? "custom_tool_call_output" : "function_call_output", call_id: item.call_id,
        ...(!raw && { name: "lookup" }) }];
      const tool = pi => {
        pi.registerTool({ name: "lookup", label: "Lookup", description: "Test",
          ...(raw ? { parameters: createFreeformInputSchema("input", "Test"),
            constrainedSampling: createOpenAILarkSampling('start: "PING"') } :
            { parameters: { type: "object", properties: {}, additionalProperties: false } }),
          async execute(_id, args) {
            calls++;
            if (raw) assert.equal(args.input, "PING");
            return { content: [{ type: "text", text: "saved result" }], details: {} };
          } });
        pi.on("tool_call", () => { checks++; if (variant === "denied") return { block: true, reason: "not approved" }; });
      };
      const h = await fixture(t, { route, first: [tool], tools: ["lookup"], send(body, ws) {
        if (body.type === "response.steer") {
          ws.receive(accepted("resp_a"), { type: "response.output_item.done", output_index: 0, item },
            ...terminal("resp_a", []), pending("resp_a", required));
        } else if (body.previous_response_id) {
          ws.receive(created("resp_b", body.previous_response_id), ...terminal("resp_b", [text("done")]));
        } else ws.receive(created("resp_a"), { type: "response.output_item.added", output_index: 0, item });
      } });
      steerOn(h, "toolcall_start");
      await h.session.prompt("initial");
      assert.equal(checks, 1);
      assert.equal(calls, variant === "denied" ? 0 : 1);
      assert.deepEqual(names(h), ["user", "assistant", "toolResult", "user", "assistant"]);
      assert.deepEqual(types(h), ["response.create", "response.steer", "response.create"], h.history().at(-1)?.errorMessage);
      assert.equal(h.sent[2].previous_response_id, "resp_a");
      assert.match(h.transport.report(), /Incremental requests: 1. JSON bytes avoided: [1-9]/);
      assert.equal(h.sent[2].input.length, 1);
      const [result] = h.sent[2].input;
      assert.equal(result.type, required[0].type);
      assert.equal(result.call_id, "call_lookup");
      assert.match(JSON.stringify(result.output), variant === "denied" ? /not approved/ : /saved result/);
      assert.equal(h.sockets.length, 1);
      assert.equal(h.history().at(-1).content[0]?.text, "done");
      assert.deepEqual(h.requests, []);
    });
  }
}

for (const when of ["no ack", "accepted", "unlinked", "missing terminal", "lost successor", "foreign ack"]) {
  test(`ambiguous ${when}: no retry, follow-up, or late execution`, options, async t => {
    let runs = 0;
    const h = await fixture(t, { settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
      send(body, ws) {
        if (body.type === "response.create") {
          if (!runs++) return openReasoning(ws);
          return ws.receive(created("resp_x"), ...terminal("resp_x", [text("late")]));
        }
        if (when === "foreign ack") ws.receive(accepted("other"));
        if (when !== "no ack") ws.receive(accepted("resp_a"));
        if (when === "accepted") ws.receive(closeReasoning, ...terminal("resp_a", [], "steered"));
        if (when === "unlinked" || when === "lost successor") ws.receive(closeReasoning,
          ...terminal("resp_a", [], "steered"), created("resp_b", when === "unlinked" ? "foreign" : "resp_a"));
        ws.terminate();
      } });
    steerOn(h);
    await h.session.prompt("initial");
    await tick();
    assert.deepEqual(types(h), ["response.create", "response.steer"]);
    assert.deepEqual(h.requests, []);
    assert.ok(["aborted", "error"].includes(h.history().at(-1).stopReason));
    assert.match(h.history().at(-1).errorMessage ?? "", /uncertain|abort/i);
    assert.equal(h.transport.pending, false);
    assert.equal(Object.hasOwn(h.session.agent, "steer"), false);
    assert.deepEqual(h.session.getSteeringMessages(), when === "lost successor" ? [] : ["change"]);
  });
}

test("successor only after real delivery; clearing the Pi queue cannot execute a stale call", options, async t => {
  let calls = 0;
  const h = await fixture(t, { tools: ["lookup"], first: [pi => pi.registerTool({
    name: "lookup", label: "Lookup", description: "Test", parameters: { type: "object", properties: {} },
    async execute() { calls++; throw Error("stale"); },
  })], send(body, ws) {
    if (body.type === "response.create") return openReasoning(ws);
    h.session.clearQueue();
    ws.receive(accepted("resp_a"), closeReasoning, ...terminal("resp_a", [], "steered"),
      created("resp_b", "resp_a"), ...terminal("resp_b", [call()]));
  } });
  steerOn(h);
  await h.session.prompt("initial");
  assert.equal(calls, 0);
  assert.equal(h.transport.pending, false);
  assert.deepEqual(users(h), ["initial"]);
  assert.equal(h.sockets[0].readyState, 3);
});

for (const kind of ["followUp", "clear", "abort", "non-user", "image"]) {
  test(`queue remains authoritative: ${kind}`, options, async t => {
    let n = 0;
    const h = await fixture(t, { send(body, ws) {
      if (!n++) return openReasoning(ws);
      ws.receive(created("resp_b", body.previous_response_id), ...terminal("resp_b", [text("new")]));
    } });
    steerOn(h, "thinking_start", async () => {
      if (kind === "abort") return h.session.abort();
      if (kind === "followUp") await h.session.followUp("later");
      if (kind === "clear") {
        h.session.agent.steer({ role: "user", content: "withdraw", timestamp: 0 });
        h.session.clearQueue();
      }
      if (kind === "non-user") h.api.sendMessage({ customType: "fixture", content: "custom", display: false },
        { deliverAs: "steer", triggerTurn: true });
      if (kind === "image") await h.session.steer("image", [{ type: "image", mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }]);
      await tick();
      h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
    });
    await h.session.prompt("initial");
    assert.ok(h.sent.every(b => b.type === "response.create"));
    assert.equal(n, kind === "abort" || kind === "clear" ? 1 : 2);
    if (kind === "abort") assert.equal(h.history().at(-1).stopReason, "aborted");
    if (kind === "image") assert.match(JSON.stringify(h.sent[1].input), /input_image/);
    assert.equal(h.session.pendingMessageCount, 0);
    assert.deepEqual(h.requests, []);
  });
}

test("multiple queued messages honor one-at-a-time mode across linked successors", options, async t => {
  const h = await fixture(t, { send(body, ws) {
    if (body.type === "response.create") return openReasoning(ws);
    if (body.previous_response_id === "resp_a") return automatic(ws);
    ws.receive(accepted("resp_b", "steer_2"), created("resp_c", "resp_b"), ...terminal("resp_c", [text("third")]));
  } });
  steerOn(h, "thinking_start", () => {
    h.session.agent.steer({ role: "user", content: "first", timestamp: 1 });
    h.session.agent.steer({ role: "user", content: "second", timestamp: 2 });
  });
  await h.session.prompt("initial");
  assert.deepEqual(types(h), ["response.create", "response.steer", "response.steer"]);
  assert.deepEqual(h.sent.slice(1).map(b => b.previous_response_id), ["resp_a", "resp_b"]);
  assert.deepEqual(users(h), ["initial", "first", "second"]);
  assert.equal(h.history().at(-1).content[0].text, "third");
});

test("all mode uses one ordered batch; the original queue and the encrypted transcript survive reload", options, async t => {
  let n = 0;
  const h = await fixture(t, { settings: { steeringMode: "all" }, send(body, ws) {
    if (body.type === "response.steer") return automatic(ws);
    if (!n++) return openReasoning(ws);
    ws.receive(created("resp_c"), ...terminal("resp_c", [text("after reload")]));
  } });
  steerOn(h, "thinking_start", () => {
    for (const value of ["first", "second"]) h.session.agent.steer({ role: "user", content: [ { type: "text", text: value } ], timestamp: 0 });
  });
  await h.session.prompt("initial");
  assert.deepEqual(h.sent[1].input, [input("first"), input("second")]);
  assert.deepEqual(users(h), ["initial", "first", "second"]);
  await h.session.reload();
  assert.equal(h.sockets[0].readyState, 3);
  await h.session.prompt("again");
  assert.equal(h.sent[2].previous_response_id, undefined);
  assert.deepEqual(h.sent[2].input.filter(i => i.type === "reasoning"), [reasoning]);
  assert.deepEqual(h.sent[2].input.filter(i => i.role === "user").map(i => i.content[0].text), users(h));
  assert.equal(h.sockets.length, 2);
  assert.equal(h.history().at(-1).content[0].text, "after reload");
});
