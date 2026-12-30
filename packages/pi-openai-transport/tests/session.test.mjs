import test from "node:test";
import assert from "node:assert/strict";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { accepted, created, fixture, reasoning, terminal, text } from "./fixture.mjs";

for (const route of ["key", "signin", "codex"]) {
  test(`${route}: steer during reasoning; successor is a real Pi turn`, { timeout: 8000 }, async t => {
    const h = await fixture(t, { route, send(body, ws) {
      if (body.type === "response.create") {
        ws.receive(created("resp_a"), { type: "response.output_item.added", output_index: 0, item: reasoning });
      } else {
        ws.receive(accepted("resp_a"), { type: "response.output_item.done", output_index: 0, item: reasoning },
          ...terminal("resp_a", [], "steered"), ...(route === "codex" ? [{ type: "codex.rate_limits" }] : []),
          created("resp_b", "resp_a"), ...terminal("resp_b", [text("new")]));
      }
    } });
    const original = AgentSession.prototype.getActiveToolNames;
    const originalStream = h.runtime.getProvider(h.model.provider).streamSimple;
    let queued = false;
    h.session.subscribe(event => {
      if (!queued && event.type === "message_update" && event.assistantMessageEvent.type === "thinking_start") {
        queued = true;
        void h.session.steer("change");
      }
    });
    await h.session.prompt("initial");
    assert.deepEqual(h.requests, []);
    assert.deepEqual(h.sent.map(b => b.type), ["response.create", "response.steer"]);
    assert.equal(h.sent[0].store, false);
    assert.ok(h.sent[0].include.includes("reasoning.encrypted_content"));
    assert.deepEqual(h.sent[1], { type: "response.steer", previous_response_id: "resp_a",
      input: [{ role: "user", content: [{ type: "input_text", text: "change" }] }] });
    assert.equal(h.sockets[0].url, route === "codex" ? "wss://chatgpt.com/backend-api/codex/responses" :
      "wss://api.openai.com/v1/responses");
    assert.equal(h.sockets[0].options.followRedirects, false);
    assert.equal(h.sockets[0].options.rejectUnauthorized, true);
    assert.equal(h.sockets[0].options.headers["chatgpt-account-id"], route === "codex" ? "acct_fixture" : undefined);
    assert.equal(h.sockets[0].options.headers["openai-beta"], route === "codex" ? "responses_websockets=2026-02-06" : undefined);
    const history = h.history();
    assert.deepEqual(history.map(m => m.role), ["user", "assistant", "user", "assistant"]);
    assert.equal(history[1].stopReason, "stop");
    assert.equal(history[1].rawStopReason, "incomplete.steered");
    assert.deepEqual(JSON.parse(history[1].content[0].thinkingSignature), reasoning);
    assert.equal(history[2].content[0].text, "change");
    assert.equal(history[3].content[0]?.text, "new", history[3].errorMessage);
    assert.deepEqual(h.turns.map(turn => turn.message.responseId), ["resp_a", "resp_b"]);
    assert.deepEqual(h.turns.map(turn => turn.message.usage.totalTokens), [100, 100]);
    assert.equal(h.session.pendingMessageCount, 0);
    assert.equal(h.session.agent.hasQueuedMessages(), false);
    assert.equal(Object.hasOwn(h.session.agent, "steer"), false);
    assert.equal(AgentSession.prototype.getActiveToolNames, original);
    assert.equal(h.runtime.getProvider(h.model.provider).streamSimple, originalStream);
    assert.equal(h.transport.status, "automatic successor");
    assert.match(h.transport.report(), /Reused: 1.\nIncremental requests: 0. JSON bytes avoided: 0/);
    assert.equal(h.events.filter(e => e.type === "response.incomplete").length, 1);
  });
}
