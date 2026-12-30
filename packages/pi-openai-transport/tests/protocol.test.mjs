import assert from "node:assert/strict";
import test from "node:test";
import { baseline, createFrame, delta, eligible, handshake, matchTurn, MAX_FRAME, MAX_STEER,
  route, routes, steerable, steerInput } from "../src/protocol.ts";
import { proxySettings as proxy, Socket, SocketError } from "../src/socket.ts";
import { prefix } from "../src/prewarm.ts";
import { Transport } from "../src/transport.ts";
import { FixtureSocket, text } from "./fixture.mjs";

const user = content => ({ role: "user", content });
const question = user([{ type: "input_text", text: "hello" }]);
// Pi serializes the assistant message with a different property order
// than the server's output_item.done. Cache prefixes are byte-sensitive.
const answer = { type: "message", role: "assistant", content: text("yes").content, status: "completed", id: "msg_1" };
const update = { type: "configuration_update", reasoning: { effort: "medium" } };
const request = { model: "gpt-6.3-astra", store: false, stream: true, input: [question, update] };
const saved = baseline(request, "resp_one", [text("yes")]);
const full = { ...request, input: [...request.input, answer, question, update] };
const bearer = { authorization: "Bearer fixture" };

test("prepare only leading instructions and tools, never messages, checkpoints or special modes", () => {
  const head = [{ role: "developer", content: "system" }, { type: "additional_tools", tools: [] }];
  const body = { ...full, input: [...head, ...full.input, { role: "developer", content: "later" }] };
  assert.deepEqual(prefix(body), { ...body, input: head });
  assert.equal(prefix(request), undefined);
  for (const changes of [{ service_tier: "fast" }, { service_tier: "priority" }, { tool_choice: "required" },
    { context_management: [{ type: "compaction" }] }, { reasoning: { effort: "persistent" } },
    { input: [...head, { type: "compaction", encrypted_content: "fixture" }] },
    { input: [...head, { type: "reasoning_deadline" }] }]) {
    assert.equal(prefix({ ...body, ...changes }), undefined);
  }
});

test("exact built-in model, API and endpoint only; never infer a route from a URL", () => {
  for (const [provider, { api, base }] of Object.entries(routes)) {
    const model = { provider, api, baseUrl: base, id: request.model };
    assert.equal(route(model), provider);
    for (const baseUrl of [base + "/", base + "?q=1", base.replace("https:", "http:"),
      base.replace(".com", ".com.example"), base.replace("https://", "https://user@")]) {
      assert.equal(route({ ...model, baseUrl }), undefined);
    }
    for (const id of ["gpt-6-astra", "gpt-6", "gpt-5.5"]) assert.equal(route({ ...model, id }), provider);
    for (const id of ["gpt-4.1", "gpt-60", "o4", "custom/gpt-6"]) assert.equal(route({ ...model, id }), undefined);
    assert.equal(route({ ...model, provider: "alias" }), undefined);
    assert.equal(route({ ...model, api: "openai-completions" }), undefined);
  }
  assert.equal(route(), undefined);
});

test("connection fingerprints are stable only within a module instance", async () => {
  const fresh = await import("../src/protocol.ts?fresh");
  const identity = () => handshake("openai", request.model, "session", bearer).key;
  assert.equal(identity(), identity());
  assert.notEqual(identity(), fresh.handshake("openai", request.model, "session", bearer).key);
});

