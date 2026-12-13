import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadDcgBridgeConfig } from "../src/config.ts";
import { DcgClient, executeProcess } from "../src/dcg-client.ts";
import { DcgRecovery } from "../src/recovery.ts";
import { PolicyBusyError, preparePolicy, setAsk } from "../src/user-policy.ts";

const rule = "core.git:reset-hard";
const signal = new AbortController().signal;
const config = loadDcgBridgeConfig({});
const ticket = { command: "printf 'a  b'", cwd: "/project/sub", code: "012345", hash: "a".repeat(64), rule };

function fakeDcg() {
  const expires_at = new Date(Date.now() + 60_000).toISOString();
  const entry = { short_code: ticket.code, full_hash: ticket.hash, cwd: ticket.cwd, source: "Pack", expires_at };
  const entries = [entry];
  const active = [];
  const committed = {};
  const preview = { status: "ok", code: ticket.code, single_use: true, force: false, expires_at,
    scope_kind: "project", scope_path: "/project", command: ticket.command, cwd: ticket.cwd };
  const requests = [];
  const recovery = new DcgRecovery(config, {}, async request => {
    requests.push(request);
    const dry_run = request.args.includes("--dry-run");
    const data = request.args[1] === "list" ? { status: "ok", pending: { entries }, allow_once: { entries: active } }
      : { dry_run, ...preview, ...(!dry_run && committed) };
    return { exitCode: 0, stdout: JSON.stringify(data), stderr: "" };
  });
  return { recovery, entry, entries, active, preview, committed, requests };
}

test("a one-time grant is previewed, rechecked and redeemed by exact ticket without a shell", async () => {
  const { recovery, requests, entries, entry } = fakeDcg();
  entries.push({ ...entry });
  const change = await recovery.prepare("once", ticket, signal);
  assert.match(change.notice, /project:\n"\/project".*[\s\S]*Any session/);
  assert.doesNotMatch(change.notice, /012345|aaaaaa/);
  assert.ok(requests.every(r => !r.args.includes("--yes")));
  await change.apply();
  const redeem = requests.filter(r => r.args.includes("--yes"));
  assert.equal(redeem.length, 1);
  assert.deepEqual(redeem[0].args, [
    "allow-once", ticket.code, "--hash", ticket.hash, "--single-use", "--json", "--show-raw", "--yes",
  ]);
  for (const request of requests) {
    assert.equal(request.command, "dcg");
    assert.equal(request.cwd, ticket.cwd);
    assert.equal(request.env.DCG_NO_SELF_HEAL, "1");
    assert.equal(request.input, undefined);
    assert.ok(!request.args.includes(ticket.command));
    assert.ok(!request.args.includes("--force"));
  }
});

test("never redeem a stale, ambiguous, forced, mismatched or broader grant", async () => {
  for (const change of [
    f => { f.entry.full_hash = "b".repeat(64); },
    f => { f.entry.source = "ConfigOverride"; },
    f => { f.active.push({ source_full_hash: ticket.hash }); },
    f => { f.entries.push({ ...f.entry, full_hash: "b".repeat(64) }); },
    f => { f.entry.expires_at = "2001-01-01"; },
    f => { f.preview.expires_at = "invalid"; },
    f => { f.preview.single_use = false; },
    f => { f.preview.force = true; },
    f => { f.preview.command = "printf 'a b'"; },
    f => { f.preview.cwd = "/project"; },
    f => { f.preview.scope_path = "/"; },
  ]) {
    const f = fakeDcg();
    const grant = await f.recovery.prepare("once", ticket, signal);
    change(f);
    await assert.rejects(grant.apply());
    assert.ok(!f.requests.some(r => r.args.includes("--yes")));
  }
  const { recovery, requests } = fakeDcg();
  await assert.rejects(recovery.prepare("once", { ...ticket, code: "--force" }, signal));
  await assert.rejects(recovery.prepare("policy", { ...ticket, rule: "not-a-rule" }, signal));
  assert.equal(requests.length, 0);
});

test("scope change at commit revokes only the new grant by full hash", async () => {
  const { recovery, committed, requests } = fakeDcg();
  const change = await recovery.prepare("once", ticket, signal);
  committed.scope_path = "/";
  await assert.rejects(change.apply(), /scope changed/);
  assert.ok(requests.at(-2).args.includes("--yes"));
  assert.deepEqual(requests.at(-1).args, ["allow-once", "revoke", ticket.hash, "--yes", "--json"]);
});

test("one TOML key changes; comments, other rules, CRLF and unrelated tables stay intact", () => {
  const original = `# header\r\n[policy.rules] # local\r\n"core.git:other" = "deny" # keep\r\n"coreXgit:reset-hard" = "deny"\r\n`;
  const insert = setAsk(original, rule);
  assert.equal(insert, original.replace('"core.git:other"', `"${rule}" = "ask"\r\n"core.git:other"`));
  assert.equal(setAsk(original + `'${rule}' = 'deny' # mine\r\n`, rule),
    original + `'${rule}' = "ask" # mine\r\n`);
  assert.throws(() => setAsk(insert, rule));
  assert.throws(() => setAsk("", 'x:y"\n[other]'));
  assert.throws(() => setAsk(`bad = """\n[policy.rules]\n"""`, rule));
  assert.throws(() => setAsk(`not-valid = [`, rule));
  assert.throws(() => setAsk(`[other]\n"${rule}"="deny"\n[policy.rules]\n"${rule}"="deny"`, rule));
});

