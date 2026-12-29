# Repository Guidelines

## Before editing

1. Inspect the worktree and branch. Read each affected package's `AGENTS.md`.
2. Trace the change through affected extensions and root tests, docs, manifests, scripts, templates, CI, release metadata and security policy. Change only affected files; update tests with behavior.
3. Use executable config, tests and workflows to verify [contributor instructions](CONTRIBUTING.md). Fix stale guidance with the change. Package guides add only local contracts, checks and exceptions.

## Pi development baseline

Use the single committed Pi baseline in `scripts/test-pi-compat.mjs` and the lockfile. A local CLI version is not a reason to change a contribution. Keep upgrades separate; see [Maintaining](MAINTAINING.md).

## Package contract

- Start new workspaces in `packages/` from `templates/package/`. See `scripts/validate-packages.mjs` for required files, manifest fields, scripts, TypeScript settings and changelog format.
- Use a descriptive `pi-*` name; scope only if unavailable. Use MIT unless third-party obligations require otherwise. Keep the root README index, lockfile, release metadata and references in sync on add, rename or removal. Never reuse a published name without explicit approval.
- Use only the root `package-lock.json`. Declare Pi imports as `*` peers and exact dev dependencies. Synchronize shared dev versions.
- Pi loads ESM TypeScript directly. Point `pi.extensions` at `./index.ts`, a thin re-export of `./extensions/index.js`. Wire Pi APIs in `extensions/index.ts`; keep reusable logic in `src/`. No runtime build or `dist/`.
- Use two spaces, LF and explicit `.js` local imports. Test with `node:test` and `node:assert/strict`; restore mocked globals in `finally`.
- Keep `files` explicit. Add only runtime assets to the required list. Never publish tests, plans, agent files, builds, secrets, settings or machine paths.
- Follow `packages/pi-goal/src/install-telemetry.ts` for install reporting. Call it first in `extensions/index.ts`; preserve offline, CI and opt-out behavior. Review new data flows before adding them.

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

Follow [local and CI checks](CONTRIBUTING.md#development). Apply all matching rows and package-specific checks. Never use live credentials or spend quota without explicit authorization.

| Change | Required checks |
| --- | --- |
| Package code | Run workspace checks and affected root contracts. |
| Bug fix | Reproduce the failure through the broken integration path. The regression test must fail if the wiring is removed. |
| Extension interaction | Exercise real Pi hooks standalone and together in both load orders. Assert the benefit and the fallback. Cover disabled, incompatible and unresponsive companions, reload and relevant combinations. |
| Session state or scheduling | Check interruption, reload and compaction where applicable. Verify retained settings and no duplicate or late work after cancellation or limits. |
| Private Pi API or TUI | Run contract or render tests and smoke-test the affected behavior in Pi with fixtures. Document manual checks where automation cannot cover it. |
| Manifest/dependency | `npm install -w packages/<slug> --package-lock-only --no-audit --no-fund`, then `npm ci --dry-run` |
| Manifest, package structure, telemetry or root index | `npm run validate:packages` |
| Published files/assets | Run workspace `pack:dry-run` and inspect contents. |
| Shared scripts, workflows or security-sensitive changes | `npm run validate` |
| Shared Pi API, telemetry, TypeScript or policy migration | Update all affected packages in one focused change. Run `npm run validate`. |

For compatibility claims, state the Pi version, modes, providers and companion combinations actually exercised. Distinguish live calls from fixtures and name unverified paths. Loading an extension alone does not verify its behavior.

## Contribution boundaries

Use a topic branch and focused commits. Verify the intended remote; do not assume `origin` is upstream. Never push, rewrite history, delete branches, publish or destroy data without explicit authorization. Keep private workflows, real sessions, local paths and credentials out of tracked files and examples.
