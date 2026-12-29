# Repository Guidelines

## Before editing

1. Inspect the worktree and branch. Read each affected package's `AGENTS.md`.
2. Trace the change through affected extensions and root tests, docs, manifests, scripts, templates, CI, release metadata and security policy. Change only affected files; update tests with behavior.
3. Follow executable config, tests and workflows first, then root `AGENTS.md`, package `AGENTS.md`, README and CHANGELOG. Fix stale guidance in the same change. Package guides add only local contracts, checks and exceptions.

## Pi development baseline

- At the start of each development task, compare `pi --version` on the user's host with the pin in `scripts/test-pi-compat.mjs`. The installed stable release, not npm `latest` or a worker's CLI, drives upgrades.
- If the installed release is newer and stable, verify the exact release on npm and adopt it before new development without asking for confirmation. In one focused commit, synchronize all workspace Pi dev pins, the root lockfile, host runner, contract tests, CI and current guidance. Run `npm run validate` and `npm run test:host`.
- Use only that baseline for development and tests. Keep runtime Pi peers at `*`. Do not add older-host lanes, downgrade the baseline or adopt prereleases. If the installed version is unavailable or unverified, keep the existing pins and report the gap.

## Package contract

- Start new workspaces in `packages/` from `templates/package/`. See `scripts/validate-packages.mjs` for required files, manifest fields, scripts, TypeScript settings and changelog format.
- Use a descriptive `pi-*` name; scope only if unavailable. Use MIT unless third-party obligations require otherwise. Keep the root README index, lockfile, release metadata and references in sync on add, rename or removal. Never reuse a published name without explicit approval.
- Use only the root `package-lock.json`. Declare Pi imports as `*` peers and exact dev dependencies. Synchronize shared dev versions.
- Pi loads ESM TypeScript directly. Point `pi.extensions` at `./index.ts`, a thin re-export of `./extensions/index.js`. Wire Pi APIs in `extensions/index.ts`; keep reusable logic in `src/`. No runtime build or `dist/`.
- Use two spaces, LF and explicit `.js` local imports. Test with `node:test` and `node:assert/strict`; restore mocked globals in `finally`.
- Keep `files` explicit. Add only runtime assets to the required list. Never publish tests, plans, agent files, builds, secrets, settings or machine paths.
- In publishable extensions, call `reportInstallTelemetry()` first in `extensions/index.ts`. Follow `packages/pi-goal/src/install-telemetry.ts`: best effort, once per version, 5-second timeout; respect CI, `PI_OFFLINE`, `PI_TELEMETRY` and `enableInstallTelemetry: false`.

## Runtime invariants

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

## Documentation triggers

- README: user-visible capability, setup, configuration, limitation, or data flow.
- CHANGELOG: publish-worthy behavior.
- SECURITY: trust, credential, network, process, or sensitive-data changes.
- Root README: package add/remove/rename or material repositioning.

README openings state user problem/outcome, then only high-signal features. Keep edge cases and exhaustive reference material later. Root README is a concise, need-oriented package index.

## Validation matrix

Always inspect `git diff --check` and `git diff --stat`. For docs only, stop there unless changing the root index or security policy. Otherwise apply all matching rows from the repo root, plus package-specific checks.

| Change | Required checks |
| --- | --- |
| Package code | Run `check` and `test` via `npm run -w packages/<slug> <script>`. Workspace tests omit root contracts: run affected `tests/*.test.mjs` with `node --import tsx --test <path>`. |
| Bug fix | Reproduce the failure through the broken integration path. The regression test must fail if the wiring is removed. |
| Extension interaction | Exercise real Pi hooks standalone and together in both load orders. Assert the benefit and the fallback. Cover disabled, incompatible and unresponsive companions, reload and relevant combinations. |
| Session state or scheduling | Check interruption, reload and compaction where applicable. Verify retained settings and no duplicate or late work after cancellation or limits. |
| Private Pi API or TUI | Run contract or render tests and smoke-test the affected behavior in Pi. Document manual steps where automation cannot cover it. |
| Manifest/dependency | `npm install -w packages/<slug> --package-lock-only --no-audit --no-fund`, then `npm ci --dry-run` |
| Manifest, package structure, telemetry or root index | `npm run validate:packages` |
| Published files/assets | Run workspace `pack:dry-run` and inspect contents. |
| Shared scripts, workflows or security-sensitive changes | `npm run validate` |
| Shared Pi API, telemetry, TypeScript or policy migration | Update all affected packages in one focused change. Run `npm run validate`. |

`npm run validate` does not run `npm run test:host`. If both use the same host, run them sequentially: OAuth fixtures share port 1455.

For compatibility claims, state the Pi version, modes, providers and companion combinations actually exercised. Distinguish live calls from fixtures and name unverified paths. Loading an extension alone does not verify its behavior.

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

When asked to ship: commit, push, open PR, then monitor checks. Use `git push --force-with-lease` only for an authorized update to your own rebased or amended feature branch, never a shared branch. Diagnose CI only for current PR head; fix and push rather than rerunning stale jobs.

After merge: fetch, switch to `main`, pull `--ff-only`, verify clean state and landed change, then delete local branch. Delete remote branch when requested.

## Publishing

Root is private. Publish workspaces independently. Release tags use `<package-name>@<version>`, including scoped names. Prefer `/release-package <package> <version>` in Pi. Before release, validate package, inspect `npm pack --dry-run`, and confirm version/CHANGELOG/tag match.

## Security

Never commit keys, tokens, auth headers, provider secrets, local Pi settings, sessions, or machine config. Do not run destructive commands on user data without explicit approval.
