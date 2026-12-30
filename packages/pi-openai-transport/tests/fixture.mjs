import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { testToken } from "../../../tests/codex-harness.mjs";
import { registerTransport } from "../extensions/index.ts";

process.env.PI_TELEMETRY = "0";
process.env.PI_OFFLINE = "1";

export const usage = { input_tokens: 90, input_tokens_details: { cached_tokens: 20 },
  output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 100 };
export const created = (id, parent) => ({ type: "response.created",
  response: { id, status: "in_progress", previous_response_id: parent } });
export const text = (value, id = "msg_1") => ({ type: "message", id, role: "assistant", status: "completed",
  content: [{ type: "output_text", text: value, annotations: [] }] });
export const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque-fixture" };
export const accepted = (parent, id = "steer_1") => ({ type: "response.steer.accepted",
  steer: { id, previous_response_id: parent } });
export const failed = (parent, input, id, code = "steering_not_supported") => ({
  type: "response.steer.failed", error: { code, message: "do not log this payload" },
  steer: { id, previous_response_id: parent, input },
});
export const call = (name = "lookup", id = "lookup") => ({ type: "function_call", status: "completed",
  id: `fc_${id}`, call_id: `call_${id}`, name, arguments: "{}" });
export function pending(parent, required, id) {
  return { type: "response.steer.pending", steer: accepted(parent, id).steer,
    reason: "waiting_for_required_input", required_input: required };
}
export function steerOn(h, eventType = "thinking_start", handler = () => h.session.steer("change")) {
  const off = h.session.subscribe(event => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === eventType) {
      off();
      void handler();
    }
  });
  return off;
}
export const openReasoning = (ws, id = "resp_a") => ws.receive(created(id),
  { type: "response.output_item.added", output_index: 0, item: reasoning });
export const closeReasoning = { type: "response.output_item.done", output_index: 0, item: reasoning };
export const automatic = (ws, id = "resp_b") => ws.receive(accepted("resp_a"), closeReasoning,
  ...terminal("resp_a", [], "steered"), created(id, "resp_a"), ...terminal(id, [text("new")]));
export function terminal(id, output = [], reason, fields = {}) {
  const status = reason ? "incomplete" : "completed";
  return [
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item: item.type === "message" ? { ...item, content: [] } : item },
      { type: "response.output_item.done", output_index, item },
    ]),
    { type: `response.${status}`, response: { id, status, usage, output,
      ...(reason && { incomplete_details: { reason } }), ...fields } },
  ];
}
export function sse(...events) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
}

export class FixtureSocket extends EventEmitter {
  readyState = 0;
  bufferedAmount = 0;
  sent = [];
  isPaused = false;
  constructor(url, options, onSend, open = true) {
    super();
    this.url = url;
    this.options = options;
    this.onSend = onSend;
    if (open) queueMicrotask(() => this.open());
  }
  open() {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.emit("open");
  }
  pause() { this.isPaused = true; }
  resume() { this.isPaused = false; }
  send(raw) {
    assert.equal(this.readyState, 1);
    const body = JSON.parse(raw);
    this.sent.push(body);
    this.onSend(body, this);
  }
  receive(...events) {
    for (const event of events) this.emit("message", Buffer.from(JSON.stringify(event)), false);
  }
  terminate() {
    this.readyState = 3;
    this.emit("close", 1000);
  }
}

export async function fixture(t, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-transport-"));
  const credentials = new InMemoryCredentialStore();
  const provider = options.route === "codex" ? "openai-codex" : "openai";
  await credentials.modify(provider, async () => options.route === "key" || !options.route
    ? { type: "api_key", key: "sk-fixture-not-a-key" }
    : { type: "oauth", access: testToken, refresh: "fixture", expires: Date.now() + 3_600_000 });
  const runtime = options.runtime ?? await ModelRuntime.create({
    credentials, modelsPath: null, modelsStorePath: join(dir, "models.json"),
  });
  const model = options.model ?? runtime.getModel(provider, options.modelId ?? "gpt-6.3-astra");
  assert.ok(model);
  const settingsManager = SettingsManager.inMemory({
    transport: "auto", compaction: { enabled: false, reserveTokens: 8192, keepRecentTokens: 1 },
    retry: { enabled: false }, cacheWarming: "off", ...options.settings,
  });
  const manager = options.manager ?? SessionManager.inMemory(dir);
  const sockets = [], events = [], errors = [], sent = [], turns = [], requests = [];
  let transport;
  let api;
  const dial = (url, opts) => {
    if (options.dial) return options.dial(url, opts);
    const socket = new FixtureSocket(url, opts, (body, ws) => {
      sent.push(body);
      options.send?.(body, ws);
    });
    sockets.push(socket);
    return socket;
  };
  const extension = pi => { transport = registerTransport(pi, dial); };
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPromptOverride: () => "Answer the user.",
    additionalExtensionPaths: options.paths,
    extensionFactories: [
      ...(options.first ?? []), ...(options.disabled ? [] : [extension]), ...(options.last ?? []),
      pi => {
        api = pi;
        pi.on("provider_stream_event", ({ data }) => { events.push(data); });
        pi.on("turn_end", event => { turns.push(event); });
      },
    ],
  });
  await loader.reload();
  for (const [name, value] of Object.entries(options.flags ?? {})) {
    loader.getExtensions().runtime.flagValues.set(name, value);
  }
  const { session, extensionsResult } = await createAgentSession({
    cwd: dir, agentDir: dir, model, modelRuntime: runtime, sessionManager: manager, settingsManager,
    resourceLoader: loader, thinkingLevel: options.thinking ?? "medium", tools: options.tools ?? [],
  });
  assert.deepEqual(extensionsResult.errors, []);
  await session.bindExtensions({ mode: options.mode ?? "print", onError: e => errors.push(e), ...options.bindings });
  if (!options.noMock) {
    t.mock.method(globalThis, "fetch", async (url, init) => {
      requests.push({ url: String(url), init });
      if (options.http) return options.http(url, init);
      throw new Error("Unplanned HTTP request");
    });
    t.mock.method(globalThis, "WebSocket", function () { throw new Error("Unplanned WebSocket"); });
  }
  t.after(async () => {
    if (!session.extensionRunner.runtime?.invalidated) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
    session.dispose();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  return {
    session, manager, model, runtime, events, errors, requests, sockets, sent, turns, credentials, loader,
    get api() { return api; }, get transport() { return transport; },
    history: () => manager.getBranch().filter(e => e.type === "message" && e.message.role !== "system").map(e => e.message),
  };
}
