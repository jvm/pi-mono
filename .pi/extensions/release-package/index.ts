import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { prepareChangelogRelease } from "./changelog.js";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import { Loader, Container, Spacer, Text } from "@earendil-works/pi-tui";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type PackageName = string;

interface PackageInfo {
  name: PackageName;
  slug: string;
  dir: string;
  version?: string;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

interface ReleasePlan {
  packageName: PackageName;
  version: string;
  packageDir: string;
  tag: string;
  hasChanges: boolean;
  checks: ReleaseStep[];
  publish: ReleaseStep[];
}

type ReleaseStep = [label: string, command: string];

interface FileSnapshot {
  path: string;
  content?: string;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function discoverPackages(cwd: string): PackageInfo[] {
  const packagesDir = join(cwd, "packages");
  if (!existsSync(packagesDir)) return [];

  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry): PackageInfo[] => {
      const dir = `packages/${entry.name}`;
      const packageJsonPath = join(cwd, dir, "package.json");
      if (!existsSync(packageJsonPath)) return [];

      try {
        const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
          name?: string;
          private?: boolean;
          version?: string;
        };
        if (!packageJson.name || packageJson.private) return [];
        return [{ name: packageJson.name, slug: entry.name, dir, version: packageJson.version }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseArgs(args: string): { packageName: PackageName; version?: string } {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 1 || parts.length > 2) {
    throw new Error("Usage: /release-package <package> [version]");
  }

  const [packageName, version] = parts;
  if (!/^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9-]*$/.test(packageName)) {
    throw new Error(`Invalid package name: ${packageName}`);
  }
  if (version && !isSemver(version)) {
    throw new Error(`Invalid semver version: ${version}`);
  }

  return { packageName, version };
}

function isSemver(value: string): boolean {
  return /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value);
}

function suggestNextPatchVersion(version: string | undefined): string {
  if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`Cannot suggest next version from current version: ${version ?? "<missing>"}`);
  }
  const [major, minor, patch] = version.split(".").map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

function findPackage(cwd: string, packageIdentifier: PackageName): PackageInfo {
  const packages = discoverPackages(cwd);
  const packageInfo = packages.find((pkg) => pkg.name === packageIdentifier || pkg.slug === packageIdentifier);
  if (!packageInfo) {
    const expected = packages.map((pkg) => (pkg.name === pkg.slug ? pkg.name : `${pkg.slug} (${pkg.name})`)).join(", ") || "no publishable packages found";
    throw new Error(`Unknown package: ${packageIdentifier}. Expected one of: ${expected}`);
  }
  return packageInfo;
}

function snapshotFiles(paths: string[]): FileSnapshot[] {
  return paths.map((path) => ({ path, content: existsSync(path) ? readFileSync(path, "utf8") : undefined }));
}

function restoreFiles(snapshots: FileSnapshot[]): void {
  for (const snapshot of snapshots) {
    if (snapshot.content !== undefined) writeFileSync(snapshot.path, snapshot.content);
  }
}

function updateJsonFile(path: string, update: (value: any) => void): void {
  const value = JSON.parse(readFileSync(path, "utf8"));
  update(value);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function prepareSuggestedVersion(cwd: string, packageInfo: PackageInfo, version: string): void {
  const packageJsonPath = join(cwd, packageInfo.dir, "package.json");
  const changelogPath = join(cwd, packageInfo.dir, "CHANGELOG.md");
  const packageLockPath = join(cwd, "package-lock.json");

  updateJsonFile(packageJsonPath, (packageJson) => {
    packageJson.version = version;
  });

  if (existsSync(packageLockPath)) {
    updateJsonFile(packageLockPath, (packageLock) => {
      if (packageLock.packages?.[packageInfo.dir]) packageLock.packages[packageInfo.dir].version = version;
    });
  }

  if (!existsSync(changelogPath)) return;
  const changelog = readFileSync(changelogPath, "utf8");
  const today = new Date().toISOString().slice(0, 10);
  writeFileSync(changelogPath, prepareChangelogRelease(changelog, version, today));
}

async function run(command: string, cwd: string): Promise<CommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: process.env,
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const output = [stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
        reject(new Error(`Command failed with exit code ${code}: ${command}${output ? `\n${output}` : ""}`));
      }
    });
  });
}

async function runQuiet(command: string, cwd: string): Promise<CommandResult> {
  return await new Promise((resolve, reject) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: process.env,
    });

    let stdout = "";
    let stderr = "";

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`Command failed with exit code ${code}: ${command}\n${stderr || stdout}`));
      }
    });
  });
}

function parseGitStatus(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => line.slice(3));
}

