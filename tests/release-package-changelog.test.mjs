import assert from "node:assert/strict";
import test from "node:test";
import { prepareChangelogRelease } from "../.pi/extensions/release-package/changelog.ts";
import { executePlan } from "../.pi/extensions/release-package/index.ts";

const plan = { checks: [["Check", "check"], ["Test", "test"]], publish: [["Stage", "stage"], ["Push", "push"]] };

for (const cancelAt of ["check", "test"]) {
  test(`cancellation during ${cancelAt} waits for the check and prevents publication`, async () => {
    const stop = new AbortController();
    const step = Promise.withResolvers();
    const started = Promise.withResolvers();
    const calls = [];
    const pending = executePlan(plan, async command => {
      calls.push(command);
      if (command === cancelAt) { started.resolve(); await step.promise; }
    }, stop.signal, () => {});
    await started.promise;
    stop.abort();
    assert.equal(await Promise.race([pending, new Promise(resolve => setImmediate(resolve, "waiting"))]), "waiting");
    step.resolve();
    assert.equal(await pending, "cancelled");
    assert.deepEqual(calls, cancelAt === "check" ? ["check"] : ["check", "test"]);
  });
}

test("release locks cancellation before the first Git operation and surfaces failures", async () => {
  const stop = new AbortController();
  const calls = [];
  let locked = false;
  await assert.rejects(executePlan(plan, async command => {
    calls.push(command);
    if (command === "stage") { assert.ok(locked); stop.abort(); }
    if (command === "push") throw new Error("push failed");
  }, stop.signal, (_, publishing) => { locked = publishing; }), /push failed/);
  assert.deepEqual(calls, ["check", "test", "stage", "push"]);
});

for (const [label, unreleased, release] of [
  ["bracketed", "## [Unreleased]", "## [1.2.3] - 2026-07-17"],
  ["plain", "## Unreleased", "## 1.2.3 - 2026-07-17"],
]) {
  test(`prepares ${label} changelog without moving pending entries`, () => {
    const current = `# Changelog\n\nIntro.\n\n${unreleased}\n\n### Fixed\n\n- Important fix.\n`;
    const next = prepareChangelogRelease(current, "1.2.3", "2026-07-17");

    assert.equal(next, `# Changelog\n\nIntro.\n\n${unreleased}\n\n${release}\n\n### Fixed\n\n- Important fix.\n`);
  });
}

test("does not duplicate an existing release heading", () => {
  const current = "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-07-17\n";
  assert.equal(prepareChangelogRelease(current, "1.2.3", "2026-07-18"), current);
});
