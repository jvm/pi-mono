# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-goal`.

## Reporting a vulnerability

Do not post a vulnerability report in a public issue or pull request.
If you need a private contact, ask the maintainer on GitHub how to send a private report.
Do not include details in that request.

In the private report, include:

- The package name and affected version or commit, if known.
- The problem and its security impact.
- Steps to reproduce the problem with test data.
- A possible fix or workaround, if you know one.

Remove credentials, personal data, and sensitive output from examples.

The maintainer will acknowledge your report as soon as possible. When a fix or workaround is available, the maintainer will coordinate disclosure with you.

## Security model

For `pi-openai-transport:input-safety:v1`, this extension confirms only the
applicable hook counts when there is no active deadline or token budget to
enforce. It sends no objective, budget value or provider credentials.

Only a user command starts or renews a timed goal. The branch stores the absolute UTC deadline in creation/replacement or renewal metadata. Changing the system clock can affect local deadline checks. `goal_sleep` waits in the current Pi process; it cannot start commands, create an independent wake-up or grant approvals. Goals do not waive tool permissions. Use a token budget as an additional limit.

Timed Astra goals can change reasoning settings and increase usage on the selected account. Selection reads Pi's authentication metadata, never credential values. Companion extensions can query persistence intent using session and model identifiers; the reply contains only the backend name.

For `pi-processes:background-armed:v1`, the goal checks the session and registers a synchronous yes/no check on automatic delivery. It discloses no objective, budget value or provider information. This does not stop jobs or prevent another extension or the user from starting a request.

`pi-goal-openai-window` branch entries record the goal ID, wall deadline, window lifecycle, and ordered timing and item references (up to 512 batches and 1 MiB of reference data per window). These include UTC timestamps, deadline reasons, item types and identifiers, not copies of messages, reasoning content, tool arguments or results. Pi's normal transcript storage still applies. Recovery validates the references against the selected branch and uses Pi's current provider input for content. Missing results, ambiguous history or an update sent without confirmation cannot authorize fresh hosted reasoning.

`pi-goal` is a Pi package. Pi extensions execute with the same permissions as the local user running Pi. Users should review installed Pi packages and only install packages from sources they trust.

`pi-goal` stores goal state as custom entries in the current Pi session branch. Goal objectives and usage summaries may appear in local Pi session files and in hidden continuation context sent to the active model. Do not put secrets, credentials, tokens, or private data into goal objectives.

The package does not require API keys and does not read provider credentials. Its model tools can only inspect the current goal, create a new explicitly requested goal when none exists, or mark the current goal `complete`/`blocked`.

`update_goal` uses Pi's
`model-only` exposure. Codemode discovery and nested dispatch through
`ctx.executeTool()` cannot reach it. A direct update must be the only tool call
in its assistant turn, after the model has inspected verification results.
This requires a host that enforces model-only exposure. There is no nested-call fallback.
`get_goal` and `create_goal` remain callable from scripts.

Those two tools expose a declared `{ goal }` summary through `structuredContent`,
not the full persisted entry or accounting ledger. The objective is user data,
not automatically secret-scanned. Direct text and renderer details keep the
same summary fields. `get_goal` can persist refreshed accounting, so its metadata
does not claim a pure read; all goal tool calls are sequential. Namespace and
annotation metadata are advisory and do not grant creation or completion authority.

This is a tool-call boundary, not an independent verifier of completion or
blocker evidence. The model remains responsible for that evidence. A trusted
extension can execute arbitrary code with the user's permissions; model-only
exposure is not a sandbox against installed extensions.

On startup, `@mocito/install-telemetry` sends a best-effort install/update telemetry ping to the configured telemetry endpoint once per package version unless Pi telemetry is disabled, offline mode is enabled, or Pi runs in CI. The ping includes only the package name, version, and parsed platform/runtime/architecture from its User-Agent; it does not include prompts, goal objectives, file paths, session data, config values, or API keys. Telemetry writes a local deduplication marker under Pi's agent extensions directory.

Goal objectives are treated as untrusted user-provided task data when continuation context is built. They are JSON-encoded before being embedded in the hidden context message to reduce prompt-injection risk from delimiter-breaking text.

Budget accounting reads finalized usage from the raw current branch, including
context-omitted entries. Its metadata contains only token totals, entry IDs,
timestamps, and aggregate scan diagnostics—not prompts, tool arguments, raw
responses, credentials, or encrypted compaction checkpoints. A session-scoped
idle poll reads the branch leaf ID and scans changed history without making
network requests.

Budgets are best-effort token accounting, not a hard spending or authorization
boundary. Unreported usage cannot be counted, active requests can overrun, and
other extensions can override idle warming decisions. Pause and terminal goal
states stop goal continuation but do not exclude later branch usage; clear or
replace a retained goal before unrelated work.

Automatic goal continuation is proposed at Pi's `agent_before_settle` boundary,
after recovery and queued work, rather than starting a new run from a timer.
Cancelled outcomes and failed automatic compaction do not request more goal
work. An error outcome requests at most two delayed goal continuations (after
30 seconds and 2 minutes) per provider/model before the goal pauses; a new run,
pause, or session change cancels them. Budget, provider-limit, and provider-error notices are context-only
and do not request a wrap-up turn. Goal notices use fixed error categories and
bounded reset durations rather than copying provider diagnostics. This does not
redact Pi's own transcript. Provider-limit classification reads only the error text and HTTP
status; it never inspects response headers beyond `retry-after`. These checks control the goal extension's requests, not Pi's own
recovery, user input, or another trusted extension's continuation.

Explicit activation on creation, resume, startup/reload, and tree navigation
rechecks the current goal, session, branch, pending work, and finalized budget.
Old activations are invalidated on lifecycle changes. `pi-goal-interrupted`
entries store the goal ID and a stop flag. Cancellation and failed automatic
compaction suppress reload and tree activation until a new run. Other active
goals can resume on reload; use `/goal pause` to persist a pause.
Continuation retains JSON framing for untrusted objectives and refuses stored
objectives beyond the public 4,000-character limit instead of truncating them.
