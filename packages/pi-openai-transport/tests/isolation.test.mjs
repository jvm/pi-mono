import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import tls from "node:tls";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { requestBody } from "../../../tests/codex-harness.mjs";
import fast from "../../pi-fast/extensions/index.ts";
import goal from "../../pi-goal/extensions/index.ts";
import { reconstructGoalState } from "../../pi-goal/src/state.ts";
import { activeSession, observeProvider, observeSteering } from "../src/host.ts";
import { Preconnect } from "../src/socket.ts";
import { automatic, call, closeReasoning, created, fixture, FixtureSocket, openReasoning, reasoning,
  sse, steerOn, terminal, text } from "./fixture.mjs";

const options = { timeout: 8000 };
const reply = (ws, id, parent, value = id) => ws.receive(created(id, parent), ...terminal(id, [text(value, `msg_${id}`)]));
const http = () => sse(created("resp_http"), ...terminal("resp_http", [text("http")]));
const contents = h => h.history().filter(m => m.role === "assistant").map(m => m.content.at(-1)?.text);
const users = b => b.input.filter(i => i.role === "user").map(i => i.content[0].text);

function tlsPeer(t) {
  // Keep the mock direct even when CI itself runs behind a proxy.
  const keys = ["https_proxy", "all_proxy", "http_proxy", "HTTPS_PROXY", "ALL_PROXY", "HTTP_PROXY"];
  const original = keys.map(key => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const sockets = [];
  t.mock.method(tls, "connect", opts => {
    const socket = Object.assign(new EventEmitter(), { opts, writable: true, authorized: true,
      destroyed: false, ref() {}, unref() {}, destroy() { this.destroyed = true; this.emit("close"); } });
    sockets.push(socket);
    return socket;
  });
  return sockets;
}

// Only lift the offline guard once Pi has loaded its synthetic credentials
// and both the TLS and WebSocket boundaries are intercepted.
function enableAuto(t) {
  const before = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  t.after(() => {
    if (before === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = before;
  });
}

function lookup(execute) {
  return pi => pi.registerTool({ name: "lookup", label: "Lookup", description: "Test",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      await execute();
      return { content: [{ type: "text", text: "result" }], details: {} };
    },
  });
}

const prepared = () => [created("warm"), ...terminal("warm", [], undefined, {
  usage: { input_tokens: 32, input_tokens_details: { cached_tokens: 12 }, output_tokens: 0, total_tokens: 32 },
})];

for (const route of ["key", "signin", "codex"]) {
  test(`${route}: recover a lost context while Pi runs a tool, without replaying user input`, options, async t => {
    tlsPeer(t);
    const h = await fixture(t, { route, tools: ["lookup"], first: [lookup(async () => {
      h.sockets[0].terminate();
      await tick();
    })], send(body, ws) {
      if (body.generate === false) {
        const [start, done] = prepared();
        ws.receive({ type: "codex.response.metadata" }, { type: "codex.rate_limits" }, start,
          { type: "response.in_progress", response: start.response }, { type: "response.metadata" },
          { type: "responsesapi.websocket_timing" }, done);
      }
      else if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
      else reply(ws, "final", body.previous_response_id);
    } });
    enableAuto(t);
    await h.session.prompt("original");
    assert.equal(h.sent.length, 3);
    const [original, warm, next] = h.sent;
    assert.equal(warm.generate, false);
    assert.deepEqual(users(warm), []);
    assert.deepEqual(warm.input, original.input.slice(0, warm.input.length));
    assert.equal(next.previous_response_id, "warm");
    assert.deepEqual(users(next), ["original"]);
    assert.equal(next.input.filter(i => i.type === "function_call_output").length, 1);
    assert.equal(h.sockets.length, 2);
    assert.equal(h.turns.length, 2);
    const records = h.manager.getBranch().filter(e => e.type === "usage");
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "openai-transport-prewarm");
    assert.equal(records[0].usage.input, 20);
    assert.equal(records[0].usage.cacheRead, 12);
    assert.equal(records[0].usage.output, 0);
    assert.match(h.transport.report(), /Server preparations: 1/);
  });
}

function parallel(h, override = {}) {
  return h.runtime.streamSimple(h.model, {
    messages: [{ role: "user", content: "independent", timestamp: Date.now() }],
  }, { sessionId: h.manager.getSessionId(), signal: h.session.agent.signal, reasoning: "medium",
    timeoutMs: 300_000, ...override }).result();
}

test("a prepared prefix cannot follow a credential change", options, async t => {
  tlsPeer(t);
  const h = await fixture(t, { tools: ["lookup"], first: [lookup(async () => {
    h.sockets[0].terminate();
    await tick();
    await h.runtime.setRuntimeApiKey("openai", "sk-new-fixture");
  })], send(body, ws) {
    if (body.generate === false) ws.receive(...prepared());
    else if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
    else reply(ws, "final", body.previous_response_id);
  } });
  enableAuto(t);
  await h.session.prompt("original");
  assert.equal(h.sent.length, 3);
  assert.equal(h.sockets.length, 3);
  assert.equal(h.sockets[1].readyState, 3);
  assert.equal(h.sent[2].previous_response_id, undefined);
  assert.deepEqual(users(h.sent[2]), ["original"]);
  assert.match(h.transport.report(), /Server preparations: 1/);
});

