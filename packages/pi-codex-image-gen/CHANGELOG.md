# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.4.0] - 2026-12-24

### Added

- Support opaque `codex-images` OAuth credentials for a single eligible default account. Verify account continuity on refresh and preserve Pi-managed login metadata across restarts.
- Keep rotated tokens when the account check is unavailable after a refresh, and retry the check on the next call.

### Fixed

- Redact the start of any known credential that the 4,000-character text limit cuts, not only JWTs.

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.3.4] - 2026-12-14

- Add a package banner and clarify subscription setup, session privacy, and when retries can consume quota.

## [0.3.3] - 2026-12-12

- Check WebP signatures byte-for-byte. The standalone edit CLI enforces input limits and creates outputs exclusively unless `--force` is set.

- Prevent an unresolved stored image credential on Pi 1.10 from silently selecting another account's legacy OAuth.

## [0.3.2] - 2026-11-12

### Fixed

- Keep image generation working when Pi's `openai-codex` catalog no longer lists the `gpt-6-astra` routing default: fall back to the current `openai-codex` session model, then the first listed `openai-codex` model. Explicit and configured routing models are unchanged.
- Report a clear error instead of a type error when a configuration file sets a non-string `saveDir` for `save=custom`.

## [0.3.1] - 2026-11-05

### Added

- Request native transparent, opaque, or automatic backgrounds through both subscription image tools; preserve transparency during edits.
- Return requested settings, backend reports, and independently decoded dimensions and alpha properties separately, with warnings when inspection is unavailable or properties disagree.
- Opt into the PNG-only Codex Images generation/edit transport with `transport: "images"` in tool arguments or trusted configuration. Responses remains the default.
- Retain bounded request IDs and classify authentication, quota, moderation, unsupported-feature, and invalid-request failures without exposing raw error bodies.

### Fixed

- Preserve completed images when the returned format differs from the request, using actual MIME types and filenames with branch-local recovery.
- Replace chroma-key-first skill guidance with native transparency, input inspection, and alpha-preserving edit guidance adapted from Codex `0.168.0-alpha.3`.

## [0.3.0] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

### Added

- Recover branch-local originals with typed `codex_list_image_artifacts`, without generation.
- Return selected routing, duration, ID, and backend-reported metadata with artifact results.
- Limit direct and artifact generation to two active requests and eight queued requests per account, with cancellation and a total admission deadline.

## [0.2.0] - 2026-10-09

### Documentation

- Record the decision to defer a native Pi image adapter: generic image operations do not preserve the current approval, large-original delivery, save/recovery, and usage contracts.
- Summarize independent image credentials, absent-only legacy fallback, routing-model semantics, and separately invoked API billing.

### Added

- Add shared `codex_images` namespace discovery and quota/file-effect annotations without changing either entry point's exposure or the artifact-delivery contract.
- Add `codex_generate_image_artifact` for codemode and other nested workflows, returning structured original-file metadata instead of base64 image payloads.
- Add branch-local artifact recovery, recent-artifact edits, and `/image-artifacts`; keep completed private temporary originals through script failures and reload.

### Fixed