async function profile(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "pi-dcg-test-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "repo");
  await mkdir(join(cwd, ".git"), { recursive: true });
  const env = {
    HOME: home, PATH: process.env.PATH, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"),
  };
  const target = join(env.XDG_CONFIG_HOME, "dcg/config.toml");
  const source = join(env.XDG_DATA_HOME, "chezmoi/dot_config/dcg/config.toml");
  return { env, target, source, cwd };
}

test("policy change rejects drift, symlinks, invalid validation and explicit configs", async t => {
  const { env, target, source } = await profile(t);
  await mkdir(dirname(target), { recursive: true });
  await mkdir(dirname(source), { recursive: true });
  await writeFile(target, "# original");
  const config = async path => ({
    config_sources: [{ level: path ? "explicit" : "user", authority: "full", status: "loaded", path: path ?? target }],
    policy: { rules: { [rule]: "ask" } }, warnings: [],
  });
  const unmanaged = async () => "{}";
  const change = await preparePolicy(rule, env, config, unmanaged, signal);
  await writeFile(target, "# new");
  await assert.rejects(change.apply());
  const invalid = await preparePolicy(rule, env, async path => config(path && "wrong"), unmanaged, signal);
  await assert.rejects(invalid.apply());
  assert.equal(await readFile(target, "utf8"), "# new");
  assert.deepEqual(await readdir(dirname(target)), ["config.toml"]);
  await assert.rejects(preparePolicy(rule, { ...env, DCG_CONFIG: target }, config, unmanaged, signal));
  const managed = async () => JSON.stringify({ file: { absolute: target, sourceAbsolute: source } });
  await symlink(target, source);
  await assert.rejects(preparePolicy(rule, env, config, managed, signal));
  await link(target, join(dirname(target), "other"));
  await assert.rejects(preparePolicy(rule, env, config, unmanaged, signal));
});

test("an interrupted or concurrent save cannot be overwritten by a second policy edit", async t => {
  const { env, target } = await profile(t);
  await mkdir(dirname(target), { recursive: true });
  const config = async () => ({
    config_sources: [{ level: "user", authority: "full", status: "missing", path: target }],
    policy: { rules: {} }, warnings: [],
  });
  const change = await preparePolicy(rule, env, config, async () => "{}", signal);
  const stage = join(dirname(target), ".pi-dcg-update.toml");
  await writeFile(stage, "# other session");
  await assert.rejects(change.apply(), PolicyBusyError);
  assert.equal(await readFile(stage, "utf8"), "# other session");
  assert.deepEqual(await readdir(dirname(target)), [".pi-dcg-update.toml"]);
});

test("a stage swapped during the final inspection is neither published nor deleted", async t => {
  const { env, target } = await profile(t);
  const stage = join(dirname(target), ".pi-dcg-update.toml");
  let validated = false;
  const config = async path => {
    if (path) validated = true;
    else if (validated) {
      await rename(stage, `${stage}.bak`);
      await writeFile(stage, "# replacement");
    }
    return {
      config_sources: [{ level: path ? "explicit" : "user", authority: "full",
        status: path ? "loaded" : "missing", path: path ?? target }],
      policy: { rules: { [rule]: "ask" } }, warnings: [],
    };
  };
  const change = await preparePolicy(rule, env, config, async () => "{}", signal);
  await assert.rejects(change.apply());
  assert.equal(await readFile(stage, "utf8"), "# replacement");
  await assert.rejects(readFile(target), { code: "ENOENT" });
});

// Only pass the fixture text as hook input. Never run it, even in the temporary repo.
for (const managed of [false, true]) {
  test(`installed DCG: deny → one use → deny → ask twice (${managed ? "chezmoi" : "new file"})`, async t => {
    const { env, cwd, source, target } = await profile(t);
    const client = new DcgClient(config, executeProcess, env);
    try {
      const { version } = await client.probe(cwd);
      if (version !== "0.18.1") return t.skip("Requires the DCG 0.18.1 CLI contract");
      if (managed) await executeProcess({ ...config, command: "chezmoi", args: ["--version"], cwd, env });
    } catch (error) {
      if (error.errno === "ENOENT") return t.skip("Optional local CLI not installed");
      throw error;
    }
    if (managed) {
      for (const path of [source, target]) {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "# local policy\n");
      }
    }
    const command = "git reset --hard HEAD~1";
    const check = () => client.check(command, cwd);
    const blocked = await check();
    assert.equal(blocked.decision, "deny");
    const block = { cwd, command, rule: blocked.hook.ruleId,
      hash: blocked.hook.allowOnceFullHash, code: blocked.hook.allowOnceCode };
    const recovery = new DcgRecovery(config, env);
    assert.equal((await check()).decision, "deny", "duplicate denials must remain recoverable");
    const one = await recovery.prepare("once", block, signal);
    assert.match(one.notice, /project/);
    await one.apply();
    assert.equal((await check()).decision, "allow");
    assert.equal((await check()).decision, "deny");
    const policy = await recovery.prepare("policy", block, signal);
    assert.match(policy.notice, /all projects and DCG clients/);
    assert.match(policy.notice, managed ? /chezmoi source/ : /User file/);
    await policy.apply();
    if (managed) assert.equal(await readFile(target, "utf8"), await readFile(source, "utf8"));
    assert.equal((await check()).decision, "ask");
    assert.equal((await check()).decision, "ask");
  });
}
