import { spawnSync } from "node:child_process";

// Inspect the index, including binary blobs, without reading untracked files or
// following symlinks. Do not copy matching lines or local filenames into CI logs.
function git(args, allowed = [0]) {
  const result = spawnSync("git", args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 30_000 });
  if (!allowed.includes(result.status)) throw new Error(`Could not check the Git index (${args[0]})`);
  return result.stdout.split("\0").filter(Boolean);
}

const captures = /(?:^|\/)(?:\.lavish|\.pi\/agent\/sessions)(?:\/|$)|\.(?:har|cast|jsonl)$/i;
const paths = [
  String.raw`/(Users|home)/[[:alnum:]_.-]+(/|$)`,
  String.raw`[[:alpha:]]:\\+Users\\+[^\\]+\\`,
  String.raw`--(Users|home)-[[:alnum:]_.-]+--`,
  String.raw`/(private/)?var/folders/[[:alnum:]_-]+/`,
];
const files = git(["ls-files", "--cached", "-z"]).filter(path => captures.test(path));
const matches = git(["grep", "--cached", "-alzE", "-e", paths.join("|"), "--"], [0, 1]);
if (files.length || matches.length) {
  console.error(`Privacy check: ${files.length} local capture(s), ${matches.length} file(s) with machine paths.`);
  console.error("Inspect the staged files locally. Replace personal paths with placeholders or synthetic fixtures.");
  if (process.argv.includes("--list")) {
    for (const path of new Set([...files, ...matches])) console.error(JSON.stringify(path));
  }
  process.exitCode = 1;
}