- Block legacy-account fallback when package-owned image authentication is configured but cannot be resolved, including unsupported stored credential types hidden by Pi's OAuth-only provider.
- Make inline-delivery `codex_generate_image` model-only so nested calls cannot consume image quota while discarding attachments (#158).
- Preserve recoverable artifacts when persistent saves fail, report post-generation storage failures without retries, and support explicit codemode display through Pi's image reader.
- Anchor recovery before generation so cancelled commits that finish after tree navigation or session replacement remain recoverable only from the originating branch and its forks.

### Changed

- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.

## [0.1.15] - 2026-10-02

### Changed

- Use `gpt-6-astra` as the default Codex image-routing model instead of `gpt-5.5`. Preserve explicit tool/configuration overrides and backend-selected image rendering.

## [0.1.14] - 2026-10-02

### Added

- Add package-owned ChatGPT image OAuth through `/login codex-images`, with Pi-managed credential storage and refresh. Keep chat on any provider, including `openai`, without installing Codex or importing Pi's legacy OAuth helpers.

### Fixed

- Keep image authentication separate from the unsupported `openai` plan-sharing image route. Preserve available legacy Pi `openai-codex` credentials as a fallback when package-owned image credentials are absent.
- Keep OAuth refresh errors private and avoid switching accounts after a selected OAuth failure.
- Keep manual-login guidance visible when the local callback port is occupied.

## [0.1.13] - 2026-09-11

### Added

- Report backend image metadata, generation stages, byte counts, and elapsed time without guessing the served image model.
- Support Flare and Sunburst Images 2.5 API model IDs and their September 8 snapshots with `xhigh` and `max` CLI quality settings. Keep existing defaults.
- Validate documented flexible dimensions for both 2.5 models and the GPT Image 2 dated snapshot in CLI generation, editing, and batch workflows.

### Changed

- Describe the Codex image model as backend-selected. Report its ID only if the backend supplies one; otherwise return `backendImageModel: "unknown"`.
- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.

### Fixed

- Identify subscription requests with a Pi User-Agent and distinguish Cloudflare challenges from account/model failures.
- Bound network time, streamed/error output, prompts, and input images; handle fragmented CRLF streams and incomplete results; avoid quota-error retries and accidental file overwrites.
- Allow GPT Image 2 native transparency preview with PNG/WebP in the API CLI, and remove outdated older-model fallback requirements from skill guidance.
- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.

## [0.1.12] - 2026-07-17

### Added

- Add native edits using up to five local or recent conversation images.
- Honor bounded `Retry-After` delays and make retry backoff abort-aware.

### Fixed

- Strictly validate base64 data and output-format signatures before returning or saving images.
- Preserve valid inline images and report a warning when disk persistence fails.
- Keep original generated artifacts when copying selected outputs elsewhere by default.

## [0.1.11] - 2026-07-01

### Changed

- Update Pi core development dependencies for Pi 0.80 compatibility.

## [0.1.10] - 2026-06-06

### Changed

- Restructured package to follow monorepo guidelines (added root `index.ts` re-export, moved extension code to `extensions/index.ts`, extracted telemetry to `src/install-telemetry.ts`).
- Update `author` field to full name for monorepo consistency.

## [0.1.9] - 2026-05-20

### Changed

- Moved package source to the `jvm/pi-mono` monorepo.
- Updated npm metadata to point at the monorepo package directory.

## [0.1.8] - 2026-05-10

### Fixed

- Disable install/update telemetry automatically in CI environments.

## [0.1.7] - 2026-05-10

### Added

- Install/update telemetry, gated by Pi telemetry/offline settings and deduplicated per package version.

## [0.1.6] - 2026-05-09

### Changed

- Switched development, CI, and publish workflows from Bun to npm with `package-lock.json` for better Pi package consistency.

## [0.1.5] - 2026-05-07

### Added

- CI workflow running type-check and `pack:dry-run` on every push and PR.
- `CHANGELOG.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`.
- GitHub PR template and issue templates (bug report, feature request).
- `.editorconfig` for consistent editor settings.

### Changed

- `peerDependencies` relaxed to `"*"`; pinned versions moved to `devDependencies`.
- `tsconfig.json` module resolution updated from `Node16` to `NodeNext`.
- `package.json`: added `author`, `bugs`, `homepage`, `publishConfig.access`, `engines`, `pi-extension` keyword; community docs included in published `files`.

## [0.1.4] - 2026-05-07

### Fixed

- Added `repository.url` to `package.json`, required by npm provenance (sigstore) verification.

## [0.1.3] - 2026-05-07

### Changed

- Migrated peer dependencies from `@mariozechner` to `@earendil-works` scope (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` v0.74.0).

### Added

- `.github/workflows/publish.yml`: OIDC-based npm publish triggered on GitHub release.
- `scripts.check` and `scripts.pack:dry-run` in `package.json`.

## [0.1.2] - 2025

### Changed

- Moved extension entry point to `index.ts` at the package root for a cleaner npm package name display in Pi.

## [0.1.1] - 2025

### Fixed

- Fixed extension identifier to use the package name instead of `package:file`.

## [0.1.0] - 2025

### Added

- Initial release.
- `codex_generate_image` Pi extension using the OpenAI Codex ChatGPT backend (`gpt-image-2`). Piggybacks on Pi's `openai-codex` login — no `OPENAI_API_KEY` required.
- `skills/imagegen` Pi skill with prompting playbook, chroma-key transparency workflow, and Python CLI fallback (`image_gen.py`).
- Save-mode configuration (`none`, `project`, `global`, `custom`) with env and config-file overrides.
- SSE stream parsing with exponential backoff retry on transient errors.
