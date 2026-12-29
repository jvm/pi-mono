import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("privacy gate checks staged text, binaries and captures without printing private content", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "privacy-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../scripts/check-privacy.mjs", import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const run = (command, ...args) => spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 10_000 });
  const git = (...args) => {
    const result = run("git", ...args);
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "--quiet");
  await writeFile(join(cwd, "guide.md"), "Use ~/project or /path/to/project");
  git("add", "-f", "guide.md");
  const owner = "fixture-account";
  const cases = [
    ["native.node", `\0binary\0/Users/${owner}/build/object.o`],
    ["note.md", `/home/${owner}/project`],
    ["plan.md", `--Users-${owner}-project--`],
    ["windows.txt", ["C:", "Users", owner, "project"].join("\\")],
    [`${owner}.jsonl`, "fixture"],
  ];
  for (const [file, value] of cases) await writeFile(join(cwd, file), value);
  const clean = run(process.execPath, script);
  assert.equal(clean.status, 0, clean.stderr);
  git("add", "-f", ".");
  await writeFile(join(cwd, "note.md"), "not staged");
  const blocked = run(process.execPath, script);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /1 local capture.*4 file/);
  assert.ok(!(blocked.stdout + blocked.stderr).includes(owner));
});