test("server preparation: the next real turn does not wait for outstanding authorization", options, async t => {
  tlsPeer(t);
  const waiting = Promise.withResolvers();
  const h = await fixture(t, { tools: ["lookup"], first: [lookup(async () => {
    const resolve = h.runtime.getAuth.bind(h.runtime);
    t.mock.method(h.runtime, "getAuth", async (...args) => {
      await waiting.promise;
      return resolve(...args);
    }, { times: 1 });
    h.sockets[0].terminate();
    await tick();
  })], send(body, ws) {
    if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
    else reply(ws, "final", body.previous_response_id);
  } });
  enableAuto(t);
  try { await h.session.prompt("original"); }
  finally { waiting.resolve(); }
  await tick();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].previous_response_id, undefined);
  assert.equal(contents(h).at(-1), "final");
});

test("server preparation: a completed tool call and lost socket before tool start are recoverable", options, async t => {
  tlsPeer(t);
  const h = await fixture(t, { tools: ["lookup"], first: [lookup(tick)], send(body, ws) {
    if (body.generate === false) ws.receive(...prepared());
    else if (h.sent.length === 1) {
      ws.receive(created("first"), ...terminal("first", [call()]));
      ws.terminate();
    } else reply(ws, "final", body.previous_response_id);
  } });
  enableAuto(t);
  await h.session.prompt("original");
  assert.equal(h.sockets.length, 2);
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent[2].previous_response_id, "warm");
});

test("API-key multiplex: interleaved SDK and main responses keep separate usage, output and continuation", options, async t => {
  let side;
  const h = await fixture(t, { http, send(body, ws) {
    if (body.stream_id) {
      const tagged = e => ({ ...e, stream_id: body.stream_id });
      ws.receive(tagged(created("other")), ...terminal("first", [text("main")]),
        ...terminal("other", [text("separate")]).map(tagged));
    } else if (h.sent.length === 1) {
      ws.receive(created("first"));
      side = parallel(h);
      void side.then(() => { if (!h.sent[1]) ws.receive(...terminal("first", [text("main")])); });
    } else reply(ws, "final", body.previous_response_id);
  } });
  await h.session.prompt("original");
  const result = await side;
  assert.equal(result.content.at(-1)?.text, "separate");
  assert.equal(result.usage.totalTokens, 100);
  assert.equal(h.requests.length, 0);
  await h.session.prompt("again");
  assert.equal(h.sockets.length, 1);
  assert.deepEqual(users(h.sent[1]), ["independent"]);
  assert.equal(h.sent[1].previous_response_id, undefined);
  assert.equal(h.sent[2].previous_response_id, "first");
  assert.deepEqual(contents(h), ["main", "final"]);
  assert.match(h.transport.report(), /Parallel requests: 1/);
});

for (const reason of ["signin", "off", "flag off", "different session", "different signal", "header change",
  "cache disabled", "isolated", "explicit SSE", "different timeout"]) {
  test(`multiplex bypass: ${reason} keeps the SDK request separate`, options, async t => {
    let result;
    const h = await fixture(t, { http, route: reason === "signin" ? "signin" : "key", tools: ["lookup"],
      settings: { openaiTransport: { multiplex: reason === "off" ? "off" : "auto" } },
      flags: reason === "flag off" ? { "openai-transport-multiplex": "off" } : {},
      first: [lookup(async () => {
        result = await parallel(h, {
          "different session": { sessionId: "another" },
          "different signal": { signal: new AbortController().signal },
          "header change": { headers: { "x-fixture": "changed" } },
          "cache disabled": { cacheRetention: "none" },
          isolated: { disableContinuation: true },
          "explicit SSE": { transport: "sse" },
          "different timeout": { timeoutMs: 2000 },
        }[reason]);
      })],
      send(body, ws) {
        if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
        else reply(ws, "final", body.previous_response_id);
      } });
    await h.session.prompt("original");
    assert.equal(result?.content.at(-1)?.text, "http");
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1].previous_response_id, "first");
    assert.equal(h.requests.length, 1);
    assert.match(h.transport.report(), /Parallel requests: 0/);
  });
}

for (const issue of ["rejected", "wrong response", "foreign parent", "missing terminal", "callback failed"]) {
  test(`multiplex: ${issue} on a named stream does not retry or poison the conversation`, options, async t => {
    let result;
    const h = await fixture(t, { http, tools: ["lookup"], first: [lookup(async () => {
      result = await parallel(h, issue === "callback failed" ? { onResponse() { throw Error("fixture"); } } : {});
      if (issue === "callback failed") {
        await tick();
        const ws = h.sockets[0];
        for (let i = 0; i < 8193; i++) ws.receive({ type: "late", stream_id: h.sent[1].stream_id });
      }
    })], send(body, ws) {
      if (body.stream_id) {
        const tagged = e => ({ ...e, stream_id: body.stream_id });
        if (issue === "rejected") ws.receive(tagged({ type: "error", status: 429,
          error: { code: "rate_limit_exceeded", message: "private diagnostic" } }));
        else if (issue === "wrong response") ws.receive(tagged(created("other")), ...terminal("wrong").map(tagged));
        else if (issue === "foreign parent") ws.receive(tagged(created("other", "first")),
          ...terminal("other", [text("unrelated")]).map(tagged));
        else if (issue === "callback failed") ws.receive(tagged(created("other")));
        else { ws.receive(tagged(created("other"))); ws.terminate(); }
      } else if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
      else reply(ws, "final", body.previous_response_id);
    } });
    await h.session.prompt("original");
    assert.equal(result?.stopReason, "error");
    assert.doesNotMatch(result.errorMessage, /private diagnostic/);
    assert.equal(h.requests.length, 0);
    assert.equal(h.sent.length, 3);
    assert.equal(h.sent[2].previous_response_id, issue === "missing terminal" ? undefined : "first");
    assert.equal(contents(h).at(-1), "final");
  });
}

