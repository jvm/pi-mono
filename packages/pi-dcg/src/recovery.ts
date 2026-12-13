import { isAbsolute, relative, resolve, sep } from "node:path";
import type { DcgBridgeConfig } from "./config.js";
import { executeProcess, processEnvironment, type ProcessExecutor } from "./dcg-client.js";
import { preparePolicy, validRule } from "./user-policy.js";
import { displayLiteral } from "./protocol.js";

export interface Block {
  command: string;
  cwd: string;
  rule?: string;
  code?: string;
  hash?: string;
}

export interface Change {
  notice: string;
  apply(): Promise<void>;
}

interface PendingEntry {
  short_code: string;
  full_hash: string;
  cwd: string;
  source: string;
  expires_at: string;
}

export function hasTicket(block: Pick<Block, "code" | "hash">): block is { code: string; hash: string } {
  return /^\d{6}$/.test(block.code ?? "") && /^[a-f0-9]{64}$/.test(block.hash ?? "");
}

// Only the registered, user-initiated slash command has access to these operations.
export class DcgRecovery {
  constructor(
    private readonly config: DcgBridgeConfig,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly execute: ProcessExecutor = executeProcess,
  ) {}

  async prepare(action: "once" | "policy", block: Block, signal: AbortSignal): Promise<Change> {
    const { binary, timeoutMs, maxOutputBytes } = this.config;
    const env = processEnvironment(this.environment);
    const run = async (command: string, args: string[], configFile?: string) => {
      signal.throwIfAborted();
      const result = await this.execute({
        command, args, cwd: block.cwd, timeoutMs, maxOutputBytes, signal,
        env: configFile ? { ...env, DCG_CONFIG: configFile } : env,
      });
      if (result.exitCode !== 0) throw new Error("DCG recovery request failed");
      return result.stdout;
    };
    if (action === "policy" && validRule(block.rule)) {
      const readConfig = async (path?: string) => JSON.parse(await run(binary, ["config", "--format", "json"], path));
      return preparePolicy(block.rule, env, readConfig, args => run("chezmoi", args), signal);
    }
    if (action !== "once" || !hasTicket(block)) throw new Error("Missing DCG ticket");
    const { code, hash, command, cwd } = block;
    const request = async (expected?: { path: string; kind: string }) => {
      const dryRun = !expected;
      // Some DCG versions consult --hash only when the short code collides.
      const list = JSON.parse(await run(binary, ["allow-once", "list", "--json"]));
      // Repeated denials produce duplicate records. Permit identical tickets, not collisions.
      const pending: PendingEntry[] = list.pending.entries;
      const matches = pending.filter(entry => entry.short_code === code);
      if (list.status !== "ok" || !list.allow_once.entries.every((entry: { source_full_hash: string }) =>
        typeof entry.source_full_hash === "string" && entry.source_full_hash !== hash) ||
        !matches.length || !matches.every(entry =>
        entry.full_hash === hash && entry.cwd === cwd && entry.source === "Pack" &&
        Date.parse(entry.expires_at) > Date.now())) {
        throw new Error("No matching pending DCG denial");
      }
      const result = JSON.parse(await run(binary, [
        "allow-once", code, "--hash", hash, "--single-use", "--json", "--show-raw", dryRun ? "--dry-run" : "--yes",
      ]));
      const { scope_path: path, scope_kind: kind } = result;
      // DCG resolves project boundaries again when it writes the grant. It has
      // no expected-scope flag. Undo a changed scope by full hash, never code.
      if (expected && (path !== expected.path || kind !== expected.kind) &&
          result.status === "ok" && result.dry_run === false && result.code === code &&
          result.command === command && result.cwd === cwd) {
        await run(binary, ["allow-once", "revoke", hash, "--yes", "--json"]);
        throw new Error("DCG scope changed during grant");
      }
      if (result.status !== "ok" || result.code !== code || result.dry_run !== dryRun ||
          result.single_use !== true || result.force !== false || result.command !== command || result.cwd !== cwd ||
          !(Date.parse(result.expires_at) > Date.now()) || !isAbsolute(path) || path !== resolve(path) ||
          (kind === "cwd" ? path !== cwd : kind !== "project" || relative(path, cwd).split(sep)[0] === "..")) {
        throw new Error("Unexpected DCG authorization");
      }
      return { path, kind, expiry: new Date(result.expires_at).toISOString() };
    };
    const preview = await request();
    return {
      notice: `Current ${preview.kind === "cwd" ? "directory" : "project"}:\n` +
        `${displayLiteral(preview.path)}\nDCG sets the scope at grant time. Any session can use it once. ` +
        `Nothing runs now.\nExpires around ${preview.expiry}.`,
      async apply() {
        const current = await request();
        if (current.path !== preview.path || current.kind !== preview.kind) throw new Error("DCG scope changed");
        await request(preview);
      },
    };
  }
}
