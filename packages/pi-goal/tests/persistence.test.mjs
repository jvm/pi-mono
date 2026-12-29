import assert from "node:assert/strict";
import test from "node:test";
import { OpenAIWindow } from "../src/persistence/backends/openai.ts";
import { resolveBackend } from "../src/persistence/resolver.ts";

const model = { provider: "openai", api: "openai-responses", id: "gpt-6.3-astra", baseUrl: "https://api.openai.com/v1" };
const deadline = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 60000).toISOString() };
const call = n => ({ type: "function_call", call_id: `call_${n}`, id: `fc_${n}` });
const result = n => ({ type: "function_call_output", call_id: `call_${n}`, output: "ok" });

test("resolve verified routes only, without resolving keys", () => {
  const registry = { getProviderAuthStatus: () => ({ configured: true, source: "stored" }), isUsingOAuth: () => false };
  assert.equal(resolveBackend({ model, modelRegistry: registry }), "openai");
  assert.equal(resolveBackend({ model, modelRegistry: { ...registry, isUsingOAuth: () => true } }), "codex");
  for (const patch of [{ baseUrl: model.baseUrl + ".proxy" }, { id: "gpt-6-astra" }, { api: "other" }, { provider: "alias" }]) {
    assert.equal(resolveBackend({ model: { ...model, ...patch }, modelRegistry: registry }), "client");
  }
  for (const source of ["runtime", "models_json_command", "unknown"]) {
    assert.equal(resolveBackend({ model, modelRegistry: { ...registry, getProviderAuthStatus: () => ({ configured: true, source }) } }), "client");
  }
});

test("ordered replay preserves hosted clocks, phases, reasoning, parallel results and an explicit renewal", () => {
  const w = new OpenAIWindow();
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "fixture" };
  const message = { type: "message", id: "msg_1", phase: "commentary" };
  const output = [deadline, { type: "current_time_reminder" }, reasoning, { type: "clock_call", call_id: "c" },
    { type: "clock_call_output", call_id: "c" }, message, call(1), call(2)];
  assert.ok(w.capture(output));
  const input = [reasoning, message, call(1), call(2), result(2), result(1)];
  assert.deepEqual(w.request({}, input).input, [...output, result(2), result(1)]);
  assert.equal(w.request({}, input.slice(1)), undefined);
  assert.equal(w.request({}, input.slice(0, -1)), undefined);
  assert.ok(w.renew());
  const updated = { ...deadline, reason: "updated", deadline: new Date(Date.now() + 120000).toISOString() };
  const update = w.request({}, input).input.at(-1);
  assert.equal(update.type, "configuration_update");
  assert.ok(w.capture([updated, call(3)]));
  const replay = w.request({}, [...input, call(3), result(3)]);
  assert.deepEqual(replay.input, [...output, result(2), result(1), update, updated, call(3), result(3)]);
  assert.equal(w.capture([{ ...deadline, reason: "turn_start" }, call(4)]), false);
});

test("incomplete or oversized output is not reusable", () => {
  for (const output of [[], [call(1)], [deadline, { type: "unknown" }, call(1)],
    [deadline, { ...call(1), arguments: "x".repeat(4194304) }]]) {
    assert.equal(new OpenAIWindow().capture(output), false);
  }
});
