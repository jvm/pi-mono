import assert from "node:assert/strict";
import test from "node:test";

import {
  DcgClient,
  executeProcess,
  isRecommendedDcgVersion,
  MINIMUM_RECOMMENDED_DCG_VERSION,
} from "../src/dcg-client.ts";

test("a policy child ignoring TERM cannot outlive timeout cleanup", { skip: process.platform === "win32", timeout: 5000 }, async t => {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: delay } = await import("node:timers/promises");
  const cwd = await mkdtemp(join(tmpdir(), "dcg-timeout-"));
  t.after(() => rm(cwd, { force: true, recursive: true }));
  await assert.rejects(executeProcess({
    command: process.execPath, cwd, env: process.env, timeoutMs: 1000, maxOutputBytes: 1024,
    args: ["-e", `process.on("SIGTERM", () => {}); require("fs").writeFileSync("pid", String(process.pid)); setTimeout(() => {}, 4000)`],
  }), { code: "timed_out" });
  const pid = Number(await readFile(join(cwd, "pid"), "utf8"));
  for (let i = 0; i < 50; i++) {
    try { process.kill(pid, 0); } catch (error) { assert.equal(error.code, "ESRCH"); return; }
    await delay(25);
  }
  assert.fail("policy child still running");
});

function makeConfig(overrides = {}) {
  return {
    binary: "/opt/dcg",
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    onError: "allow",
    guardUserBash: true,
    ...overrides,
  };
}

test("sends a Pi-identified, cwd-aware hook request", async () => {
  let request;
  const executor = async (value) => {
    request = value;
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  const client = new DcgClient(makeConfig(), executor, {
    DCG_PACKS: "database",
    DCG_SELF_HEAL_HOOK: "true",
  });

  assert.deepEqual(await client.check("git status", "/work/project"), { decision: "allow" });
  assert.equal(request.command, "/opt/dcg");
  assert.deepEqual(request.args, []);
  assert.equal(request.cwd, "/work/project");
  assert.equal(request.env.PI_CODING_AGENT, "true");
  assert.equal(request.env.DCG_NO_SELF_HEAL, "1");
  assert.equal(request.env.DCG_NO_COLOR, "1");
  assert.equal(request.env.DCG_PACKS, "database");
  assert.equal(request.env.DCG_SELF_HEAL_HOOK, "true");

  const payload = JSON.parse(request.input);
  assert.deepEqual(payload, {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git status" },
    cwd: "/work/project",
  });
});

test("parses a hook denial from stdout even though hook exit is zero", async () => {
  const executor = async () => ({
    stdout: JSON.stringify({
      hookSpecificOutput: {
        permissionDecision: "deny",
        ruleId: "core.git:reset-hard",
      },
    }),
    stderr: "human warning that must not be parsed",
    exitCode: 0,
  });
  const result = await new DcgClient(makeConfig(), executor).check("git reset --hard", "/work");
  assert.equal(result.decision, "deny");
  assert.equal(result.hook.ruleId, "core.git:reset-hard");
});

test("treats nonzero hook exit as a bridge failure", async () => {
  const executor = async () => ({ stdout: "", stderr: "secret command text", exitCode: 4 });
  await assert.rejects(
    new DcgClient(makeConfig(), executor).check("command", "/work"),
    /exit code 4/,
  );
});

test("probes a bounded version command", async () => {
  let request;
  const executor = async (value) => {
    request = value;
    return { stdout: "dcg v0.6.8\n", stderr: "artwork", exitCode: 0 };
  };
  const client = new DcgClient(makeConfig({ timeoutMs: 9000 }), executor);
  assert.deepEqual(await client.probe("/work"), { version: "0.6.8" });
  assert.deepEqual(request.args, ["--version"]);
  assert.equal(request.timeoutMs, 1500);
});

test("recognizes the recommended dcg version floor", () => {
  assert.equal(MINIMUM_RECOMMENDED_DCG_VERSION, "0.6.8");
  assert.equal(isRecommendedDcgVersion("0.6.7"), false);
  assert.equal(isRecommendedDcgVersion("0.6.8"), true);
  assert.equal(isRecommendedDcgVersion("v0.7.0"), true);
  assert.equal(isRecommendedDcgVersion("unknown"), false);
});
