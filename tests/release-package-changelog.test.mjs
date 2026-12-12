import assert from "node:assert/strict";
import test from "node:test";
import { prepareChangelogRelease } from "../.pi/extensions/release-package/changelog.ts";
import { executePlan, registerReleaseCommand } from "../.pi/extensions/release-package/index.ts";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getKeybindings } from "@earendil-works/pi-tui";

for (const edited of [false, true]) {
  test(`release command handles Escape during validation (later edit: ${edited})`, async t => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-release-"));
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const dir = join(cwd, "packages/pi-fixture");
    const manifest = join(dir, "package.json");
    const original = JSON.stringify({ name: "pi-fixture", version: "1.0.0" });
    await mkdir(dir, { recursive: true });
    await writeFile(manifest, original);
    await writeFile(join(dir, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n");
    execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd });
    execFileSync("git", ["add", "packages"], { cwd });
    const calls = [];
    const notices = [];
    const check = Promise.withResolvers();
    let handler;
    registerReleaseCommand({ registerCommand(_, command) { handler = command.handler; } }, cwd, async command => {
      calls.push(command);
      await check.promise;
    });
    await handler("pi-fixture", { ui: {
      notify: message => notices.push(message),
      confirm: async () => true,
      custom: async factory => {
        const done = Promise.withResolvers();
        const component = factory({ requestRender() {} }, { fg: (_, text) => text }, getKeybindings(), done.resolve);
        try {
          assert.match(await readFile(manifest, "utf8"), /1\.0\.1/);
          if (edited) await writeFile(manifest, "later edit");
          component.handleInput("\x1b");
          check.resolve();
          return await done.promise;
        } finally { component.dispose(); }
      },
    } });
    assert.deepEqual(calls, ["npm run check --workspace packages/pi-fixture"], notices.join("\n"));
    assert.match(notices.at(-1), /cancelled before staging/);
    assert.equal(await readFile(manifest, "utf8"), edited ? "later edit" : original);
  });
}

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
