# Repository Guidelines

## Scope and precedence

`pi-mono` contains independently published Pi packages under `packages/*`.

Source of truth, highest first:

1. Executable config: `package.json`, tests, CI, release workflows.
2. Root `AGENTS.md`: monorepo invariants.
3. Package `AGENTS.md`: package-only invariants and exceptions.
4. README: user-facing product, setup, and usage.
5. CHANGELOG: released behavior.

Package instructions must not repeat root policy. If guidance conflicts with executable config, fix the stale guidance in the same change.

## Required workflow

1. Read affected package `AGENTS.md` and inspect worktree/branch.
2. Map impact across package-local, cross-package, and root artifacts before editing.
3. Keep changes scoped; update tests with behavior.
4. Update user docs only when triggers below apply.
5. Run validation from the matrix.
6. Inspect `git diff --check`, `git diff --stat`, and packed files when publishing changes.

Impact scan includes root README/index, `AGENTS.md`, root manifest/lockfile, shared scripts/templates, workflows, release metadata, and security policy. Update only artifacts affected by the change; keep package listings, versions, commands, and policy synchronized.

Bug fixes require regression coverage of the broken integration path. Helper-only tests are insufficient when removing feature wiring would still pass. Private Pi API patches require render/contract tests and a documented smoke test when automation cannot cover runtime behavior.

## Package contract

New packages should copy canonical config files from `templates/package/`, then add only needed resources (`extensions/`, `skills/`, `prompts/`, `themes/`). Every package requires:

- `package.json`, `tsconfig.json`, `.editorconfig`, `.gitignore`
- `AGENTS.md`, `README.md`, `CHANGELOG.md`
- `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `LICENSE`, `SECURITY.md`

Do not publish tests, plans, agent files, generated builds, secrets, settings, or machine paths.

### Identity and manifest

- Prefer unscoped `pi-*`; scoped names only when unavailable (`@mocito/pi-goal`).
- Use purpose-specific names, ESM, author `Jose Mocito`, Node `>=22.19.0`, and MIT unless third-party obligations require another license.
- Extension packages expose root `index.ts`, re-export `./extensions/index.js`, and set `pi.extensions` to `./index.ts`.
- Required scripts: `check`, `typecheck`, `test`, `pack:dry-run`.
- Required keywords: `pi-package`; extension packages also use `pi-extension` and `pi`.
- Keep Pi imports in peer dependencies at `*` and pinned dev dependencies. Synchronize shared dev dependency versions.
- Use root `package-lock.json`; never package-local lockfiles.
- Keep `files` explicit. Base list: `index.ts`, `extensions`, `src`, README, LICENSE, CHANGELOG, SECURITY, CONTRIBUTING, CODE_OF_CONDUCT. Add only runtime assets.

Run `npm run validate:packages` after manifest, package structure, telemetry, root index, or shared dependency changes.

### Pi development baseline

- At the start of each development task, run `pi --version` on the user's host and compare it with the repository's pinned Pi version. The user's installed stable release, not npm `latest` or a worker's CLI, drives upgrades.
- If the installed release is newer and stable, verify the exact release on npm and adopt it before new development without asking for confirmation. In one focused commit, synchronize all workspace Pi dev pins, the root lockfile, host runner, contract tests, CI and current guidance. Run `npm run validate` and `npm run test:host`.
- Use only that baseline for development and tests. Keep runtime Pi peers at `*`. Do not add older-host lanes, downgrade the baseline or adopt prereleases. If the installed version is unavailable or unverified, keep the existing pins and report the gap.

### Runtime invariants

- Prefer documented Pi APIs. Isolate and test unavoidable private API use.
- Read project config only when `ctx.isProjectTrusted()`.
- Guard terminal APIs with `ctx.mode === "tui"`; preserve claimed print/JSON/RPC behavior.
- Use `CONFIG_DIR_NAME` where Pi config directory naming matters.
- Compose with existing editors/hooks instead of replacing unrelated extension behavior.
- Bound network/process/tool output and never expose credentials.

### Extension interoperability

- Each extension must install, load and provide its core behavior independently. Do not import sibling extensions at runtime, declare them as dependencies or peers, or assume a particular load order.
- When adding or changing behavior, check which extensions could benefit from each other's capabilities. Use them automatically when available and enabled, especially to avoid duplicate work, conflicting hooks or unnecessary model calls.
- Detect capabilities through public Pi APIs, not package names or installation paths. If Pi has no suitable hook, use a small, namespaced, versioned event on `pi.events`. Share only the data needed and clear subscriptions and stale state on reload or shutdown.
- If a companion is absent, disabled, incompatible or does not respond, retain normal standalone behavior. Never bypass approvals, limits or explicit user settings to obtain an optimization.
- A required dependency is an exception. Get explicit approval before adding one. Document the reason, required capability and behavior when unavailable in the affected package's `AGENTS.md` and `README.md`.

### Install telemetry

Publishable extension packages use `src/install-telemetry.ts` and call `reportInstallTelemetry()` first in `extensions/index.ts`. It must be best-effort, once per version, use a 5-second timeout, and respect CI, `PI_OFFLINE`, `PI_TELEMETRY`, and `enableInstallTelemetry: false`.

## Development

Target a single workspace (see the validation matrix for which checks to run):

```bash
npm run check --workspace packages/pi-goal
npm test --workspace packages/pi-goal
```

Run a single test file:

```bash
node --import tsx --test packages/pi-goal/tests/core.test.mjs
```

Test a package locally without installing it:

```bash
pi -e /path/to/pi-mono/packages/<package-name> --print "list your tools"
```

## Architecture

npm workspaces monorepo of Pi packages: extensions for [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent). Pi loads TypeScript source directly through its extension loader; there is no build step and no `dist/` in any package.

```
packages/<name>/
  index.ts            # thin re-export: export { default } from "./extensions/index.js"
  extensions/index.ts # Pi extension wiring: registers tools, commands, event handlers
  src/                # business logic, separate from Pi API wiring
  src/install-telemetry.ts  # every publishable package; `pi-goal` is the reference implementation
  tests/              # node:test .test.mjs files (packages that have tests)