const failedPreparations = ["aborted preparation", "rejection", "foreign response", "foreign parent", "invalid usage", "unexpected output"];
for (const reason of ["healthy", "offline", "manual", "off", "flag off", "unknown hook", "different account",
  "no deltas", ...failedPreparations]) {
  test(`server preparation: ${reason} never blocks or replaces the actual turn`, options, async t => {
    tlsPeer(t);
    const expected = failedPreparations.includes(reason);
    const h = await fixture(t, { tools: ["lookup"], settings: {
      openaiTransport: { serverWarmup: reason === "off" ? "off" : "auto", warmup: reason === "manual" ? "manual" : "auto" },
      transport: reason === "no deltas" ? "websocket" : "auto",
    }, flags: reason === "flag off" ? { "openai-transport-server-warmup": "off" } : {},
    first: [lookup(async () => {
      if (reason === "different account") await h.runtime.setRuntimeApiKey("openai", "sk-new-fixture");
      if (reason !== "healthy") h.sockets[0].terminate();
      await tick();
    }), pi => { if (reason === "unknown hook") pi.on("before_provider_request", () => {}); }],
    send(body, ws) {
      if (body.generate === false) {
        const [start, done] = prepared();
        if (reason === "aborted preparation") return;
        if (reason === "rejection") return ws.receive({ type: "error", status: 400 });
        if (reason === "foreign response") done.response.id = "different";
        if (reason === "foreign parent") done.response.previous_response_id = "different";
        if (reason === "invalid usage") done.response.usage.input_tokens = -1;
        if (reason === "unexpected output") done.response.output = [call()];
        ws.receive(start, done);
      } else if (h.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call()]));
      else reply(ws, "final", body.previous_response_id);
    } });
    if (reason !== "offline") enableAuto(t);
    await h.session.prompt("original");
    assert.equal(h.sent.length, expected ? 3 : 2);
    if (expected) assert.equal(h.sockets[1].readyState, 3);
    assert.equal(h.sent.at(-1).previous_response_id, reason === "healthy" ? "first" : undefined);
    assert.equal(h.manager.getBranch().filter(e => e.type === "usage").length, 0);
    assert.equal(contents(h).at(-1), "final");
    assert.match(h.transport.report(), /Server preparations: 0/);
  });
}

