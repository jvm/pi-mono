# @mocito/pi-goal

Use `/goal` to keep Pi working on a task across turns. Pi tracks progress on the current session branch. It asks the model for evidence before the model marks the task complete.

## Install

```bash
pi install npm:@mocito/pi-goal
```

A token budget is not a spending limit. Pi stops automatic continuation when recorded usage reaches the budget. A request in progress can exceed it.

In Pi, try `/goal --budget 50000 Fix the failing test and rerun the suite.` Check progress with `/goal status` or stop automatic continuation with `/goal pause`.

[Commands](#commands) · [Examples](#examples) · [Limits](#limitations) · [Troubleshooting](#troubleshooting) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![@mocito/pi-goal](./banner.png)

- **Work beyond one turn** — Pi continues an active goal after successful runs. After Pi finishes its own retries, the extension can retry transient provider failures up to twice, which can use additional quota. It does not restart cancelled runs.
- **Persistent branch-aware state** — goals survive reloads and follow session trees, forks, and clones without leaking across divergent branches.
- **Budget control** — track the remaining token budget and pause or resume automatic continuation.
- **Visible progress** — track status, active time, token usage, and budget from Pi's UI.
- **Verified endings** — model tools require explicit completion evidence and stop repeated retries when work is blocked or provider limits intervene.

For complete usage accounting, use a Pi host that exposes session usage entries and the settlement and cache-warming hooks. Only the model can call `update_goal` directly.

## Commands

- `/goal` or `/goal status` — show current goal and usage.
- `/goal <objective>` — create or replace the branch goal.
- `/goal --budget 50000 <objective>` — create a budgeted goal.
- `/goal --persistent --time 2h --budget 50k <objective>` — start a timed goal. Both limits are optional; the default wall deadline is 24 hours.
- `/goal renew 30m` — replace the deadline of an unfinished timed goal, measured from now. Does not resume it or change its token budget.
- `/goal edit` — edit the objective in a multiline editor. Reactivates a complete goal, or a budget-limited goal whose budget is not exhausted.
- `/goal pause` — pause automatic continuation of an active goal.
- `/goal resume` — resume a paused, blocked, or usage-limited goal. A complete goal needs `/goal edit`; an exhausted budget needs `/goal budget`.
- `/goal clear` — clear the current branch goal.
- `/goal budget 50000` — set/update token budget. A `budget_limited` goal resumes when the new budget is above current usage.
- `/goal budget clear` — remove token budget. A `budget_limited` goal resumes.

Token budgets are positive whole numbers of tokens. They accept `k` and `m`
suffixes and `,` or `_` separators, for example `50k`, `1.5m`, or `50,000`.
`--budget=50k` also works. A budget without an objective, an unknown `--`
option, or a zero, negative, or non-numeric budget shows a usage error and does
not create or change a goal.

Replacing a non-complete goal asks for confirmation when UI is available.

### Timed persistence

Use `/goal --persistent --time 45m verify the migration and check the rollout logs` to give Pi a wall-clock limit in addition to its normal goal checks. Use whole minutes (`1m`–`1440m`) or hours (`1h`–`24h`). Start with `--persistent`; `--time` and `--budget` can follow in either order. The model cannot enable timed mode or renew it.

The widget, `/goal status`, and `get_goal` show the deadline in UTC. The deadline does not change if you pause the goal, close Pi, or switch models. Tool waits and history compaction do not extend it.

While the goal is active, Pi supplies the current UTC minute. After compaction, Pi restores any missing goal instructions.

When the deadline passes, Pi pauses the goal at the next lifecycle check. To continue for another hour:

1. Run `/goal renew 1h`.
2. Run `/goal resume`.

The token budget still applies.

`--persistent` selects a backend using Pi's current model, endpoint and authentication metadata. Check `/goal status` or the widget. **Provider persistence can increase API costs or subscription usage.** The extension never switches credentials, changes your saved thinking level or probes a provider.

- **OpenAI:** GPT-6.3 Astra on the official Responses endpoint with a stored or environment API key uses [persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning). OpenAI's hosted clock uses a 24-hour window even for a shorter `--time`. Pi enforces the earlier limit at lifecycle checks.
- **Codex:** GPT-6.3 Astra with stored ChatGPT OAuth on `openai` or `openai-codex` uses Codex-style reasoning (`disabled` effort on the wire), scoped instructions, Pi time reminders and `goal_sleep`. This is not the hosted clock protocol.
- **Client:** Other models, custom endpoints, uncertain credentials and incompatible requests keep ordinary provider reasoning. The goal, budget, wait tool and wall deadline still work.

**Recovery.** Reloading, navigating the session tree and compacting keep the selected branch's wall deadline and budget. Pi checks the current provider again. For OpenAI, Pi restores the original hosted deadline from completed tool exchanges. If compaction removed an entire exchange, Pi keeps the deadline without repeating the tool. A missing result, a partial exchange, an unconfirmed renewal already sent to OpenAI, or a final answer ends hosted replay. Further goal turns use Client mode instead of silently starting another 24-hour window.

Only `/goal renew` authorizes an extension or a new window. Pi does not run a daemon. Deadline checks stop goal-driven continuation, not a request already in flight, a pending tool result or unrelated work.

No companion packages are required. Compatible versions of `pi-fast` and `pi-codex-compaction` skip their request changes for OpenAI and Codex persistence. They can ask `pi-goal:persistence-query:v1` on Pi's event bus with `{sessionId, provider, model, reply}`. The synchronous callback receives `openai` or `codex` during an eligible turn; no reply means no reservation.

`pi-openai-transport` can stream these requests over WebSockets. During an
active timed or token-limited goal, steering stays in Pi's queue so that usage
and deadline checks run before another turn. Streamed OpenAI rate and usage
limit codes are recognized even without an HTTP failure status.

With a compatible `pi-processes`, a timed goal lets an armed background job wake Pi instead of spending turns waiting for it. A direct, final `process_wait` result restores ordinary continuation. Jobs started under an active goal cannot automatically restart it after a stop, limit or deadline. The job still runs and its retained output remains available. Keep the host running for idle delivery; in a one-shot client, wait for required results before exiting. Without the handshake, each extension schedules its own turns.

Pi still controls tool availability and approvals. `pi-codex-tools` can change the editing tools shown to the model, `pi-dcg` can check shell launches, and `pi-insomnia` follows active runs, not idle waits. `pi-subs-usage` displays estimates; only a provider response, not a footer reading, can trigger the goal's provider-limit pause.

## Model tools

- `get_goal` returns current goal state and remaining budget.
- `goal_sleep` waits for a known external event during an active timed goal, for 1 ms to 12 hours (`duration_ms`). It returns elapsed milliseconds and the wake reason. Pending input, cancellation, navigation, a goal change or expiry interrupts it. It is model-only and does not enqueue a new turn. Use `process_wait` for managed commands when available.
- `create_goal` creates a goal only when explicitly requested and fails if one already exists.
- `update_goal` lets the model mark a goal `complete` or `blocked` only. It should mark complete only after requirement-by-requirement verification, and blocked only after the same blocker repeats for at least three goal turns. It can finalize an active, paused, usage-limited, or budget-limited goal; it rejects any change to a goal that is already `complete` or `blocked`.

`update_goal` is model-only: it remains available directly to the model with
codemode disabled, `on`, or `only`, but cannot be called from codemode scripts or
other tools through `ctx.executeTool()`. Run verification first, inspect the
results, then call `update_goal` as the only tool call in a separate final
assistant turn. `get_goal` and `create_goal` remain callable from scripts.

The extension enforces this call boundary, not the truth of the model's
verification evidence. Trusted extensions still run with the user's permissions.

### Structured script contract

`get_goal` and `create_goal` declare output schemas:

- `get_goal` returns `{ goal: summary | null }`, including a stable `null` when
  no goal exists. Its direct no-goal text stays `No goal is set.`.
- `create_goal` returns `{ goal: summary }`. It still requires an explicit
  creation request; discovery metadata is not permission to create a goal.
- `summary` contains `goalId`, `objective`, `status`, `tokensUsed`,
  `timeUsedSeconds`, `createdAt`, `updatedAt`, and optional `deadline`, `tokenBudget`,
  `remainingTokens`, `activeStartedAt`. Internal accounting ledgers,
  verification metadata and branch entries are not included.

```js
const { goal } = await tools.get_goal({});
text(goal ? { status: goal.status, remainingTokens: goal.remainingTokens } : "No goal");
```

Remove old `JSON.parse(await tools.get_goal({}))` wrappers. Direct results remain
readable JSON and the renderers retain their summaries. Invalid requests and
creation conflicts throw; scripts must catch rejection. Neither tool uses a
structured success object with `isError: true`. Legacy oversized objectives remain
inspectable without silent truncation; new objectives retain the 4,000-character
input limit.

Await `describeNamespace("goal")`, `describeTool("get_goal")`, or
`searchTools("goal budget", { namespace: "goal" })`, including with zero inline
budget. No deferred/codemode-only option or default exposure change is added.
`update_goal` remains absent from nested discovery and has no output schema.

All goal tools run sequentially. `get_goal` is **not** annotated read-only because
it refreshes and can persist usage accounting; its repeated bookkeeping is
idempotent. Creation is non-idempotent. Terminal update is destructive and
non-idempotent. All are local-only, and the annotations are advisory, not
approval or evidence verification. Pi owns aggregation of nested usage; these
snapshots do not add a second usage report.

## Behavior

Goal state is stored as immutable `pi-goal` custom session entries and reconstructed from `ctx.sessionManager.getBranch()`, so state follows Pi session branches, tree navigation, forks, and reloads.

After a successful run, the extension accounts finalized usage and proposes a
hidden `pi-goal-context` message at Pi's actionable `agent_before_settle` boundary.
Pi finishes its retry, overflow recovery, compaction, and queued work before
reaching that boundary. Pi then validates the proposed context and owns the next
request; there is no post-run `agent_end` timer or new run from `agent_settled`.
A context filter keeps only the latest message for the current active goal.
Earlier messages remain in append-only session history.

Cancellation, terminal assistant errors, and failed/cancelled automatic
compaction suppress goal continuation inside that run's settlement.
Cancellation leaves the stored goal active and does not restart it. A run that
ends in an ordinary error is retried later by a bounded, delayed continuation
(see the provider failure rules below), so an active goal never waits silently
for user input.
The compaction-failure stop survives queued steering/follow-up work and resets
only when the whole run reaches the notification-only `agent_settled` event.
Explicit new input can start work again. Use `/goal pause` to keep it paused.
Pending steering, follow-up, and user messages take priority and are not consumed
or duplicated by the goal extension.

Initial `/goal` commands, `/goal resume`, active session startup/reload, and tree
navigation retain a separate activation path because there may be no running
boundary. Tree activation waits for navigation to finish. Each activation
rechecks goal/session/branch identity, saved usage, idle state, and pending work.
A real run or a goal/session/branch transition invalidates an obsolete activation.
After cancellation or failed automatic compaction, the goal stays active but
reload and tree navigation do not restart that branch. Send new input or run
`/goal resume` to continue. Check uncertain external actions before retrying.
The wall deadline still runs while interrupted or paused.

Boundary proposals preserve other extensions' entries and continuation requests.
The incoming `context.canContinue` describes the preview before the goal message:
it can be false after a normal assistant reply. The goal's custom-message draft
makes that preview runnable; Pi checks the final preview after all handlers.
Declining goal continuation does not veto another extension's continuation.

The TUI footer shows a goal icon, a distinct state icon, and compact used/budget
token counts when a budget exists. The editor widget and `/goal status` retain
text details, including elapsed active time and token usage.
Print, JSON and RPC retain the goal lifecycle without terminal footer/widget updates.

### Footer icons

The footer starts with **󰣉** (`nf-md-bullseye_arrow`, `U+F08C9`), followed by:

| Icon | State | Nerd Font glyph |
| --- | --- | --- |
| 󰐊 | Active | `nf-md-play` (`U+F040A`) |
| 󰏤 | Paused | `nf-md-pause` (`U+F03E4`) |
| 󰌾 | Blocked | `nf-md-lock` (`U+F033E`) |
| 󰔟 | Provider usage-limited | `nf-md-timer_sand` (`U+F051F`) |
| 󰆙 | Token budget-limited | `nf-md-counter` (`U+F0199`) |
| 󰄬 | Complete | `nf-md-check` (`U+F012C`) |

For example, `󰣉 󰐊 12k/50k` is an active goal with about 12,000 tokens used
against a 50,000-token budget. Budget counts remain visible in every retained
state, including paused and limited states. Clearing the goal clears the footer.

The footer omits repeated labels and resume instructions; use `/goal status`
for details and `/goal resume` to resume. Notifications and the active-goal
widget remain in text. Icons use the terminal's default text color and carry
state by shape, not stored ANSI colors.

Start Pi with `PI_MONO_FOOTER=text pi` for plain text, such as `Goal: active 12k/50k`.
The default icons need **Nerd Font 3 or later**. Pi does not detect missing glyphs.

Provider failure handling waits until Pi's own auto-retry has finished, so a failed attempt that Pi retries successfully never stops the goal. When a run still ends in error:

- An HTTP 429 response, or error text that indicates a subscription, quota, billing, or balance limit, marks the goal `usage_limited`. Response headers, URLs, and provider/model names are not evidence.
- An authentication or permission failure pauses the goal (`paused`) with that reason on the first failed run. HTTP 401, and HTTP 403 without rate-limit wording, are authentication failures whatever the provider's wording. Error text such as "Incorrect API key provided" or "API key not valid" counts only when the failure carries no other status.
- A known HTTP status decides over the error wording: 401 is an auth failure, 403 is an auth failure unless its text names a limit, 402 and 429 are limits, and 5xx and other statuses are generic errors even if their text mentions authentication, quota, or limits. Wording decides only when the failure has no status, or for HTTP 400, which some providers use for bad keys and low balances.
- Other errors, such as timeouts, server errors, or dropped streams, continue the goal automatically after 30 seconds, then after 2 minutes. A warning shows the error category and next retry without copying provider diagnostics. A third consecutive failed run on the same provider/model pauses the goal (`paused`) without claiming a usage limit. A successful response or a provider/model switch restarts the count, and a new run, `/goal pause`, or a session change cancels a pending retry. This also covers `retry.enabled: false` or `retry.maxRetries: 0`, where a single transient failure does not pause the goal. With Pi's default retries, a provider that stays down costs at most three runs of four requests each before the goal pauses.

This prevents automatic continuation from retrying indefinitely after provider limits such as 5-hour subscription caps. When the budget is exhausted or a provider limit is detected, a visible `pi-goal-event` notice is saved to model context without requesting a wrap-up turn. The model can act on that notice during a request independently started by Pi, the user, or another extension; the notice itself does not spend more tokens.

### Token accounting and attribution

The goal counts reported tokens from finalized assistant messages, tool results,
standalone usage entries (including cache warming), compactions, and branch
summaries. Failed or cancelled calls count when Pi persists their usage.
Nested tool usage is already aggregated by Pi onto the parent tool result and
is counted once, not by walking nested calls. Cached input tokens count too.
This is a token budget, not a currency or provider-quota budget.

`pi-codex-image-gen` backend counters in renderer `details.usage` are
informational, not normalized Pi usage entries. The goal does not scrape them
or estimate charges. Subscription image quota and unknown image costs remain
unknown, not zero; goal budgets do not enforce them. Image usage normalization
and typed web extraction are explicitly deferred until their provider/data/usage
contracts are approved.

Virtual-model selections do not change that rule: Pi records the physical
assistant's usage, and codemode classifier usage is aggregated onto its parent
tool result. Do not assume a raw `ctx.modelRegistry.classify()` call inside a
router creates a session usage entry. The goal cannot charge an unrecorded
result. Paid automatic routers need an explicit,
single-count attribution contract before they can be treated as budget-safe;
do not infer free classification from an unchanged goal total. Classifier
judgments are not completion evidence or permission to bypass approvals.

The accounting interval starts at the goal's creation/replacement entry and
ends when it is replaced or cleared on that branch. Earlier work is excluded,
including entries before creation with the same timestamp. Entries need valid
timestamps within the interval and no later than the scan time.
As in earlier v1 releases, **pause stops continuation, not accounting**:
work while paused, limited, blocked, or complete is still charged to the
retained goal. Clear or replace the goal before doing unrelated work.
Completion reports are snapshots of finalized usage at completion.

Accounting uses raw branch history, not the model-context projection. Compacted
or context-omitted billed attempts still count. Reloads and forks retain the
inherited entry-ID ledger; divergent branch work is not imported. A tree
summary's own usage belongs to the destination branch. Navigating back before
work was done restores that branch's earlier total, not a session-wide spend cap.

Schema-v1 mutations remain compatible; no migration or session rewrite is needed.
Previously accounted assistant tokens and IDs are retained. The next scan
backfills newly supported usage entries once, so old goals may show higher
totals or reach their budgets after upgrading.

Budget enforcement scans saved usage at turn end, before settlement, after
compaction/tree navigation, on reload, before scheduled continuation, and when
goals are queried or changed. To detect usage saved between turns, a
session-scoped one-second poll checks for branch changes
while idle. It does not make provider requests. A budget notice updates visible
state and model context **without requesting another model turn**.

### Idle cache warming

The extension requests `stop` at an idle warming decision when the retained
goal has a wall deadline or token budget or is `budget_limited`/`usage_limited`. It never requests
`warm`, changes Pi's settings, or overrides decisions for no-goal sessions or
unbudgeted, non-limited goals. Pi uses the last handler that returns an action;
a later extension can explicitly override this stop.

This policy is idle-only. It does not intercept every provider request, cancel
in-flight warming, or stop streaming-phase warming. Any persisted warming usage
within the goal interval is still accounted.

## Examples

Simple goal:

```text
/goal update the README with installation instructions
```

Budgeted goal:

```text
/goal --budget 50000 refactor the parser and run the test suite
```

Pause and resume:

```text
/goal pause
/goal resume
```

Branch behavior: goal mutations are stored on the current session branch. If you use `/tree`, `/fork`, or `/clone`, Pi Goal reconstructs the goal from that branch only, so divergent branches can have different goal state.

## Configuration

v1 has no user-facing goal configuration. Automatic continuation is enabled for active goals and stops when the goal is paused, blocked, complete, usage-limited, budget-limited, cleared, or when pending user messages exist.

Environment flags:

| Flag | Description |
| --- | --- |
| `PI_OFFLINE=1` | Disables install/update telemetry. |
| `PI_TELEMETRY=0` | Disables install/update telemetry. |

## Troubleshooting

- If continuation does not start, run `/goal status` and confirm the goal is `active`.
- If a goal stops unexpectedly, check whether the run was cancelled, failed, or hit a token budget/provider limit. Usage-limit pauses may include a provider reset hint. Budget/provider notices do not start another request; the goal remains `budget_limited` or `usage_limited` until explicitly resumed, cleared, or finalized during later work. A goal paused for repeated provider errors or failed authentication says so in its notice; fix the provider or switch model, then `/goal resume`.
- If context appears stale after tree navigation or reload, run `/goal status`; branch state is reconstructed from the active branch.
- In print/JSON modes, commands and tools work, but interactive confirmations/editors are unavailable.

## Limitations

- Token budget is enforced after finalized usage is saved. It stops goal-driven continuation, not an in-flight provider call, Pi's own recovery, user-requested work, or another extension's continuation. Usage that a provider/tool does not report cannot be counted.
- Usage-limit handling is best-effort via HTTP responses and assistant error messages; provider transports vary in how much structured limit information they expose.
- Automatic continuation is session-local, not a background daemon.
- Oversized stored objectives (over 4,000 characters) are not automatically continued or silently truncated. Edit the objective before resuming.

## Development and validation

From the monorepo root:

```bash
npm ci
npm run check --workspace packages/pi-goal
npm test --workspace packages/pi-goal
npm run pack:dry-run --workspace packages/pi-goal
PI_GOAL_ALL_SUBSETS=1 node --import tsx --test tests/persistent-goal.test.mjs
npm audit --omit=dev
```

The session-contract suite uses real Pi loading, tool dispatch, provider
serialization, and session trees with synthetic goals and mocked provider
traffic. It checks direct and nested calls, codemode discovery, termination,
reloads, model changes, and branch reconstruction without live credentials or
provider requests.

The optional subset sweep runs the eight companions above in every subset, in forward and reverse order, with and without `pi-goal`. It uses explicit SSE, synthetic HTTP responses, policy decisions and sleep inhibition, and real managed shell processes. The `pi-openai-transport` tests exercise active WebSocket sessions separately.

Accounting regressions also cover multi-level metered codemode calls, failed
results, mocked cache warming and remote compaction, branch summaries, context
omissions, inherited fork histories, and tool-only budget exhaustion. The warming
tests load the compaction/reasoning hooks in both orders and verify that idle
refreshes do not change saved reasoning state.

The settlement suite exercises the production extension in real Pi sessions
with bounded mocked responses. It covers cancellation (including retry and
pre-settlement cancellation), successful/exhausted retries, compaction
success/failure, canonical context edits, user queues, extension ordering,
terminal tools, startup/resume/reload, replacement, forks, tree navigation, and
TUI/print/JSON/RPC bindings. It also advances controlled timers after settlement
to detect an obsolete timer that would restart the run. No live credentials are
used; HTTP responses are mocked and WebSocket traffic is blocked.

Run the focused lifecycle smoke test from the monorepo root:

```bash
node --import tsx --test packages/pi-goal/tests/settlement-contract.test.mjs
node --import tsx --test tests/persistent-goal.test.mjs
```

Footer smoke test with a Nerd Font Mono: create a budgeted goal, pause it, and
resume it. Check the distinct play/pause icons and retained budget numbers.
Check blocked, usage-limited, budget-limited, and complete icons in retained
sessions, then clear the goal and check that its status disappears. Repeat at
narrow/wide widths and after light/dark theme changes; `/goal status` must still
show text details.

Before publishing, also run the root validation loop:

```bash
npm run validate
```

## Security and privacy

Pi packages execute arbitrary code with your user permissions. Install only from sources you trust.

`pi-goal` does not require API keys and does not read provider credentials. Goal state is stored in local Pi session entries and goal objectives may be sent to the active model as hidden continuation context. Do not put secrets, credentials, tokens, or private data into goal objectives.

Install telemetry runs at most once per version. Set `PI_TELEMETRY=0` to opt out. See [SECURITY.md](./SECURITY.md) for the full security model and reporting instructions.