```

Extensions default-export a function that receives `pi: ExtensionAPI`:

```ts
export default function myExtension(pi: ExtensionAPI) {
  pi.registerTool({ name, parameters, execute, ... });
  pi.registerCommand("cmd", { handler });
  pi.on("session_start", async () => { ... });
  pi.on("before_agent_start", async (event) => ({ systemPrompt: ... }));
}
```

Pi resolves the entry point from `package.json → pi.extensions[0]`. It must point to the root `index.ts` so Pi shows the package name, not the path, in its loaded resources list.

## Coding conventions

- ESM TypeScript: `"type": "module"`, `"target": "ES2022"`, `"module": "NodeNext"`.
- 2-space indentation, LF line endings, explicit `.js` import specifiers for local TypeScript modules (`./foo.js` resolves to `foo.ts` at runtime).
- Reusable logic goes in `src/`, Pi API wiring in `extensions/index.ts`; root `index.ts` stays a thin re-export.
- Tests use `node:test` and `node:assert/strict`. Mock `globalThis.fetch` where needed and restore it in `finally`.

## Documentation triggers

- README: user-visible capability, setup, configuration, limitation, or data flow.
- CHANGELOG: publish-worthy behavior.
- SECURITY: trust, credential, network, process, or sensitive-data changes.
- Root README: package add/remove/rename or material repositioning.

README openings state user problem/outcome, then only high-signal features. Keep edge cases and exhaustive reference material later. Root README is a concise, need-oriented package index.

## Validation matrix

| Change | Required checks |
| --- | --- |
| Docs only | `git diff --check` |
| Package code | package `check` and `test` |
| Extension interaction | Test each extension alone and together in both load orders through real Pi hooks. Assert the benefit and the fallback. Cover disabled or incompatible capabilities, reload and relevant multi-extension combinations. |
| Bug fix | above plus regression test |
| Manifest/dependency | scoped lock refresh, `validate:packages`, `npm ci --dry-run` |
| Published files/assets | package `pack:dry-run`; inspect contents |
| Shared script/workflow/security | `npm run validate` |
| Private Pi API or TUI | tests plus package smoke test |

Use package scripts from repo root: `npm run -w packages/<slug> <script>`.

## Dependencies and lockfile

For package dependency changes:

```bash
npm install -w packages/<slug> --package-lock-only --no-audit --no-fund
npm ci --dry-run
```

Shared Pi API, telemetry, TypeScript, or policy migrations must update every affected package in one focused change and run root validation.

## Package lifecycle

### Add

1. Create required files; copy canonical configs from `templates/package/`; set manifest identity and resources.
2. Add implementation, package-specific `AGENTS.md`, docs, tests, telemetry.
3. Add package to root README index and root lockfile.
4. Run `validate:packages`, package checks/tests, and inspect pack dry run.

### Remove or rename

Reverse add steps: root index, workspace/lockfile, release metadata, docs, and references. Never reuse published package names without explicit approval.

## Git and PRs

Use feature branches and focused imperative commits. Never commit directly to `main`; never push unless asked.

Before PR:

```bash
git fetch origin main
git rebase origin/main
git status --short
git diff --check
git diff --stat
```

When asked to ship: commit, push, open PR, then monitor checks. After rebase/amend use `git push --force-with-lease`. Diagnose CI only for current PR head; fix and push rather than rerunning stale jobs.

After merge: fetch, switch to `main`, pull `--ff-only`, verify clean state and landed change, then delete local branch. Delete remote branch when requested.

## Publishing

Root is private. Publish workspaces independently. Release tags use `<package-name>@<version>`, including scoped names. Prefer `/release-package <package> <version>` in Pi. Before release, validate package, inspect `npm pack --dry-run`, and confirm version/CHANGELOG/tag match.

## Security

Never commit keys, tokens, auth headers, provider secrets, local Pi settings, sessions, or machine config. Do not run destructive commands on user data without explicit approval. Run `npm run validate` for security-sensitive changes.
