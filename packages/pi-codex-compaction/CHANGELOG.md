# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning.

## [Unreleased]

## [0.4.2] - 2026-12-30

### Changed

- Defer automatic compaction below threshold for compatible live steering, preserving encrypted replay and linked turns. Discard background candidates when user work is pending.

## [0.4.1] - 2026-12-29

### Fixed

- Skip automatic adaptation and checkpoint replay when a companion advertises provider persistence, regardless of load order.

## [0.4.0] - 2026-12-26

### Added

- Generate a readable handoff on the first incompatible turn in trusted projects. This can spend quota on the original model and share a plaintext summary with the selected provider. Reuse it on the branch; set `serverCompaction.portableHandoff` to `false` to disable it.
- Prefer a server checkpoint for `/compact`. Use `/compact server` to require one, `/compact local` for Pi's standard summarizer, or `serverCompaction.manual` to change the default. Custom instructions still use Pi's summarizer.
- Check incoming prompt size against the current model on new and resumed sessions. Try an explicit Responses checkpoint before standard threshold or overflow recovery, without replacing automatic in-stream compaction.
- Add bounded user-text and image retention for explicit checkpoints, plus optional idle and speculative preparation. Background requests are disabled by default and can consume quota even when discarded.

### Fixed

- Reject unfinished checkpoints and blank IDs or ciphertext even when the overall response reports success.
- Count only inline tool declarations toward the 4 MiB adaptation limit so image-heavy conversations can compact automatically.
- Keep automatic compaction enabled after cancellation, recognized network failures, HTTP 408, 429, and 5xx without issuing an extra request.

## [0.3.2] - 2026-12-22

### Changed

- Improved the clarity and consistency of user and contributor documentation.

### Fixed

- Keep hidden continuation and completion-summary prompts from `@narumitw/pi-goal` out of new readable checkpoint excerpts.

## [0.3.1] - 2026-12-14

- Add a package banner and explain how server-side checkpoints work on supported requests.

## [0.3.0] - 2026-12-12

### Added

- Enable automatic in-stream compaction by default on Pi's official `openai-codex` route over WebSocket and SSE. No provider switch or separate summary request is needed.
- Keep existing `openai` checkpoints compatible. Switching between `openai` and `openai-codex` uses the readable fallback instead of sending encrypted checkpoints across providers, even for the same model.

## [0.2.7] - 2026-12-12

- Check terminal response bounds before comparison, require HTTP 400 for the unsupported combination retry and omit hidden goal continuation messages from readable fallbacks.

- Leave experimental persistent reasoning requests and deadline histories untouched.

## [0.2.6] - 2026-11-12

### Fixed

