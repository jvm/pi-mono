import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { initializeLedger, reserveRequest, readEvents, summarizeUsage } from "./live-experiments/support.mjs";
import { trial } from "./live-experiments/paired.mjs";

const checkpoint = { type: "compaction", id: "cmp_test", encrypted_content: "synthetic" };
const verify = { type: "function_call", name: "verify_batch", call_id: "call_test", arguments: "{}" };
const batch = { output: [], facts: ["start", "middle", "end"] };

for (const [failure, mode, action] of [
  ["missing checkpoint", "auto", [verify]],
  ["blank checkpoint", "auto", [{ ...checkpoint, encrypted_content: " " }, verify]],
  ["missing tool", "auto", [checkpoint]],
  ["wrong tool", "v2", [{ ...verify, name: "load_batch" }]],
  ["missing call ID", "v2", [{ ...verify, call_id: "" }]],
  ["unexpected arguments", "v2", [{ ...verify, arguments: '{"extra":true}' }]],
]) {
  test(`paired comparison stops before another request on ${failure}`, async () => {
    const phases = [];
    await assert.rejects(trial(0, mode, batch, async (_id, _input, phase) => {
      phases.push(phase);
      return phase === "compact" ? [checkpoint] : action;
    }), /stopped/);
    assert.deepEqual(phases, mode === "auto" ? ["act"] : ["compact", "act"]);
  });
}

test("paired comparison stops on an unfinished trigger or a missing final answer", async () => {
  const phases = [];
  await assert.rejects(trial(0, "v2", batch, async (_id, _input, phase) => {
    phases.push(phase);
    return [{ ...checkpoint, status: "in_progress" }];
  }), /stopped/);
  assert.deepEqual(phases, ["compact"]);
  await assert.rejects(trial(0, "auto", batch, async (_id, _input, phase) =>
    phase === "act" ? [checkpoint, verify] : []), /stopped/);
});

for (const mode of ["auto", "v2"]) {
  test(`paired comparison completes the ${mode} workflow with one verification`, async () => {
    const phases = [];
    await trial(0, mode, batch, async (_id, input, phase) => {
      phases.push(phase);
      if (phase === "compact") return [checkpoint];
      if (phase === "act") return mode === "auto" ? [checkpoint, verify] : [verify];
      assert.deepEqual(input.at(-1), { type: "function_call_output", call_id: verify.call_id, output: "V74821" });
      return [{ type: "message", content: [{ text: "start middle end V74821" }] }];
    });
    assert.deepEqual(phases, mode === "auto" ? ["act", "answer"] : ["compact", "act", "answer"]);
  });
}

test("paired comparison refuses missing consent or a different request allowance", async () => {
  const script = fileURLToPath(new URL("./live-experiments/paired.mjs", import.meta.url));
  for (const [consent, limit] of [["", "36"], ["1", "72"]]) {
    const env = { PI_LIVE_COMPACTION: consent, PI_COMPACTION_APPROVED_REQUESTS: limit };
    await assert.rejects(promisify(execFile)(process.execPath, [script, "/tmp/pi-pair-abcdefgh"],
      { env, timeout: 15000, maxBuffer: 16384 }), error => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { stopped: true, stage: "setup", count: 0 });
      return true;
    });
  }
});

for (const missing of ["PI_COMPACTION_HOST_ENTRY", "PI_COMPACTION_LEDGER"]) {
  test(`cache controls reject missing ${missing} before host import or request reservation`, async () => {
    const env = { ...process.env, PI_LIVE_COMPACTION: "1",
      PI_COMPACTION_HOST_ENTRY: join(tmpdir(), "pi-missing-experiment-host.mjs"),
      PI_COMPACTION_LEDGER: join(tmpdir(), "pi-unused-experiment-ledger.json") };
    delete env[missing];
    await assert.rejects(promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("./live-experiments/cache-control.mjs", import.meta.url)),
    ], { env, timeout: 10000, maxBuffer: 16384 }), error => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Set PI_COMPACTION_HOST_ENTRY and PI_COMPACTION_LEDGER/);
      assert.doesNotMatch(error.stderr, /ERR_MODULE_NOT_FOUND|Raw error withheld/);
      return true;
    });
  });
}

test("live experiment allowance is explicit, persistent, bounded and never overwritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-experiment-budget-test-"));
  const path = join(dir, "ledger.json");
  const oldConsent = process.env.PI_LIVE_COMPACTION;
  const oldLimit = process.env.PI_COMPACTION_APPROVED_REQUESTS;
  try {
    delete process.env.PI_LIVE_COMPACTION;
    await assert.rejects(initializeLedger(path), /Explicit live consent/);
    process.env.PI_LIVE_COMPACTION = "1";
    process.env.PI_COMPACTION_APPROVED_REQUESTS = "72";
    await initializeLedger(path);
    await assert.rejects(initializeLedger(path), { code: "EEXIST" });
    await assert.rejects(reserveRequest(path, 6 * 1024 * 1024 + 1), /input ceiling/);
    assert.equal(await reserveRequest(path, 10), 1);
    for (let i = 1; i < 72; i++) await reserveRequest(path, 10);
    await assert.rejects(reserveRequest(path, 10), /request ceiling/);
    const ledger = JSON.parse(await readFile(path, "utf8"));
    assert.equal(ledger.requests, 72);
    assert.equal(ledger.bytes, 720);
  } finally {
    if (oldConsent === undefined) delete process.env.PI_LIVE_COMPACTION;
    else process.env.PI_LIVE_COMPACTION = oldConsent;
    if (oldLimit === undefined) delete process.env.PI_COMPACTION_APPROVED_REQUESTS;
    else process.env.PI_COMPACTION_APPROVED_REQUESTS = oldLimit;
    await rm(dir, { recursive: true, force: true });
  }
});

test("experiment stream parser requires completed ordered output and counts cache tokens", async () => {
  const events = [
    { type: "response.output_item.done", output_index: 0, item: { type: "compaction", id: "cmp_fixture", encrypted_content: "synthetic" } },
    { type: "response.completed", response: { id: "resp_fixture", status: "completed", output: [],
      usage: { input_tokens: 2000, output_tokens: 30, input_tokens_details: { cached_tokens: 1500, cache_write_tokens: 200 } } } },
  ];
  const sse = data => new Response(data.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
  const result = await readEvents(sse(events));
  assert.equal(result.output[0].type, "compaction");
  assert.deepEqual(result.usage, { input: 2000, output: 30, cached: 1500, written: 200, reasoning: 0 });
  await assert.rejects(readEvents(sse(events.slice(0, 1))), /Incomplete stream/);
  await assert.rejects(readEvents(sse([{ ...events[0], output_index: 1 }, events[1]])), /contiguous/);
  assert.equal(summarizeUsage(undefined).cached, 0);
});
