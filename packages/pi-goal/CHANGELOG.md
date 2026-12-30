# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.6.1] - 2026-12-30

### Changed

- Coordinate live steering with `pi-openai-transport` without starting responses ahead of a budget or deadline check.
- Recognize streamed OpenAI rate and subscription usage limit codes at settlement even without an HTTP error status.

## [0.6.0] - 2026-12-29

### Added

- Set `PI_MONO_FOOTER=text` for plain-text goal status with the same budget counts.
- Select OpenAI persistent reasoning or Codex-style persistence for eligible GPT-6.3 Astra timed goals. This can increase usage. Report the backend and keep client-side limits and fallback without switching credentials.
- Recover OpenAI deadlines across reload, pause, interruption and compaction from branch-local timing and tool references. Enforce earlier hosted cutoffs during waits and after reload. Never retry an unconfirmed deadline update.
- Keep cancelled runs and failed automatic compactions stopped across reload and tree navigation until new input or `/goal resume`.
- Let compatible `pi-processes` jobs wake timed goals without redundant turns. Suppress automatic job delivery after goal stops or limits, and suggest `process_wait` only when available.

### Fixed

- Preserve OpenAI persistence across tool calls when the stream delivers completed items but the final output array is empty.

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.5.1] - 2026-12-14

- Add a package banner and explain how token budgets, deadlines, and provider retries affect automatic continuation.

## [0.5.0] - 2026-12-12

- Keep provider diagnostics out of goal notices, count usage components when totals are zero, reject stale edits and bound timed reminders.

- Add opt-in `/goal --persistent` with a branch-local UTC deadline, explicit renewal, clock reminders and interruptible `goal_sleep`. Preserve normal reasoning and existing goal controls.

## [0.4.0] - 2026-11-12

### Fixed

- Mark a goal `usage_limited` only on real limit evidence (HTTP 429, quota, billing, balance, or subscription-limit text). Repeated generic provider errors, such as timeouts, now pause the goal as `paused` with the actual last error and a notice that does not claim a usage limit or suggest finalizing the goal; authentication failures pause the same way. Count failed runs only after Pi's auto-retry has finished, so pi-goal no longer pauses while Pi is still retrying, and scope the count to one provider/model: a successful response or a provider/model switch restarts it (#224).

- Detect provider authentication failures from the HTTP status: a 401, or a 403 without rate-limit wording, pauses the goal on the first failed run whatever the error wording. Before, only some wordings matched, so a 401 with OpenAI's "Incorrect API key provided" paused only after three failed runs as a generic error. Auth wording from OpenAI, Anthropic, Google, Bedrock, and OpenRouter remains a fallback for failures without a status. The response status and the error text of an attempt are classified together, so a known status decides: an HTTP 500 whose body says "authentication failed" or "quota exceeded" now takes the automatic retries as a server error, and an HTTP 403 that says "rate limit exceeded" marks the goal `usage_limited` instead of pausing it as an auth failure.
- Continue an active goal automatically after a run fails with a non-limit error, instead of leaving it active but idle until the user typed something. After Pi's own retries settle, pi-goal retries the run after 30 seconds and then 2 minutes, notifies the real error and the next retry, and pauses the goal on the third consecutive failed run on the same provider/model. This also keeps a single transient failure from pausing the goal when Pi's retries are disabled. A new run, pause, session change, success, or provider/model switch cancels or resets the retries.
- Preserve elapsed goal time across `/goal edit`. Editing an active goal no longer resets its time to zero, and sessions that contain such edits reconstruct the correct time on reload, also when status changes such as a session shutdown or pause were saved after the edit.
- Reject `/goal --budget 50000` without an objective, unknown `--` options, and `/goal budget` without a value with a usage error instead of creating a goal whose objective is the flag text. Accept `k`/`m` suffixes and `,`/`_` separators in token budgets (`50k`, `1.5m`, `50,000`) and `--budget=<tokens>`; reject zero, negative, fractional, and non-numeric budgets with a clear message.
- Resume a `budget_limited` goal and schedule its continuation when `/goal budget` raises the budget above current usage or clears it.
- Reject `/goal pause` unless the goal is active, and `/goal resume` on a complete goal or one whose token budget is still exhausted, with a message that names the next step. `/goal edit` no longer reactivates a goal whose budget is still exhausted.
- Reject `update_goal` on a goal that is already `complete` or `blocked` with a model-readable error; the goal state, history, and continuation are unchanged. Commands and `update_goal` now share one transition table.
- Classify provider limits from the provider's error text and HTTP status only. Response header names and values, URLs, and provider/model IDs that mention "billing" or "limit" no longer mark a goal `usage_limited`, including on successful responses. Billing detection now requires billing-failure wording such as "billing hard limit" or "credit balance is too low".

## [0.3.1] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

## [0.3.0] - 2026-10-11

### Changed

- Compact the footer into a palette-neutral Nerd Font goal icon plus distinct active, paused, blocked, usage-limited, budget-limited, and complete icons. Retain used/budget token counts in every budgeted state; leave command output, notifications, and widget text unchanged. Require Nerd Font 3 or later for footer icons.