test("WebSocket auth and session scoping, hop-by-hop exclusions and immutable headers", () => {
  const headers = new Headers({ ...bearer, "session-id": "s", "chatgpt-account-id": "a",
    "content-encoding": "zstd", "content-type": "application/json", "OpenAI-Beta": "responses=experimental" });
  const original = [...headers];
  const identity = handshake("openai-codex", "m", "s", headers);
  assert.deepEqual([...headers], original);
  assert.equal(identity.headers.get("openai-beta"), "responses_websockets=2026-02-06");
  assert.equal(identity.headers.get("x-client-request-id"), "s");
  assert.equal(identity.headers.has("content-encoding"), false);
  assert.equal(identity.headers.has("content-type"), false);
  assert.equal(identity.key, handshake("openai-codex", "m", "s", headers).key);
  for (const [provider, model, session] of [["openai", "m", "s"], ["openai-codex", "n", "s"], ["openai-codex", "m", "t"]]) {
    assert.notEqual(handshake(provider, model, session, headers).key, identity.key);
  }
  for (const key of ["authorization", "chatgpt-account-id", "openai-project", "openai-organization"]) {
    const other = new Headers(headers);
    other.set(key, key === "authorization" ? "Bearer other" : "other");
    assert.notEqual(handshake("openai-codex", "m", "s", other).key, identity.key);
  }
  for (const key of ["host", "connection", "upgrade", "cookie", "proxy-authorization", "origin", "sec-websocket-protocol"]) {
    assert.equal(handshake("openai", "m", "s", { ...bearer, [key]: "blocked" }), undefined);
  }
  assert.equal(handshake("openai", "m", "s", {}), undefined);
  assert.equal(handshake("openai-codex", "m", "s", bearer), undefined);
  assert.equal(handshake("openai", "m", "s", { authorization: "Bearer foo, Bearer bar" }), undefined);
  const anonymous = () => handshake("openai-codex", "m", "s", { ...bearer, "chatgpt-account-id": "a" });
  const first = anonymous(), second = anonymous();
  assert.notEqual(first.headers.get("session-id"), second.headers.get("session-id"));
  assert.equal(first.key, second.key);
});

test("preserve streaming semantics; respect foreign conversations, generation options and persistence", () => {
  assert.equal(eligible(request, request.model), true);
  for (const change of [{ model: "other" }, { input: "user" }, { input: [null] }, { previous_response_id: "resp" },
    { type: "response.create" }, { stream_id: "other" }, { conversation: "conv" }, { generate: false },
    { stream: false }, { background: true }, { store: true }, { store: undefined }]) {
    assert.equal(eligible({ ...request, ...change }, request.model), false);
  }
  assert.equal(steerable(request), true);
  for (const change of [{ context_management: [] }, { truncation: "auto" }, { multi_agent: {} },
    { model: "gpt-5.5" }, { reasoning: { experimental: {} } }, { reasoning: { effort: "persistent" } },
    { input: [{ type: "reasoning_deadline" }] }, { input: [{ type: "compaction_trigger" }] },
    { input: [{ type: "configuration_update", reasoning: { experimental: {} } }] }]) {
    assert.equal(steerable({ ...request, ...change }), false);
  }
  assert.deepEqual(JSON.parse(createFrame("openai-codex", request)), { ...request, type: "response.create" });
  const { stream, ...rest } = request;
  assert.deepEqual(JSON.parse(createFrame("openai", request)), { ...rest, type: "response.create" });
});

test("steering only admits Pi's bounded, lossless plain text", () => {
  assert.deepEqual(steerInput([user("hello")]), [question]);
  assert.deepEqual(steerInput([user([{ type: "text", text: "🦊" }, { type: "text", text: "\n next" }])]),
    [user([{ type: "input_text", text: "🦊" }, { type: "input_text", text: "\n next" }])]);
  for (const batch of [[], [user("")], [user(" ")], [user("\ud800")], [user([])], [user([{ type: "image" }])],
    [user("x"), { role: "custom", content: "skip" }], Array(33).fill(user("x")),
    [user(Array(65).fill({ type: "text", text: "x" }))], [user("é".repeat(MAX_STEER / 2))]]) {
    assert.equal(steerInput(batch), undefined);
  }
});

test("continuation compares the complete request prefix, not lengths, ids or text alone", () => {
  assert.deepEqual(delta(full, saved), [question, update]);
  assert.deepEqual(matchTurn(full, saved, [question], []), []);
  for (const change of [{ service_tier: "fast" }, { instructions: "other" }, { tools: [] }, { reasoning: { effort: "high" } },
    { model: "gpt-6" }, { input: [...request.input, answer] }, { input: [user("other"), ...full.input.slice(1)] },
    { input: [...request.input, text("no"), question] }]) assert.equal(delta({ ...full, ...change }, saved), undefined);
  assert.equal(matchTurn(full, saved, [user("other")], []), undefined);
  assert.equal(matchTurn({ ...full, input: [...full.input, update] }, saved, [question], []), undefined);
  assert.equal(baseline(request, "resp", [{ type: "compaction" }]), undefined);
  assert.equal(baseline(request, "resp", [{ type: "function_call", arguments: "{" }]), undefined);
  assert.equal(baseline(request, "resp", [{ type: "message", role: "assistant", content: [{ type: "refusal" }] }]), undefined);
});