for (const route of ["key", "signin", "codex"]) {
  test(`${route}: default warmup overlaps request preparation without a command or second dial`, options, async t => {
    const peers = tlsPeer(t);
    const seen = [];
    const h = await fixture(t, { route, first: [pi => pi.on("before_provider_request", () => {
      seen.push(peers.length);
      if (route === "signin") peers[0]?.emit("secureConnect");
    })], send(body, ws) { reply(ws, body.previous_response_id ? "second" : "first", body.previous_response_id); } });
    enableAuto(t);
    await h.session.prompt("/openai-transport");
    assert.equal(peers.length, 0);
    await h.session.prompt("one");
    await h.session.prompt("two");
    assert.deepEqual(seen, [1, 1]);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.sockets[0].options.createConnection(), peers[0]);
    const host = route === "codex" ? "chatgpt.com" : "api.openai.com";
    assert.deepEqual(peers[0].opts, { host, servername: host, port: 443, rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"] });
    assert.match(h.transport.report(), /Opened: 1 \(1 prewarmed\). Reused: 1/);
    assert.equal(h.sent[1].previous_response_id, "first");
    assert.deepEqual(contents(h), ["first", "second"]);
  });

  test(`${route}: explicit warmup connects without credentials, then reports real reuse and deltas`, options, async t => {
    const peers = tlsPeer(t);
    const notifications = [];
    let n = 0;
    const h = await fixture(t, { route, mode: "tui", bindings: {
      uiContext: { notify: message => notifications.push(message) },
    }, send(body, ws) { reply(ws, `resp_${++n}`, body.previous_response_id); } });
    await h.session.prompt("/openai-transport");
    assert.match(notifications.at(-1), /WebSocket: closed. Opened: 0/);
    assert.equal(peers.length, 0);
    await h.session.prompt("/openai-transport warm");
    assert.match(notifications.at(-1), /connecting/);
    const host = route === "codex" ? "chatgpt.com" : "api.openai.com";
    assert.deepEqual(peers[0].opts, { host, servername: host, port: 443, rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"] });
    peers[0].emit("secureConnect");
    await h.session.prompt("/openai-transport warm");
    assert.match(notifications.at(-1), /TLS ready/);
    assert.equal(h.sent.length + h.requests.length + h.history().length, 0);
    await h.session.prompt("sample 🦊");
    assert.equal(h.sockets[0].options.createConnection(), peers[0]);
    await h.session.prompt("next");
    await h.session.prompt("/openai-transport warm");
    assert.equal(peers.length, 1);
    assert.equal(h.sockets.length, 1);
    assert.match(notifications.at(-1), /ready. Opened: 1 \(1 prewarmed\). Reused: 1/);
    const { previous_response_id, ...rest } = h.sent[1];
    assert.equal(previous_response_id, "resp_1");
    const assistant = { type: "message", role: "assistant", content: text("resp_1").content,
      status: "completed", id: "msg_resp_1" };
    const full = { ...rest, input: [...h.sent[0].input, assistant, ...rest.input] };
    const savings = Buffer.byteLength(JSON.stringify(full)) - Buffer.byteLength(JSON.stringify(h.sent[1]));
    assert.ok(notifications.at(-1).includes(`Incremental requests: 1. JSON bytes avoided: ${savings}.`));
    assert.doesNotMatch(notifications.join(" "), /sample|resp_1|fixture|Bearer/);
    await h.session.reload();
    assert.match(h.transport.report(), /closed. Opened: 0 .* Reused: 0/);
  });

  for (const transport of ["websocket-cached", "websocket", "auto", "sse"]) {
    test(`${route}: ${transport} honors the host preference and uses the latest eligible prefix only`, options, async t => {
      let n = 0;
      const h = await fixture(t, { route, settings: { transport }, http, send(body, ws) {
        reply(ws, `resp_${++n}`, body.previous_response_id);
      } });
      for (const prompt of ["one", "two", "three"]) await h.session.prompt(prompt);
      if (transport === "sse") {
        assert.deepEqual(contents(h), ["http", "http", "http"]);
        assert.equal(h.sent.length, 0);
        assert.equal(h.requests.length, 3);
        return;
      }
      assert.deepEqual(contents(h), ["resp_1", "resp_2", "resp_3"]);
      assert.deepEqual(h.requests, []);
      assert.equal(h.sockets.length, 1);
      assert.deepEqual(h.sent.map(b => b.previous_response_id), transport === "websocket"
        ? [undefined, undefined, undefined] : [undefined, "resp_1", "resp_2"]);
      assert.deepEqual(users(h.sent[2]), transport === "websocket" ? ["one", "two", "three"] : ["three"]);
    });
  }

  test(`${route}: connect failure falls back before send with original headers and payload`, options, async t => {
    let dials = 0;
    const h = await fixture(t, { route, dial(url, opts) {
      dials++;
      const ws = new FixtureSocket(url, opts, undefined, false);
      queueMicrotask(() => ws.emit("error", Error("private proxy diagnostics")));
      return ws;
    }, first: [pi => {
      pi.on("before_provider_headers", ({ headers }) => { headers["x-test"] = "fixture"; });
      pi.on("before_provider_request", ({ payload }) => ({ ...payload, metadata: { origin: "test" } }));
    }], http });
    await h.session.prompt("one");
    assert.equal(dials, 1);
    assert.equal(h.transport.available, false);
    assert.equal(h.transport.status, "HTTP fallback");
    assert.match(h.transport.report(), /cooldown.*Opened: 0/s);
    assert.match(h.transport.report(), /HTTP fallbacks: 1 \(last: connection failed\)/);
    assert.doesNotMatch(h.transport.report(), /private|proxy diagnostics/);
    assert.equal(h.requests.length, 1);
    const { init } = h.requests[0];
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("x-test"), "fixture");
    assert.deepEqual(requestBody(init).metadata, { origin: "test" });
    assert.deepEqual(users(requestBody(init)), ["one"]);
    assert.deepEqual(contents(h), ["http"]);
    assert.doesNotMatch(JSON.stringify(h.history()), /private proxy/);
  });

  for (const metadata of [false, true]) test(`${route}: cache miss retries once with full input (metadata: ${metadata})`, options, async t => {
    let n = 0;
    const h = await fixture(t, { route, send(body, ws) {
      if (++n === 2) ws.receive(...(metadata ? [{ type: "codex.response.metadata" }] : []),
        { type: "error", error: { code: "previous_response_not_found" } });
      else reply(ws, `resp_${n}`, body.previous_response_id);
    } });
    await h.session.prompt("one");
    await h.session.prompt("two");
    assert.deepEqual(h.sent.map(b => b.previous_response_id), [undefined, "resp_1", undefined]);
    assert.deepEqual(users(h.sent[2]), ["one", "two"]);
    assert.deepEqual(contents(h), ["resp_1", "resp_3"]);
    assert.match(h.transport.report(), /Incremental requests: 0. JSON bytes avoided: 0. Full replays: 1/);
    assert.deepEqual(h.requests, []);
  });

  test(`${route}: tree navigation drops the abandoned branch and its cached identity`, options, async t => {
    let n = 0;
    const h = await fixture(t, { route, send(body, ws) { reply(ws, `resp_${++n}`, body.previous_response_id); } });
    await h.session.prompt("one");
    const leaf = h.manager.getLeafId();
    await h.session.prompt("abandon");
    assert.equal(h.sent[1].previous_response_id, "resp_1");
    assert.equal((await h.session.navigateTree(leaf)).cancelled, false);
    assert.match(h.transport.report(), /Opened: 0 .* Reused: 0/);
    assert.equal(h.sockets[0].readyState, 3);
    await h.session.prompt("three");
    assert.equal(h.sent[2].previous_response_id, undefined);
    assert.deepEqual(users(h.sent[2]), ["one", "three"]);
    assert.doesNotMatch(JSON.stringify(h.sent[2]), /resp_2|abandon/);
    assert.equal(h.sockets.length, 2);
  });

  test(`${route}: terminal-only encrypted reasoning is replayable on the next turn`, options, async t => {
    const partial = { type: "reasoning", id: reasoning.id, summary: [] };
    const h = await fixture(t, { route, send(body, ws) {
      if (body.type === "response.create") ws.receive(created("resp_a"),
        { type: "response.output_item.added", output_index: 0, item: partial });
      else ws.receive({ type: "response.steer.accepted", steer: { id: "s", previous_response_id: "resp_a" } },
        { ...closeReasoning, item: partial }, ...terminal("resp_a", [], "steered", { output: [reasoning] }),
        created("resp_b", "resp_a"), ...terminal("resp_b", [text("new")]));
    } });
    steerOn(h);
    await h.session.prompt("initial");
    assert.deepEqual(JSON.parse(h.history()[1].content[0].thinkingSignature), reasoning);
    assert.equal(h.history().at(-1).content[0]?.text, "new", h.history().at(-1).errorMessage);
    assert.equal(h.sent.length, 2);
  });

  test(`${route}: changes to final request headers force a new connection`, options, async t => {
    let n = 0;
    const h = await fixture(t, { route, first: [pi => {
      pi.on("before_provider_headers", ({ headers }) => { headers["x-test-project"] = `project-${n}`; });
    }], send(body, ws) { reply(ws, `resp_${++n}`, body.previous_response_id); } });
    await h.session.prompt("one");
    await h.session.prompt("two");
    assert.equal(h.sockets.length, 2);
    assert.equal(h.sockets[0].readyState, 3);
    assert.deepEqual(h.sockets.map(s => s.options.headers["x-test-project"]), ["project-0", "project-1"]);
    assert.equal(h.sent[1].previous_response_id, undefined);
    assert.deepEqual(users(h.sent[1]), ["one", "two"]);
  });

  test(`${route}: a credential change before enqueue keeps the correction off the old socket`, options, async t => {
    let n = 0;
    const h = await fixture(t, { route, send(body, ws) {
      if (!n++) return openReasoning(ws);
      if (body.type === "response.steer") return automatic(ws);
      reply(ws, "resp_b", body.previous_response_id);
    } });
    steerOn(h, "thinking_start", async () => {
      await h.credentials.modify(h.model.provider, async current => current.type === "oauth"
        ? { ...current, access: `${current.access}2` } : { ...current, key: "sk-fixture-other" });
      await h.session.steer("new account only");
      await tick();
      h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
    });
    await h.session.prompt("initial");
    assert.deepEqual(h.sent.map(b => b.type), ["response.create", "response.create"]);
    assert.equal(h.sockets.length, 2);
    assert.notEqual(h.sockets[0].options.headers.authorization, h.sockets[1].options.headers.authorization);
    assert.equal(h.sent[1].previous_response_id, undefined);
    assert.deepEqual(users(h.sent[1]), ["initial", "new account only"]);
    assert.equal(h.history().at(-1).stopReason, "stop");
  });

  test(`${route}: a known incomplete reason is not an ambiguous write`, options, async t => {
    const h = await fixture(t, { route, send(_body, ws) {
      ws.receive(created("resp_a"), ...terminal("resp_a", [], "content_filter"));
    } });
    await h.session.prompt("initial");
    const message = h.history().at(-1);
    assert.equal(message.stopReason, "error");
    assert.equal(message.rawStopReason, "incomplete.content_filter");
    assert.match(message.errorMessage, /content_filter/);
    assert.equal(message.usage.totalTokens, 100);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.requests, []);
  });

  for (const metadata of [false, true]) test(`${route}: a WebSocket protocol status reaches Pi once (metadata: ${metadata})`, options, async t => {
    const statuses = [];
    const h = await fixture(t, { route, first: [goal, pi => {
      pi.on("after_provider_response", ({ status }) => statuses.push(status));
    }], send(_body, ws) {
      if (metadata) ws.receive({ type: "codex.rate_limits" }, { type: "codex.response.metadata" });
      ws.receive({ type: "error", status: 429, error: { code: null, message: "private diagnostic contents" } });
    } });
    await h.session.prompt("/goal --budget 500 fixture");
    await h.session.prompt("initial");
    assert.deepEqual(statuses, [429]);
    if (metadata) assert.deepEqual(h.events.slice(0, 2).map(e => e.type), ["codex.rate_limits", "codex.response.metadata"]);
    assert.equal(reconstructGoalState(h.manager.getBranch()).status, "usage_limited");
    assert.doesNotMatch(JSON.stringify([h.history(), h.events]), /private diagnostic contents/);
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.requests, []);
  });

  for (const [code, status] of [["invalid_api_key", "paused"], ["insufficient_quota", "usage_limited"],
    ["rate_limit_exceeded", "usage_limited"], ["usage_limit_reached", "usage_limited"],
    ["subscription_sharing_usage_limit_exceeded", "usage_limited"]]) {
    test(`${route}: ${code} reaches goal settlement, never the quoted prompt`, options, async t => {
      const h = await fixture(t, { route, first: [goal], send(_body, ws) {
        ws.receive({ type: "error", error: { code, message: "private diagnostic contents" } });
      } });
      await h.session.prompt("/goal --budget 500 fixture");
      await h.session.prompt("one");
      const branch = h.manager.getBranch();
      assert.doesNotMatch(JSON.stringify([branch, h.events]), /private diagnostic contents/);
      assert.equal(h.sent.length, 1);
      assert.equal(h.history().find(m => m.role === "assistant").stopReason, "error");
      assert.equal(reconstructGoalState(branch).status, status);
      assert.deepEqual(h.requests, []);
    });
  }
}