function ensureCleanEnoughForPackage(statusPaths: string[], packageDir: string): void {
  const allowed = new Set(["package.json", "package-lock.json"]);
  const unrelated = statusPaths.filter((path) => !path.startsWith(`${packageDir}/`) && !allowed.has(path));
  if (unrelated.length > 0) {
    throw new Error(
      `Working tree has changes outside ${packageDir}:\n${unrelated.map((path) => `- ${path}`).join("\n")}`,
    );
  }
}

async function buildPlan(cwd: string, packageIdentifier: PackageName, version: string): Promise<ReleasePlan> {
  const packageInfo = findPackage(cwd, packageIdentifier);
  const packageName = packageInfo.name;
  const packageDir = packageInfo.dir;
  const packageJsonPath = join(cwd, packageDir, "package.json");
  const changelogPath = join(cwd, packageDir, "CHANGELOG.md");
  const tag = `${packageName}@${version}`;

  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { name?: string; private?: boolean; version?: string };
  if (packageJson.name !== packageName) {
    throw new Error(`Package name mismatch in ${packageJsonPath}: expected ${packageName}, got ${packageJson.name}`);
  }
  if (packageJson.private) {
    throw new Error(`Cannot release private package: ${packageName}`);
  }
  if (packageJson.version !== version) {
    throw new Error(`Version mismatch: ${packageDir}/package.json is ${packageJson.version}, requested ${version}`);
  }

  if (!existsSync(changelogPath)) {
    throw new Error(`Missing changelog: ${changelogPath}`);
  }
  const changelog = readFileSync(changelogPath, "utf8");
  if (!changelog.includes(version)) {
    throw new Error(`CHANGELOG.md does not mention version ${version}`);
  }

  const branch = (await runQuiet("git branch --show-current", cwd)).stdout.trim();
  if (branch !== "main") {
    throw new Error(`Releases must be run from main. Current branch: ${branch || "detached HEAD"}`);
  }

  const existingTag = await runQuiet(`git tag --list ${shellQuote(tag)}`, cwd);
  if (existingTag.stdout.trim()) {
    throw new Error(`Tag already exists: ${tag}`);
  }

  const status = await runQuiet("git status --short", cwd);
  const statusPaths = parseGitStatus(status.stdout);
  ensureCleanEnoughForPackage(statusPaths, packageDir);
  const hasChanges = statusPaths.length > 0;

  const checks: ReleaseStep[] = [
    ["Type checking", `npm run check --workspace ${packageDir}`],
    ["Running tests", `npm test --workspace ${packageDir} --if-present`],
    ["Validating package", `npm run pack:dry-run --workspace ${packageDir}`],
    ["Auditing dependencies", "npm audit --omit=dev"],
    ["Checking git status", "git status --short"],
  ];

  const publish: ReleaseStep[] = [];
  if (hasChanges) {
    publish.push(
      ["Staging package changes", `git add ${packageDir} package.json package-lock.json`],
      ["Committing release", `git commit -m ${shellQuote(`Release ${packageName} ${version}`)}`],
    );
  }

  publish.push(
    ["Pushing main", "git push origin main"],
    ["Creating git tag", `git tag ${shellQuote(tag)}`],
    ["Pushing tag", `git push origin ${shellQuote(tag)}`],
    ["Creating GitHub release", `gh release create ${shellQuote(tag)} --title ${shellQuote(tag)} --notes ${shellQuote(`Release ${packageName} ${version}.`)}`],
  );

  return { packageName, version, packageDir, tag, hasChanges, checks, publish };
}

function formatPlan(plan: ReleasePlan): string {
  return [
    `Release plan`,
    ``,
    `Package: ${plan.packageName}`,
    `Version: ${plan.version}`,
    `Workspace: ${plan.packageDir}`,
    `Tag: ${plan.tag}`,
    `Commit package changes: ${plan.hasChanges ? "yes" : "no"}`,
    ``,
    `Validation (Esc to stop after the current check):`,
    ...plan.checks.map(([, command]) => `  ${command}`),
    `Release (cannot be cancelled):`,
    ...plan.publish.map(([, command]) => `  ${command}`),
  ].join("\n");
}