test("match every required result once, preserving requested order without sending accepted messages", () => {
  const a = { type: "function_call_output", call_id: "a" };
  const b = { type: "custom_tool_call_output", call_id: "b" };
  const c = { type: "mcp_approval_response", approval_request_id: "c" };
  const results = [{ ...a, output: "ok" }, { ...b, output: "result" }, { ...c, approve: false }];
  const turn = r => ({ ...request, input: [...request.input, answer, ...r, question, update] });
  assert.deepEqual(matchTurn(turn(results), saved, [question], [c, a, b]), [results[2], results[0], results[1]]);
  for (const required of [[a, b], [a, b, b], [a, b, { ...c, approval_request_id: "x" }], [a, b, {}]]) {
    assert.equal(matchTurn(turn(results), saved, [question], required), undefined);
  }
  assert.equal(matchTurn(turn([a]), saved, [question], [a]), undefined);
  assert.equal(matchTurn(turn([c]), saved, [question], [c]), undefined);
});

test("auxiliary calls never read or replace a conversation socket", () => {
  const transport = new Transport(() => assert.fail());
  const original = { signal: new AbortController().signal, sessionId: "s" };
  for (const options of [undefined, {}, { ...original, fetch: assert.fail }, { ...original, signal: undefined },
    { ...original, sessionId: undefined }, { ...original, transport: "sse" }, { ...original, disableContinuation: true }]) {
    const marker = {};
    assert.equal(transport.stream("openai", (_m, _c, opts) => { assert.equal(opts, options); return marker; },
      [{}, {}, options], {}), marker);
  }
  assert.equal(transport.status, "idle");
});

test("proxy policy uses only supported HTTP(S) proxies and never passes the process environment to the agent", () => {
  assert.equal(proxy({}), undefined);
  assert.equal(proxy({ HTTP_PROXY: "http://proxy.example" }), false);
  assert.equal(proxy({ HTTPS_PROXY: "socks5://proxy.example" }), false);
  assert.equal(proxy({ HTTPS_PROXY: "!" }), false);
  const settings = proxy({ https_proxy: "http://proxy.example:8080", no_proxy: ".example",
    UNRELATED: "must-not-be-copied" });
  if (settings !== false) {
    assert.deepEqual(settings, { https_proxy: "http://proxy.example:8080/", no_proxy: ".example" });
    assert.deepEqual(proxy({ ALL_PROXY: "http://proxy.example:8080", NO_PROXY: ".example" }), settings);
  }
});

async function connected(t, open = true) {
  const controller = new AbortController();
  let peer;
  const socket = new Socket("fixture", "openai", new Headers(), (url, opts) => {
    peer = new FixtureSocket(url, opts, () => {}, open);
    return peer;
  }, 50);
  t.after(() => socket.close());
  if (open) await socket.open(controller.signal, 50);
  return { peer, socket, controller, signal: controller.signal };
}

for (const kind of ["binary", "malformed", "array", "foreign", "no type", "oversize", "closed", "aborted", "timeout"]) {
  test(`socket: bounded sanitized failure for ${kind}`, async t => {
    const { peer, socket, signal, controller } = await connected(t);
    const read = socket.read(signal, 20);
    if (kind === "closed") peer.terminate();
    if (kind === "aborted") controller.abort();
    if (kind === "oversize") peer.emit("message", Buffer.alloc(MAX_FRAME + 1), false);
    if (kind === "binary" || kind === "malformed") peer.emit("message", Buffer.from("private diagnostic"), kind === "binary");
    if (kind === "array") peer.receive([]);
    if (kind === "foreign") peer.receive({ type: "response.created", stream_id: "foreign" });
    if (kind === "no type") peer.receive({ message: "private diagnostic" });
    await assert.rejects(read, error => error instanceof SocketError && !error.message.includes("private diagnostic"));
  });
}