## [0.2.0] - 2026-10-09

### Added

- Declare `{ goal }` structured summaries for `get_goal` and `create_goal`, including `goal: null` for empty state, plus `goal` namespace discovery and behavior annotations. Codemode receives objects without `JSON.parse`; terminal updates remain model-only without a new schema.
- Mark usage-refreshing queries as stateful and serialize them with goal mutations.

### Fixed

- Restrict footer/widget updates to TUI mode; print, JSON and RPC retain goal lifecycle behavior without terminal writes.

### Changed

- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.
- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.
- Require Pi 1.1.0 for usage-accounting lifecycle and cache-warming hooks. Stop idle cache warming for retained token-budgeted or usage-limited goals without changing no-goal sessions.

### Fixed

- Request automatic goal continuation through `agent_before_settle` after Pi's recovery and queued work, rather than an `agent_end` timer. Preserve other handlers' proposals and append-only history while sending at most one current goal context to the model.
- Do not restart cancelled/failed runs or failed automatic compaction, including after successful queued work within the same run. Provider-limit notices, like budget notices, no longer request a wrap-up turn.
- Preserve explicit start/resume/reload activation and wait for tree navigation to finish. Invalidate stale activations across goal/session/branch changes; reject oversized stored objectives without truncation.
- Keep `update_goal` model-only on supported Pi runtimes (Pi 1.0.2 or newer), preventing codemode and other nested tool calls from completing or blocking a goal before the model inspects verification results. Preserve direct final-turn updates and script access to `get_goal` and `create_goal`.
- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.
- Count finalized tool, standalone, compaction, and branch-summary usage in goal budgets, including already-aggregated nested calls and context-omitted billed attempts. Preserve schema-v1 ledgers and backfill previously missed entries once within the branch-local goal lifetime.
- Enforce saved usage before continuation and settlement, after compaction/navigation, on goal queries, and through a session-scoped idle usage check. Budget notices no longer request an extra model turn.

## [0.1.11] - 2026-07-17

### Fixed

- Preserve accumulated wall-clock time when `/goal resume` is used on an already-active goal.
- Derive persisted `piGoalVersion` metadata from the package version so release versions cannot drift.
- Ignore malformed persisted mutations instead of allowing invalid status, budget, or accounting data to corrupt reconstructed goal state.

## [0.1.10] - 2026-07-01

### Changed

- Update Pi core development dependencies for Pi 0.80 compatibility.

## [0.1.9] - 2026-06-16

### Fixed

- Notify the model when a goal transitions to `budget_limited` or `usage_limited` so it can stop work and call `update_goal` instead of silently continuing to spend tokens after the budget is exhausted or the provider hits a rate limit. Previously the model was only ever informed via a UI notification that it could not see, leaving the current turn to keep running for additional assistant entries and allowing `update_goal` to mark the goal `complete` long after the budget had been blown.
- Branch the continuation prompt on the `budget_limited` reason so any future continuation of a budget-limited goal instructs the model to wrap up and call `update_goal` rather than push forward.

## [0.1.8] - 2026-06-08

### Fixed

- Add structured log metadata to pi-goal mutations and messages, including extension version, mutation source, tool-call trigger context, transition timing deltas, accounting diagnostics, provider-limit classifications, continuation context details, and optional terminal verification snapshots.
- Reject `update_goal` when it is batched with verification/tool calls in the same assistant turn, forcing completion/blocking decisions to happen after inspecting verification results.
- Preserve the elapsed-time fix for old sessions by ignoring legacy account mutation `timeUsedSeconds` fields during reconstruction.

## [0.1.7] - 2026-06-08

### Fixed

- Stop compounding active elapsed time during token accounting; active time is now materialized only on status transitions and computed live for display.

### Changed

- Pause goals on assistant-surfaced provider usage/quota/billing limit errors and repeated provider failures, not only HTTP 429 response hooks.

## [0.1.6] - 2026-06-06

### Changed

- Revert package name to `@mocito/pi-goal` (scoped) due to npm name conflict.
- Aligned package structure with monorepo guidelines (added root `index.ts` re-export, `.editorconfig`, `.gitignore`; fixed extension entry point; removed non-canonical tsconfig flags).
- Update `author` field to full name for monorepo consistency.

## [0.1.3] - 2026-06-06

### Changed

- Temporarily rename the package to unscoped `pi-goal`; this version was not published because that npm name was unavailable.

## [0.1.2] - 2026-05-28

### Changed

- Move the extension entry point to `extensions/index.ts` so Pi displays the package extension compactly.

## [0.1.1] - 2026-05-28

### Added

- Add best-effort install/update telemetry, gated by Pi telemetry/offline settings and disabled in CI.

## [0.1.0] - 2026-05-28

### Added

- Initial `@mocito/pi-goal` package with `/goal`, goal tools, branch-scoped session persistence, usage accounting, UI status, and automatic continuation.