test("a proxy policy change before steering keeps new text off the old socket", options, async t => {
  tlsPeer(t);
  const h = await fixture(t, { http, send(body, ws) {
    if (body.type === "response.steer") return automatic(ws);
    if (h.sent.length === 1) return openReasoning(ws);
    reply(ws, "fresh", body.previous_response_id);
  } });
  steerOn(h, "thinking_start", async () => {
    process.env.https_proxy = "http://proxy.example";
    await h.session.steer("change");
    await tick();
    h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
  });
  await h.session.prompt("initial");
  assert.equal(h.sockets[0].sent.length, 1);
  const next = h.sent[1] ?? requestBody(h.requests[0].init);
  assert.deepEqual(users(next), ["initial", "change"]);
  assert.equal(next.previous_response_id, undefined);
});

for (const stage of ["creation", "completion"]) test(`a foreign parent at ${stage} cannot execute tools`, options, async t => {
  let calls = 0;
  const h = await fixture(t, { tools: ["lookup"], first: [lookup(() => { calls++; })],
    send(body, ws) {
      if (h.sent.length === 1) ws.receive(created("other", stage === "creation" ? "foreign" : null),
        ...terminal("other", [call()], undefined, { previous_response_id: "foreign" }));
      else reply(ws, "final", body.previous_response_id);
    } });
  await h.session.prompt("original");
  assert.equal(calls, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.history().at(-1).stopReason, "aborted");
  assert.equal(h.requests.length, 0);
});

