import assert from "node:assert/strict";
import test from "node:test";
import { OpenAIWindow } from "../src/persistence/backends/openai.ts";
import { marker, restore } from "../src/persistence/checkpoints.ts";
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
  const now = new Date().toISOString();
  const output = [deadline, { type: "current_time_reminder", current_time: now }, reasoning, { type: "clock_call", call_id: "c" },
    { type: "clock_call_output", call_id: "c", output: now }, message, call(1), call(2)];
  assert.ok(w.capture(output));
  assert.doesNotMatch(JSON.stringify(w.latest), /fixture|commentary/);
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
    [deadline, { type: "clock_call", call_id: "c" }, call(1)],
    [deadline, { ...call(1), id: "x".repeat(257) }]]) {
    assert.equal(new OpenAIWindow().capture(output), false);
  }
});

test("only complete compacted prefixes may be replaced by their original deadline", () => {
  const w = new OpenAIWindow();
  assert.ok(w.capture([deadline, call(1), call(2)]));
  assert.ok(w.capture([call(3)]));
  const input = [{ role: "user", content: "summary" }, call(3), result(3)];
  const results = { saved: new Set(["call_1", "call_2", "call_3"]), compacted: new Set(["call_1"]) };
  assert.equal(w.request({}, input, results), undefined);
  results.compacted.add("call_2");
  assert.deepEqual(w.request({}, input, results).input, [deadline, ...input]);
  assert.equal(w.request({}, [result(2), ...input], results), undefined);
  assert.equal(w.request({}, [...input, { role: "assistant", content: "done" }], results), undefined);
  assert.equal(w.request({}, [...input, result(3)], results), undefined);
});

test("checkpoints revalidate fields, goal, deadline, sequence, legacy markers and pending renewals", () => {
  const goal = { goalId: "a", deadline: deadline.deadline };
  const entry = data => ({ type: "custom", customType: marker, data: { ...goal, ...data } });
  const start = entry({ kind: "start" });
  const step = entry({ kind: "step", index: 1, items: [{ ...deadline, content: "private" }, { ...call(1), arguments: "private" }] });
  const window = restore([start, step], goal).window;
  assert.deepEqual(window.latest, [deadline, call(1)]);
  for (const branch of [[entry({})], [start], [step], [start, step, step], [start, step, entry({ kind: "closed" })],
    [start, step, entry({ kind: "renew", previousDeadline: goal.deadline })],
    [start, entry({ kind: "step", index: 1, items: [{ ...deadline, deadline: "invalid" }, call(1)] })]]) {
    assert.deepEqual(restore(branch, goal), { used: true, exhausted: false, window: undefined });
  }
  for (const patch of [{ deadline: "different" }, { goalId: "other" }]) {
    assert.equal(restore([start, step], { ...goal, ...patch }).used, false);
  }
  const renewed = { ...goal, deadline: new Date(Date.now() + 7200000).toISOString() };
  const pending = [start, step, { type: "custom", customType: "pi-goal", data: {
    goalId: goal.goalId, kind: "status", meta: { source: "command:/goal renew", deadline: renewed.deadline },
  } }, entry({ ...renewed, kind: "renew", previousDeadline: goal.deadline })];
  assert.ok(restore(pending, renewed).window.pendingRenewal);
  assert.equal(restore([...pending, entry({ ...renewed, kind: "sent" })], renewed).window, undefined);
});