- Keep automatic server compaction on when Pi sends a `max` reasoning-effort update (thinking level `max` on GPT-6 models). Effort updates accept any effort value instead of a fixed list, so future levels do not silently disable compaction ([#221](https://github.com/jvm/pi-mono/issues/221)).

- Fix the first turn failing with HTTP 400 ("The 'configuration_update' item type is not supported with compaction") on GPT-6 models with an API key. Pi sends effort as `configuration_update` items even at the default thinking level, and the public API rejects them in any request with `context_management`. Compacted requests now drop those items and send the latest effort as `reasoning.effort`, so the chosen level still applies and compaction stays on. Verified live on Pi 1.5.2.
- Keep automatic compaction on after a response with reasoning items. Live GPT-6 responses re-encrypt reasoning items in `response.completed`, and the strict comparison with `output_item.done` paused compaction for the rest of the session. Only that opaque ciphertext is now ignored.
- If that 400 still occurs, pause automatic compaction for the session and retry the failed turn once without `context_management` instead of leaving it failed.

### Documentation

- Document the verified API limit on `configuration_update` with compaction, the effort rewrite, and its prompt-caching cost.

## [0.2.5] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

### Fixed

- Preserve Pi 1.4's exact reasoning-effort configuration updates around automatic checkpoints while rejecting unknown configuration shapes.

## [0.2.4] - 2026-10-25

### Fixed

- Preserve tool access during Pi 1.4 automatic server compaction with a stable namespace base and chronological inline `additional_tools` updates. Adapt eligible requests automatically, with no tool-strategy flag.
- Start a fresh tool base at each compaction boundary or base-tool change; retain the base across additive updates to preserve cached prefixes without carrying stale definitions across checkpoints.
- Restore current inline tool declarations after saved checkpoints on replay, including when automatic mode is off and after reload.
- Cover repeated compaction, schema changes, tool visibility, replay, reload and branches through the actual Pi 1.4 host and packed extension, not only the Pi 1.1 development baseline.

## [0.2.3] - 2026-10-09

### Fixed

- Load managed npm installations without a physical Pi AI dependency. Remove host filesystem resolution and internal serializer imports; verify retained output through the configured provider's public serialization boundary with transport disabled.
- Test the actual packed entry outside the checkout without installing or linking Pi peers, including CLI startup and checkpoint/tool continuation/reload in print, JSON, and RPC modes.

## [0.2.2] - 2026-10-09

### Fixed

- Keep Pi AI exclusively as a host-supplied peer dependency to avoid extension-loader warnings and duplicate runtime modules.

## [0.2.1] - 2026-10-09

### Fixed

- Resolve Pi AI helpers relative to its root entry to avoid Pi's extension-loader alias rewriting submodule imports into invalid paths. Include Pi AI as a runtime dependency and test loading outside the monorepo.

## [0.2.0] - 2026-10-09

### Added

- Default-on automatic server-side compaction for eligible public OpenAI Responses requests, including ChatGPT subscription authentication. Keep `/server-compaction off`, persisted overrides, and optional thresholds.
- Commit streamed checkpoints through Pi's public turn-end boundary and replay the latest checkpoint plus its exact output suffix, including mid-response checkpoints and tool continuations.
- Bound checkpoint storage, bind replay to the model and credential, preserve readable fallbacks and normal Pi compaction, and avoid counting ordinary response usage twice.
- Add real-session regression coverage and an explicitly gated, synthetic-text subscription comparison. The small live Astra trial verified replay but did not demonstrate lower total latency or token use than standard Pi compaction.
- Verify immediate text streaming and tool continuation without a second Pi compaction when its safety net is enabled. Add flow-timing instrumentation to the gated benchmark; the earlier live trial did not measure streaming gaps.

### Changed

- Clarify provider/auth billing boundaries and distinguish automatic public compaction from standalone `/responses/compact` and removed RemoteCompactionV2.

- Require Pi 1.1.0 or later for the public turn-end boundary and normalized-transcript APIs.
- Scope cache-warming interception to the actual automatic-compaction request instead of a global enabled toggle.
- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.

### Removed

- **Breaking:** Remove legacy `openai-codex` RemoteCompactionV2 support, direct backend transport, beta headers, temporary `pi-ai/compat` serialization, old transport helper exports, legacy TUI confirmations, and direct-compaction event-bus contracts.
- Remove the unused direct `pi-tui` dependency. Existing legacy session files remain untouched, with readable fallback rather than cross-provider opaque replay.

## [0.1.5] - 2026-09-17

### Fixed

- Persist the Codex compaction confirmation as a rendered, non-model session entry so Pi's post-compaction chat rebuild does not erase it.

## [0.1.4] - 2026-09-15

### Added

- Show `[compaction (codex)] Checkpoint saved.` in the TUI after a Codex checkpoint is saved, to distinguish it from standard Pi compaction.

## [0.1.3] - 2026-09-11

### Fixed

- Estimate compaction tokens separately from request bytes so long Codex sessions do not fall back merely because UTF-8 bytes exceed the token budget.
- Respect request-transform field removals when sizing, restrict warnings to TUI mode, and distinguish preparation failures from transport failures.
- Preserve the independent 16 MiB request ceiling, count the complete transformed envelope, and reject unavailable context limits.
- Record safe fallback reasons and numeric size diagnostics in local custom session entries; notify when UI is available without exposing request or provider content.

## [0.1.2] - 2026-09-11

### Fixed

- Preserve pi-codex-tools grammar metadata and custom-tool history during remote compaction.
- Honor pi-fast on direct compaction requests through a public event-bus contract.
- Include cache writes and standard Pi compaction usage in session totals.
- Restrict endpoint paths and ports; merge beta features and honor null auth headers.
- Avoid I/O after pre-cancellation, bound total request time, and close completed SSE streams promptly.

## [0.1.1] - 2026-08-06

### Fixed

- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.
- Keep the normal Codex Responses request envelope while excluding Pi's retained user input from compaction history.
- Avoid reusing opaque checkpoints across model, endpoint, account, or authentication-mode changes.
- Avoid reusing opaque checkpoints when the authentication mode cannot be verified.
- Reject version 1 opaque checkpoints from existing sessions and use readable fallback context until a new checkpoint is created.
- Fall back to Pi's standard compactor when custom compaction instructions are supplied.

### Added

- Incremental bounded SSE parsing, transient request retries, response idle timeouts, provider usage capture, and file-operation fallback metadata.
- Trusted-origin and redirect protections for direct Codex compaction requests.

## [0.1.0] - 2026-08-02

### Added

- Initial `pi-codex-compaction` extension.
- OpenAI Codex RemoteCompactionV2 support with standard Pi compaction fallback.
- Opaque checkpoint persistence and bounded cross-model fallback context.

### Fixed

- Use Pi's compat provider entry point so the extension loads through the runtime extension loader.
- Rehydrate summaries emitted as untyped Responses message items after model switches.