for (const kind of ["count", "size", "late rejection"]) {
  test(`metadata and cache recovery stop on ${kind} without replay`, options, async t => {
    const h = await fixture(t, { send(body, ws) {
      if (h.sent.length === 1) return reply(ws, "original");
      if (kind === "count") ws.receive(...Array(33).fill({ type: "codex.rate_limits" }));
      if (kind === "size") ws.receive({ type: "response.metadata", detail: "x".repeat(1024 * 1024) });
      if (kind === "late rejection") ws.receive(created("next", body.previous_response_id));
      ws.receive({ type: "error", error: { code: "previous_response_not_found" } });
    } });
    await h.session.prompt("initial");
    await h.session.prompt("follow-up");
    assert.equal(h.sent.length, 2);
    assert.equal(h.sent[1].previous_response_id, "original");
    assert.equal(h.requests.length, 0);
    assert.equal(h.history().at(-1).stopReason, kind === "late rejection" ? "error" : "aborted");
  });
}

for (const [mode, reason] of [
  ["auto", "eligible"], ["hook", "queued (extension check)"], ["socket", "queued (socket mode)"],
  ["compaction", "queued (automatic compaction)"], ["sse", "off (Pi uses SSE)"],
]) {
  test(`status explains ${mode} without exposing input or sending a request`, options, async t => {
    const notices = [];
    const h = await fixture(t, { mode: "tui", http, settings: { transport: mode === "sse" ? "sse" : "auto" },
      flags: { "openai-transport": mode === "socket" ? "socket" : "auto" },
      bindings: { uiContext: { notify: message => notices.push(message) } },
      first: [pi => {
        if (mode === "hook") pi.on("context", () => {});
        if (mode === "compaction") pi.on("before_provider_request", ({ payload }) => ({
          ...payload, context_management: [{ type: "compaction", compact_threshold: 1000 }],
        }));
      }], send(_, ws) { reply(ws, "answer"); } });
    await h.session.prompt("private text");
    await h.session.prompt("/openai-transport");
    assert.ok(notices.at(-1).includes(reason), notices.at(-1));
    assert.doesNotMatch(notices.at(-1), /private text|fixture|Bearer/);
    assert.equal(h.sent.length + h.requests.length, 1);
    await h.session.reload();
    await h.session.prompt("/openai-transport");
    assert.doesNotMatch(notices.at(-1), /Steering at request start/);
  });
}

for (const [mode, config, flags, expected] of [
  ["manual", { warmup: "manual" }, {}, "manual"],
  ["off", { warmup: "off" }, {}, "off"],
  ["invalid", { warmup: "other" }, {}, "off"],
  ["flag off", { warmup: "auto" }, { "openai-transport-warmup": "off" }, "off"],
  ["flag auto", { warmup: "off" }, { "openai-transport-warmup": "auto" }, "auto"],
  ["socket only", { mode: "socket" }, {}, "auto"],
  ["offline", {}, {}, "offline"],
]) {
  test(`warmup preference: ${mode}`, options, async t => {
    const peers = tlsPeer(t);
    const notices = [];
    const h = await fixture(t, { mode: "tui", settings: { openaiTransport: config }, flags,
      bindings: { uiContext: { notify: message => notices.push(message) } },
      send(_, ws) { reply(ws, "fresh"); } });
    if (mode !== "offline") enableAuto(t);
    await h.session.prompt("/openai-transport");
    if (mode === "socket only") assert.match(notices.at(-1), /socket only/);
    assert.ok(notices.at(-1).includes(`Warmup: ${mode === "offline" ? "manual (offline)" : expected}`));
    if (expected === "off") await h.session.prompt("/openai-transport warm");
    await h.session.prompt("first");
    assert.deepEqual(contents(h), ["fresh"]);
    assert.equal(peers.length, expected === "auto" ? 1 : 0);
    if (expected === "manual") {
      process.env.PI_OFFLINE = "1";
      await h.session.reload();
      await h.session.prompt("/openai-transport warm");
      assert.equal(peers.length, 1);
    }
  });
}

test("startup flags override saved transport settings and never warm a second connection on a tool turn", options, async t => {
  const peers = tlsPeer(t);
  const h = await fixture(t, { settings: { openaiTransport: { mode: "off", warmup: "manual" } },
    flags: { "openai-transport": "socket", "openai-transport-warmup": "auto" },
    first: [goal], tools: ["get_goal"], send(body, ws) {
      if (ws.sent.length === 1) ws.receive(created("first"), ...terminal("first", [call("get_goal")]));
      else reply(ws, "ok", body.previous_response_id);
    } });
  enableAuto(t);
  await h.session.prompt("one");
  assert.equal(peers.length, 1);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].previous_response_id, "first");
  assert.deepEqual(h.sent[1].input.filter(item => item.type !== "configuration_update").map(item => item.type),
    ["function_call_output"]);
  assert.equal(contents(h).at(-1), "ok");
});