test("socket: abort handshake, close on timeout, and bound outgoing writes", async t => {
  const opening = await connected(t, false);
  const ready = opening.socket.open(opening.signal, 1000);
  opening.controller.abort();
  await assert.rejects(ready, SocketError);
  assert.equal(opening.peer.readyState, 3);
  const timeout = await connected(t, false);
  await assert.rejects(timeout.socket.open(timeout.signal, 5), SocketError);
  assert.equal(timeout.peer.readyState, 3);
  const { socket, peer } = await connected(t);
  peer.bufferedAmount = MAX_FRAME + 1;
  assert.throws(() => socket.send("test"), SocketError);
  peer.bufferedAmount = 0;
  assert.throws(() => socket.send("x".repeat(MAX_FRAME + 1)), SocketError);
  assert.deepEqual(peer.sent, []);
});

test("socket: receive backpressure, aggregate bounds, header filtering and drain on server close", async t => {
  const { socket, peer, signal } = await connected(t);
  peer.emit("upgrade", { headers: { "x-request-id": "rid", "set-cookie": "private", "x-codex-primary-used-percent": "2" } });
  assert.equal(socket.headers.get("x-request-id"), "rid");
  assert.equal(socket.headers.get("x-codex-primary-used-percent"), "2");
  assert.equal(socket.headers.has("set-cookie"), false);
  for (let n = 0; n < 4096; n++) peer.receive({ type: "event", n });
  assert.equal(peer.isPaused, true);
  for (let n = 0; n < 4096; n++) assert.equal((await socket.read(signal, 50)).n, n);
  assert.equal(peer.isPaused, false);
  peer.receive({ type: "response.completed" });
  peer.terminate();
  assert.equal(socket.writable, false);
  assert.equal((await socket.read(signal, 50)).type, "response.completed");
  await assert.rejects(socket.read(signal, 50), SocketError);
  const other = await connected(t);
  for (let n = 0; n < 8193; n++) other.peer.receive({ type: "event" });
  assert.equal(other.socket.writable, false);
  assert.equal(other.socket.buffered, false);
});

test("socket: idle expiry and proactive rotation before the server's one-hour lifetime", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1 });
  const { socket } = await connected(t);
  socket.park();
  t.mock.timers.tick(1000);
  socket.use();
  t.mock.timers.tick(45 * 60_000);
  assert.equal(socket.writable, true, "never close an active exchange because of age");
  assert.equal(socket.reusable, false);
  socket.park();
  t.mock.timers.tick(240_000);
  assert.equal(socket.writable, false);
});

test("socket: isolate cancellation, ordered reads, retired ids and connection limits", async t => {
  const { socket, peer, signal } = await connected(t);
  const lanes = Array.from({ length: 15 }, () => socket.lane());
  assert.equal(new Set(lanes.map(lane => lane.id)).size, 15);
  assert.equal(socket.lane(), undefined);
  const [a, b] = lanes;
  const child = new AbortController();
  const canceled = a.read(child.signal, 1000);
  const other = b.read(signal, 1000);
  const main = socket.read(signal, 1000);
  child.abort();
  peer.receive({ type: "ignored", stream_id: a.id }, { type: "b1", stream_id: b.id },
    { type: "main" }, { type: "b2", stream_id: b.id });
  await assert.rejects(canceled, SocketError);
  assert.equal((await main).type, "main");
  assert.equal((await other).type, "b1");
  assert.equal((await b.read(signal, 100)).type, "b2");
  assert.equal(socket.reusable, true);
  for (const lane of lanes) lane.close();
  const ids = lanes.map(l => l.id);
  for (let i = 15; i < 32; i++) {
    const lane = socket.lane();
    ids.push(lane.id);
    lane.close();
  }
  assert.equal(new Set(ids).size, 32);
  assert.equal(socket.lane(), undefined);
  assert.equal(socket.reusable, true);
});

test("socket: all streams share backpressure and closing the socket wakes every reader", async t => {
  const { socket, peer, signal } = await connected(t);
  const a = socket.lane(), b = socket.lane();
  for (let i = 0; i < 4096; i++) peer.receive({ type: "event", stream_id: i % 2 ? a.id : b.id });
  assert.equal(peer.isPaused, true);
  a.close();
  b.close();
  assert.equal(peer.isPaused, false);
  const child = socket.lane().read(signal, 1000);
  const main = socket.read(signal, 1000);
  socket.close();
  await Promise.all([assert.rejects(child, SocketError), assert.rejects(main, SocketError)]);
});
