import { constants, linkSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { DcgProcessError } from "./dcg-client.js";
import { displayLiteral } from "./protocol.js";
import type { Change } from "./recovery.js";

export class PolicyBusyError extends Error {}

export function validRule(rule?: string): rule is string {
  return !!rule && rule.length <= 160 && /^\w[\w.-]*:\w[\w.-]*$/.test(rule);
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error("Cannot safely update DCG user policy");
}

// Edit only an ordinary table or assignment. Reparse and compare the *entire*
// document so a lookalike inside another table or multiline string cannot win.
export function setAsk(text: string, rule: string): string {
  check(validRule(rule));
  const expected = parse(text);
  const policy = expected.policy ??= Object.create(null);
  check(typeof policy === "object" && !Array.isArray(policy) && !(policy instanceof Date));
  const rules = policy.rules ??= Object.create(null);
  check(typeof rules === "object" && !Array.isArray(rules) && !(rules instanceof Date));
  const previous = rules[rule];
  check(previous === undefined || previous === "deny");
  rules[rule] = "ask";

  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const header = /^\[policy\.rules\][ \t]*(?:#[^\r\n]*)?$/m;
  const assignment = `"${rule}" = "ask"`;
  let edited: string;
  if (previous) {
    const deny = /^([ \t]*["']([\w.:-]+)["'][ \t]*=[ \t]*)["']deny["']/gm;
    edited = text.replace(deny, (line, prefix, key) => key === rule ? `${prefix}"ask"` : line);
  } else if (header.test(text)) {
    edited = text.replace(header, line => line + newline + assignment);
  } else {
    edited = (text ? text + newline : "") + `[policy.rules]${newline}${assignment}${newline}`;
  }
  check(isDeepStrictEqual(parse(edited), expected));
  return edited;
}

interface PolicyConfig {
  config_sources: { level: string; path: string; status: string; authority: string }[];
  policy: { rules: Record<string, string> };
  warnings: unknown[];
}

async function snapshot(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    const stat = await file.stat();
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 256 * 1024 && stat.uid === process.getuid?.());
    check(await realpath(path) === path);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(stat.size + 1));
    check(bytesRead === stat.size);
    const bytes = buffer.subarray(0, bytesRead);
    const text = bytes.toString("utf8");
    check(Buffer.from(text).equals(bytes));
    return { text, mode: stat.mode & 0o777, dev: stat.dev, ino: stat.ino };
  } finally {
    await file.close();
  }
}

const chezFlags = ["--no-tty", "--refresh-externals=never"];

async function managedSource(target: string, chez: (args: string[]) => Promise<string>, dataHome: string) {
  let output;
  try {
    output = await chez(["managed", "--path-style", "all", ...chezFlags, "--", target]);
  } catch (error) {
    if (error instanceof DcgProcessError && error.errno === "ENOENT") {
      // Do not mistake a missing executable on this PATH for an unmanaged file.
      const source = await lstat(join(dataHome, "chezmoi")).catch((failure: NodeJS.ErrnoException) => {
        if (failure.code !== "ENOENT") throw failure;
      });
      check(!source);
      return;
    }
    throw error;
  }
  const entries = JSON.parse(output);
  check(entries && typeof entries === "object" && !Array.isArray(entries));
  const values = Object.values<{ absolute: string; sourceAbsolute: string }>(entries);
  if (!values.length) return;
  const [{ absolute, sourceAbsolute }] = values;
  check(values.length === 1 && absolute === target && isAbsolute(sourceAbsolute) &&
    sourceAbsolute !== target && /^(?:private_)?config\.toml$/.test(basename(sourceAbsolute)));
  return sourceAbsolute;
}

export async function preparePolicy(
  rule: string, env: NodeJS.ProcessEnv, config: (path?: string) => Promise<PolicyConfig>,
  chez: (args: string[]) => Promise<string>, signal: AbortSignal,
): Promise<Change> {
  check(env.HOME && isAbsolute(env.HOME) && !env.DCG_CONFIG);
  const roots = [env.XDG_CONFIG_HOME, join(env.HOME, ".config")];
  const dataHome = env.XDG_DATA_HOME || join(env.HOME, ".local/share");
  const inspect = async () => {
    const current = await config();
    check(current.warnings.length === 0 && !current.config_sources.some(s => s.level === "explicit"));
    const users = current.config_sources.filter(s => s.level === "user");
    const user = users.find(s => s.status === "loaded") ?? users[0];
    check(user?.authority === "full" && ["missing", "loaded"].includes(user.status) &&
      roots.some(root => root && isAbsolute(root) && join(root, "dcg", "config.toml") === user.path));
    const target = user.path;
    const source = await managedSource(target, chez, dataHome);
    const live = await snapshot(target);
    check(!!live === (user.status === "loaded"));
    const original = source ? await snapshot(source) : live;
    if (source) check(original && original.text === live?.text);
    return { target, source, live, original };
  };
  const before = await inspect();
  const { target, source, original } = before;
  const destination = source ?? target;
  const edited = setAsk(original?.text ?? "", rule);

  return {
    notice: `Rule: ${rule}\nAll matching commands, all projects and DCG clients using your user policy. ` +
      `Replaces blocking with a prompt where supported. Nothing runs now.\n${source ? "chezmoi source" : "User file"}:\n` +
      displayLiteral(destination),
    async apply() {
      signal.throwIfAborted();
      const directory = dirname(destination);
      if (!original) await mkdir(directory, { recursive: true, mode: 0o700 });
      check(await realpath(directory) === directory);
      // Serialize bridge writers across sessions. A concurrent editor still
      // requires a fresh snapshot after DCG has validated the staged file.
      const stage = join(directory, ".pi-dcg-update.toml");
      const file = await open(stage, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EEXIST") throw new PolicyBusyError();
        throw error;
      });
      let replaced = false;
      try {
        await file.writeFile(edited);
        await file.sync();
        const candidate = await config(stage);
        check(candidate.config_sources.some(s => s.level === "explicit" && s.path === stage && s.status === "loaded") &&
          candidate.warnings.length === 0 && candidate.policy.rules[rule] === "ask");
        if (original) await file.chmod(original.mode);
        const { dev, ino, ctimeMs } = await file.stat();
        const staged = await snapshot(stage);
        check(staged?.text === edited && staged.dev === dev && staged.ino === ino);
        // Do not yield between the final destination check and publication.
        check(isDeepStrictEqual(before, await inspect()));
        signal.throwIfAborted();
        const current = lstatSync(stage);
        check(current.dev === dev && current.ino === ino && current.ctimeMs === ctimeMs);
        if (original) {
          renameSync(stage, destination);
        } else {
          // Unlike rename, link cannot overwrite a concurrently created policy.
          linkSync(stage, destination);
          unlinkSync(stage);
        }
        replaced = true;
        if (source) await chez(["apply", ...chezFlags, "--include=files", "--", target]);
        check((await snapshot(target))?.text === edited && (await config()).policy.rules[rule] === "ask");
      } finally {
        try {
          if (!replaced) {
            const { dev, ino } = await file.stat();
            const current = lstatSync(stage, { throwIfNoEntry: false });
            if (current?.dev === dev && current.ino === ino) unlinkSync(stage);
          }
        } finally {
          await file.close();
        }
      }
    },
  };
}