for (const reason of ["transport disabled", "sse", "proxy", "failure", "ineligible payload", "abort"]) {
  test(`automatic warmup respects ${reason}`, options, async t => {
    const peers = tlsPeer(t);
    const h = await fixture(t, { http, settings: {
      transport: reason === "sse" ? "sse" : "auto",
      openaiTransport: { mode: reason === "transport disabled" ? "off" : "auto" },
    }, first: [pi => pi.on("before_provider_request", ({ payload }) => {
      if (reason === "abort") h.session.agent.abort();
      if (reason === "ineligible payload") return { ...payload, conversation: "test" };
    })], send(_, ws) { reply(ws, "ok"); } });
    if (reason === "proxy") process.env.https_proxy = "http://proxy.example";
    if (reason === "failure") t.mock.method(tls, "connect", () => { throw Error("local network error"); });
    enableAuto(t);
    await h.session.prompt("first");
    if (reason === "abort" || reason === "ineligible payload") {
      assert.equal(peers.length, 1);
      assert.ok(peers[0].destroyed);
      assert.equal(h.sent.length, 0);
    } else assert.equal(peers.length, 0);
    if (reason === "abort") return assert.equal(h.requests.length, 0);
    if (reason === "proxy") {
      // Older Node HTTPS agents silently ignore proxyEnv. Never dial direct.
      const [major, minor] = process.versions.node.split(".").map(Number);
      if (major === 22 ? minor < 21 : major < 24 || (major === 24 && minor < 5)) {
        assert.equal(h.sockets.length, 0);
        assert.match(h.transport.report(), /HTTP fallbacks: 1 \(last: proxy policy\)/);
        return assert.deepEqual(contents(h), ["http"]);
      }
      assert.ok(h.sockets[0].options.agent);
    }
    assert.deepEqual(contents(h), [["sse", "transport disabled", "ineligible payload"].includes(reason) ? "http" : "ok"]);
  });
}

test("each TLS handoff has a distinct binding even for the same account and session", t => {
  const peers = tlsPeer(t);
  const warm = () => new Preconnect("openai", "gpt-6-astra", "session", "fixture");
  const first = warm(), second = warm();
  t.after(() => { first.close(); second.close(); });
  assert.notDeepEqual(first.key, second.key);
  for (const peer of peers) peer.emit("secureConnect");
  const headers = new Headers({ authorization: "Bearer fixture" });
  assert.equal(first.take("openai", "gpt-6-astra", "other", headers), undefined);
  assert.equal(second.take("openai", "gpt-6-astra", "session", headers), peers[1]);
});

for (const reason of ["error", "unsolicited data", "unverified", "not ready", "rotation", "model", "dispose", "expiry"]) {
  test(`preconnect discarded: ${reason}`, options, async t => {
    const peers = tlsPeer(t);
    const h = await fixture(t, { send(_body, ws) { reply(ws, "fresh"); } });
    if (reason === "expiry") t.mock.timers.enable({ apis: ["setTimeout"] });
    await h.session.prompt("/openai-transport warm");
    const [peer] = peers;
    if (reason === "unverified") peer.authorized = false;
    if (reason !== "not ready") peer.emit("secureConnect");
    if (reason === "unsolicited data") peer.emit("readable");
    if (reason === "error") peer.emit("error", Error("private diagnostic"));
    if (reason === "rotation") await h.runtime.setRuntimeApiKey("openai", "sk-fixture-other");
    if (reason === "model") await h.session.setModel(h.runtime.getModel("openai", "gpt-6-astra"));
    if (reason === "dispose") h.session.dispose();
    else if (reason === "expiry") t.mock.timers.tick(30_000);
    else {
      await h.session.prompt("hello");
      assert.equal(h.sockets[0].options.createConnection, undefined);
      assert.deepEqual(contents(h), ["fresh"]);
    }
    assert.equal(peer.destroyed, true);
    assert.doesNotMatch(h.transport.report(), /private diagnostic/);
  });
}

for (const mode of ["sse", "off", "proxy"]) {
  test(`no speculative network with ${mode}`, options, async t => {
    const peers = tlsPeer(t);
    const h = await fixture(t, { flags: { "openai-transport": mode === "off" ? "off" : "auto" },
      settings: { transport: mode === "sse" ? "sse" : "auto" } });
    if (mode === "proxy") t.mock.method(h.runtime, "getAuth", async () =>
      ({ auth: { apiKey: "fixture" }, env: { HTTPS_PROXY: "https://proxy.example" } }));
    await h.session.prompt("/openai-transport warm");
    assert.equal(peers.length + h.sent.length + h.requests.length, 0);
  });
}