export async function executePlan(
  plan: Pick<ReleasePlan, "checks" | "publish">,
  execute: (command: string) => Promise<unknown>,
  signal: AbortSignal,
  progress: (label: string, locked: boolean) => void,
): Promise<"success" | "cancelled"> {
  for (const [i, [label, command]] of plan.checks.entries()) {
    if (signal.aborted) return "cancelled";
    progress(`Check ${i + 1}/${plan.checks.length} · ${label}`, false);
    try {
      await execute(command);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  // No await between the last cancellation check and locking the UI.
  if (signal.aborted) return "cancelled";
  for (const [i, [label, command]] of plan.publish.entries()) {
    progress(`Release ${i + 1}/${plan.publish.length} · ${label}`, true);
    await execute(command);
  }
  return "success";
}

export default function releaseExtension(pi: ExtensionAPI) {
  registerReleaseCommand(pi, process.cwd(), run);
}

export function registerReleaseCommand(pi: ExtensionAPI, cwd: string, execute: (command: string, cwd: string) => Promise<unknown>) {
  pi.registerCommand("release-package", {
    description: "Validate, tag, push, and create a GitHub release for a pi-mono package",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const packages = discoverPackages(cwd);
      const [first = "", second = ""] = prefix.split(/\s+/, 2);
      if (prefix.includes(" ")) {
        const packageInfo = packages.find((pkg) => pkg.name === first || pkg.slug === first);
        if (!packageInfo) return null;
        let suggested: string;
        try {
          suggested = suggestNextPatchVersion(packageInfo.version);
        } catch {
          return null;
        }
        if (suggested.startsWith(second)) {
          return [{ value: `${packageInfo.slug} ${suggested}`, label: `${suggested} (next patch)` }];
        }
        return null;
      }

      const items = packages
        .filter((pkg) => pkg.slug.startsWith(first) || pkg.name.startsWith(first))
        .map((pkg) => ({ value: pkg.slug, label: pkg.name === pkg.slug ? pkg.slug : `${pkg.slug} (${pkg.name})` }));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      try {
        const { packageName, version: requestedVersion } = parseArgs(args);
        let version = requestedVersion;
        let preparedSnapshots: FileSnapshot[] | undefined;
        if (!version) {
          const packageInfo = findPackage(cwd, packageName);
          version = suggestNextPatchVersion(packageInfo.version);
          const confirmedVersion = await ctx.ui.confirm(
            "Use suggested version?",
            `Current version for ${packageInfo.name} is ${packageInfo.version}.\n\nPrepare and release ${version}?`,
          );
          if (!confirmedVersion) {
            ctx.ui.notify("Release cancelled", "info");
            return;
          }
          preparedSnapshots = snapshotFiles([
            join(cwd, packageInfo.dir, "package.json"),
            join(cwd, "package-lock.json"),
            join(cwd, packageInfo.dir, "CHANGELOG.md"),
          ]);
          prepareSuggestedVersion(cwd, packageInfo, version);
        }
        const prepared = preparedSnapshots && snapshotFiles(preparedSnapshots.map(file => file.path));
        const restorePrepared = () => {
          if (!preparedSnapshots || !prepared) return;
          const current = snapshotFiles(prepared.map(file => file.path));
          if (current.some((file, i) => file.content !== prepared[i].content)) {
            ctx.ui.notify("Prepared files changed during review. Left them in place for manual review.", "warning");
            return;
          }
          restoreFiles(preparedSnapshots);
        };
        let plan: ReleasePlan;
        try {
          plan = await buildPlan(cwd, packageName, version);
        } catch (error) {
          restorePrepared();
          throw error;
        }
        const formattedPlan = formatPlan(plan);
        const confirmed = await ctx.ui.confirm("Release package?", `${formattedPlan}\n\nRelease starts automatically after validation. Proceed?`);
        if (!confirmed) {
          restorePrepared();
          ctx.ui.notify("Release cancelled", "info");
          return;
        }

        const releaseResult = await ctx.ui.custom<"success" | "cancelled" | Error>((tui, theme, kb, done) => {
          const stop = new AbortController();
          let locked = false;
          const loader = new Loader(
            tui,
            (s: string) => theme.fg("accent", s),
            (s: string) => theme.fg("muted", s),
            "Starting release...",
          );

          const container = new Container();
          container.addChild(new DynamicBorder((s: string) => theme.fg("border", s)));
          container.addChild(loader);
          container.addChild(new Spacer(1));
          const hint = new Text("Esc · Stop after the current check", 1, 0);
          container.addChild(hint);
          container.addChild(new Spacer(1));
          container.addChild(new DynamicBorder((s: string) => theme.fg("border", s)));

          executePlan(plan, command => execute(command, cwd), stop.signal, (label, publishing) => {
            locked = publishing;
            if (locked) hint.setText("Release started · Cancellation locked");
            loader.setMessage(label);
            tui.requestRender();
          }).then(done, (err: unknown) => done(err instanceof Error ? err : new Error(String(err))));

          return {
            render: (w: number) => container.render(w),
            invalidate: () => container.invalidate(),
            handleInput(data: string) {
              if (locked || stop.signal.aborted || !kb.matches(data, "tui.select.cancel")) return;
              stop.abort();
              hint.setText("Stopping after this check · No release commands will run");
              tui.requestRender();
            },
            dispose() { stop.abort(); loader.stop(); },
          };
        });

        if (releaseResult === "cancelled") {
          restorePrepared();
          ctx.ui.notify("Release cancelled before staging or pushing.", "info");
          return;
        }
        if (releaseResult !== "success") throw releaseResult;

        ctx.ui.notify(`Created release ${plan.tag}. GitHub Actions will publish the npm package.`, "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(message, "error");
      }
    },
  });
}