test("disposing a session during warmup authorization prevents a late dial", options, async t => {
  const peers = tlsPeer(t);
  const h = await fixture(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  t.mock.method(h.runtime, "getAuth", async () => {
    started.resolve();
    await resume.promise;
    return { auth: { apiKey: "fixture" } };
  });
  const command = h.session.prompt("/openai-transport warm");
  await started.promise;
  h.session.dispose();
  resume.resolve();
  await command;
  assert.equal(peers.length + h.sent.length + h.requests.length, 0);
});

for (const reason of ["upgrade headers", "request shape", "proxy policy"]) {
  test(`pre-send fallback reports only a fixed reason: ${reason}`, options, async t => {
    const peers = tlsPeer(t);
    const h = await fixture(t, { http, first: [pi => {
      if (reason === "upgrade headers") pi.on("before_provider_headers", ({ headers }) => {
        headers.origin = "https://private.example";
      });
      if (reason === "request shape") pi.on("before_provider_request", ({ payload }) => ({
        ...payload, conversation: "private",
      }));
    }] });
    await h.session.prompt("/openai-transport warm");
    peers[0].emit("secureConnect");
    if (reason === "proxy policy") process.env.https_proxy = "unsupported://private.example";
    await h.session.prompt("private");
    assert.ok(peers[0].destroyed);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(contents(h), ["http"]);
    assert.ok(h.transport.report().includes(`HTTP fallbacks: 1 (last: ${reason})`));
    assert.doesNotMatch(h.transport.report(), /private/);
  });
}

test("credential rotation and model changes never attach to an old response", options, async t => {
  let n = 0;
  const h = await fixture(t, { send(body, ws) { reply(ws, `resp_${++n}`, body.previous_response_id); } });
  await h.session.prompt("one");
  await h.runtime.setRuntimeApiKey("openai", "sk-fixture-rotated");
  await h.session.prompt("two");
  assert.notEqual(h.sockets[0].options.headers.authorization, h.sockets[1].options.headers.authorization);
  await h.session.setModel(h.runtime.getModel("openai", "gpt-6-astra"));
  await h.session.prompt("three");
  assert.equal(h.sockets.length, 3);
  assert.deepEqual(h.sockets.map(s => s.readyState), [3, 3, 1]);
  assert.deepEqual(h.sent.map(b => b.previous_response_id), [undefined, undefined, undefined]);
  assert.deepEqual(users(h.sent[2]), ["one", "two", "three"]);
  assert.equal(h.sent[2].model, "gpt-6-astra");
  h.session.dispose();
  assert.equal(h.sockets.at(-1).readyState, 3);
});

for (const change of ["credential", "effort", "Fast", "model", "context edit"]) {
  test(`a committed steer is not silently replayed after ${change} drift`, options, async t => {
    let moved = false;
    const h = await fixture(t, { first: [fast, pi => pi.on("turn_end", async (event, ctx) => {
      if (moved) return;
      moved = true;
      if (change === "credential") await h.runtime.setRuntimeApiKey("openai", "sk-fixture-rotated");
      if (change === "effort") h.session.setThinkingLevel("low");
      if (change === "Fast") await h.session.prompt("/fast on");
      if (change === "model") await h.session.setModel(h.runtime.getModel("openai", "gpt-6-astra"));
      if (change === "context edit") {
        const targetId = ctx.sessionManager.getBranch().find(e => e.message?.role === "user").id;
        return { entries: [{ type: "context_edit", targetId, replacement: null }] };
      }
    })], send(body, ws) {
      if (moved) return reply(ws, "resp_wrong");
      if (body.type === "response.create") return openReasoning(ws);
      automatic(ws);
    } });
    steerOn(h);
    await h.session.prompt("initial");
    assert.equal(moved, true);
    assert.deepEqual(h.sent.map(b => b.type), ["response.create", "response.steer"]);
    assert.equal(h.sockets.length, 1);
    assert.deepEqual(h.requests, []);
    assert.equal(h.history().at(-1).stopReason, "aborted");
    assert.equal(h.sockets[0].readyState, 3);
  });
}

for (const change of ["Fast", "effort"]) {
  test(`${change} toggled before enqueue uses a new request with the new setting`, options, async t => {
    let n = 0;
    const h = await fixture(t, { first: [fast], send(body, ws) {
      if (!n++) return openReasoning(ws);
      reply(ws, "resp_b", body.previous_response_id);
    } });
    steerOn(h, "thinking_start", async () => {
      if (change === "Fast") await h.session.prompt("/fast on");
      else h.session.setThinkingLevel("low");
      await h.session.steer("change");
      await tick();
      h.sockets[0].receive(closeReasoning, ...terminal("resp_a"));
    });
    await h.session.prompt("initial");
    assert.deepEqual(h.sent.map(b => b.type), ["response.create", "response.create"]);
    if (change === "Fast") {
      assert.equal(h.sent[1].service_tier, "fast");
      assert.equal(h.sent[1].previous_response_id, undefined);
    } else assert.equal(h.sent[1].input.at(-1).reasoning.effort, "low");
    assert.equal(h.history().at(-1).stopReason, "stop");
  });
}

test("parallel SDK sessions share a runtime, not a socket, queue, listener or continuation", options, async t => {
  const started = Promise.withResolvers();
  let active = 0;
  const send = async (body, ws) => {
    if (body.type === "response.steer") return automatic(ws);
    if (++active === 2) started.resolve();
    await started.promise;
    openReasoning(ws);
  };
  const a = await fixture(t, { send });
  const b = await fixture(t, { runtime: a.runtime, send, noMock: true });
  const provider = a.runtime.getProvider("openai");
  const before = provider.streamSimple;
  steerOn(a, "thinking_start", () => a.session.steer("left"));
  steerOn(b, "thinking_start", () => b.session.steer("right"));
  await Promise.all([a.session.prompt("A"), b.session.prompt("B")]);
  assert.deepEqual(a.sent.flatMap(users), ["A", "left"]);
  assert.deepEqual(b.sent.flatMap(users), ["B", "right"]);
  assert.equal(provider.streamSimple, before);
  assert.equal(a.sockets.length, 1);
  assert.equal(b.sockets.length, 1);
  assert.equal(a.requests.length, 0);
  a.session.dispose();
  assert.equal(a.sockets[0].readyState, 3);
  assert.equal(b.sockets[0].readyState, 1);
});

test("host guards leave unrelated providers, queues and prototype descriptors intact", () => {
  const { signal } = new AbortController();
  const proto = AgentSession.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "getActiveToolNames");
  assert.equal(activeSession({ getActiveTools() { throw Error("not bound"); } }, { signal }), undefined);
  assert.deepEqual(Object.getOwnPropertyDescriptor(proto, "getActiveToolNames"), descriptor);
  assert.equal(observeSteering({ signal, steer() {} }, signal, assert.fail), undefined);
  assert.equal(observeProvider(Object.freeze({ streamSimple: assert.fail }), signal, assert.fail), undefined);
  const original = () => "ordinary";
  const provider = { streamSimple: original };
  const stop = observeProvider(provider, signal, () => "ours");
  assert.equal(provider.streamSimple({}, {}, { signal }), "ours");
  assert.equal(provider.streamSimple({}, {}, { signal: new AbortController().signal }), "ordinary");
  assert.equal(provider.streamSimple({}, {}), "ordinary");
  const other = provider.streamSimple = () => "other";
  stop();
  assert.equal(provider.streamSimple, other);
});
