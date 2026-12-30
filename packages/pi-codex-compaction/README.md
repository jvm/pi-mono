# pi-codex-compaction

Continue a long conversation in Pi without waiting for a separate summary on every checkpoint. Supported OpenAI and Codex models can compact during an ordinary response. Use `/compact` to make a checkpoint before a large task.

## Install

```bash
pi install npm:pi-codex-compaction
```

Load this package **after extensions that change provider requests**. Extensions that run later can add incompatible fields.

Run `/server-compaction status` to check the selected model and configured modes.

## Manual compaction

| Command | What happens |
| --- | --- |
| `/compact` | Prefer a server checkpoint. If unavailable, use Pi's standard summarizer. |
| `/compact server` | Require a server checkpoint. On failure, leave history intact without starting a second request. |
| `/compact local` | Use Pi's standard summarizer, without a server checkpoint request. |
| `/compact Focus on unresolved questions` | Give Pi's standard summarizer custom instructions. |

These are Pi's built-in commands, not a second command family. Only the exact
words `server` and `local` select a method. **Local does not mean offline**:
Pi's summarizer can call a paid model and receives `local` as an instruction
when you use that selector. Pi can reject a small or already compacted session
before the extension runs.

To make bare `/compact` use Pi's summarizer instead, put
`"serverCompaction": { "manual": "local" }` in Pi's `settings.json`.
This does not turn off automatic server checkpoints.

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## How it works

![pi-codex-compaction](./banner.png)

- **On by default** for eligible GPT-5/GPT-6 requests on `openai` and `openai-codex`.
- Uses your existing ChatGPT subscription login or API-key authentication without
  changing providers, models, credentials, or billing mode.
- Preserves Pi's effective tools, streamed text, tool continuations, and Fast tier.
- Saves checkpoints on the session branch for reload and continuation.
- When you switch models or providers, the first incompatible turn can make
  **one additional request to the original model** for a readable handoff.
  [How to disable it and what gets shared](#switching-providers-and-switching-back).
- Tries one explicit server checkpoint before Pi's standard threshold or overflow
  recovery. Idle and speculative checkpoint requests are **off by default**.

### Codemode and compatibility

Isolated host tests cover zero-inline-budget discovery, deferred activation,
reload and checkpoint replay. Consumed structured intermediates do not enter conversation
history unless the script prints them. Hidden/model-only tools stay outside
nested discovery.

**Reasoning effort with compaction:** Pi can send the thinking level as
`configuration_update` input items on both routes. The public API rejects any request that
contains both such an item and `context_management` (HTTP 400, "The
'configuration_update' item type is not supported with compaction"; verified
live). On every request where this package adds `context_management`, it removes
those items and sends the latest effort as top-level `reasoning.effort`. Pi has
already mapped that value to the model's API vocabulary (`low` to `max`, or
`none` when thinking is off). The model runs at the level you chose, and the
same rewrite on every compacted request keeps the input prefix stable for
prompt caching. Any effort token is accepted, so a new level does not turn
compaction off; the server validates it. An update with any other field is not
rewritten, and that request is sent unchanged without `context_management`.
With `/server-compaction off`, Pi's payload, including its updates, is sent as
is. No host serializer or private API is patched.

Caching cost: changing the top-level effort can reduce prompt cache reuse. In live Pi
1.5.2 runs with a 1000-token threshold, requests that kept the previous effort
reused the cached prefix (for example 3,920 of 4,049 input tokens), and each
request with a new effort read 0 cached tokens. Over six- and seven-turn scripts
that changed effort on most turns, 23-25% of input tokens were cached, against
61-76% with `/server-compaction off` (which keeps Pi's updates but does not
compact). If you switch effort often in a short session, compare cache usage
with `/server-compaction off` before assuming compaction saves tokens.

If the API still returns that 400 (for example because a later extension adds an
update after this one), automatic compaction pauses for the session and the
failed turn is retried once without `context_management`. Other failures are not retried.

**Inline tools:** the extension adapts `additional_tools` automatically.
A stable namespace base keeps tools available during compaction; later inline
updates retain their original positions and preserve cached prefixes. Each
compaction starts a fresh base from Pi's current tool state. There is no
tool-strategy setting or opt-in.

## Controls and thresholds

Use the standard endpoint for `openai` or `openai-codex`. A saved `off` setting on the current session branch takes precedence over the default.

The extension skips requests that specify experimental persistent reasoning, the `persistent` effort, or a reasoning deadline. It does not replay or renew provider deadlines.

When `pi-goal` advertises OpenAI or Codex persistence, automatic request adaptation and checkpoint replay are skipped regardless of extension order. Client-only timed goals retain ordinary compaction. No companion extension is required.

With `pi-openai-transport` in `auto`, a steerable GPT-6 request below the
threshold omits `context_management`: OpenAI rejects steering when that field
is present. At or above the threshold, or when Pi cannot estimate usage,
automatic compaction takes priority. An already linked successor keeps the
parent's projection. Saved checkpoints still replay; `/compact` and recovery
are unchanged. Use `--openai-transport socket` for WebSockets without this
deferral. Matching turns can still send only new items over the WebSocket
until a checkpoint changes the history. Explicit server checkpoints and
portable summaries use their own HTTP requests. Pending user work takes
precedence over a prepared background checkpoint.

```text
/server-compaction status
/server-compaction off
/server-compaction on
/server-compaction on 100000
```

Commands persist the mode and optional token threshold on the current session
branch, not in global or project settings. `on` without a number uses the startup
threshold, or the default when none was supplied.

`--server-compaction` defaults to true.
`--server-compaction-threshold 100000` supplies a startup threshold.
Saved command settings take precedence.

The default threshold is 60% of Pi's local trigger
(`contextWindow - reserveTokens`), including per-model reserve overrides. This
is a headroom heuristic, not an OpenAI-prescribed optimal threshold. Explicit
thresholds must be integers of at least 1,000 and below Pi's local trigger.
Invalid or too-late thresholds leave ordinary inference unchanged.

Very small thresholds can compact repeatedly within one response and increase
latency and token use. Do not use the 1,000-token protocol-test threshold for
ordinary long sessions.

### Explicit checkpoints and optional background work

These are the defaults in Pi's `settings.json`. You can set just the fields you
want to change. Pi merges trusted project settings with your global settings.

```json
{
  "serverCompaction": {
    "manual": "server",
    "recovery": true,
    "portableHandoff": true,
    "retainUserTokens": 0,
    "maxRetainedImages": 8,
    "background": "off",
    "backgroundPercent": 50,
    "idleSeconds": 30
  }
}
```

`/server-compaction off` stops **all new server checkpoints** and portable
handoffs on that branch. It does not disable Pi's summarizer.
Leave Pi's `compaction.enabled` on for preflight, recovery and background work.

- **Recovery.** With `recovery: true`, Pi checks the estimated size of a new
  prompt and its images against the selected model's remaining budget before
  sending it. This includes the first ordinary prompt after resume or a switch
  to a smaller window. The prompt stays out of the checkpoint. Pi handles tool
  continuations, queued inputs, threshold crossings and overflow retries through
  its own compaction hooks. Set `recovery: false` to skip preflight and new
  recovery requests. This does not disable manual or in-stream checkpoints.
- **Retention.** Explicit requests compact the older history and leave a recent
  suffix in Pi, using `compaction.keepRecentTokens` and model overrides. Tool
  results stay with their calls. `maxRetainedImages` (0–64) moves older image
  groups into the compacted prefix; the newest group can exceed this soft cap.
  It does not limit images sent for compaction. Pi's `images.blockImages` is
  honored. To keep early objectives verbatim, set `retainUserTokens` (0–4096).
  Up to eight distinct whole plain-text user messages that fit the estimated
  budget are replayed before the encrypted checkpoint, oldest first. This is
  not semantic fact extraction. It can repeat old instructions and uses context.
- **Idle.** Set `background: "idle"` to prepare a checkpoint after `idleSeconds`
  (1–3600) with no pending work. Preparation starts at `backgroundPercent`
  (10–95) of Pi's **local** trigger, below that trigger. A ready checkpoint can
  be applied at the next ordinary prompt. A timer never interrupts the agent.
- **Speculative.** `"speculative"` also permits preparation during a tool
  sequence. A later turn boundary can accept the result and retain everything
  added since it started. An intervening in-stream checkpoint wins. Stale
  results are discarded. Both background modes require a trusted project and
  limit attempts to one per checkpoint window in the active session.

Explicit compaction uses a separate streaming Responses request ending in
`compaction_trigger` (RemoteCompactionV2). It uses the selected model and Pi's
provider and authentication, not `/responses/compact`. It sends the projected
prefix, not the agent's full system prompt or tool definitions. It does **not**
run other extensions' ordinary context or request transforms. If you rely on
those for redaction, disable the separate requests (`manual: "local"`,
`recovery: false`, `portableHandoff: false`, `background: "off"`) and avoid `/compact server`.

Each explicit request can consume quota, even if cancelled or discarded.
Preparation is held in memory only. If a checkpoint is needed while preparation
is running, the extension waits for it instead of sending a duplicate. Failed
bare or recovery requests can still incur Pi's standard summarization cost.
No speedup is guaranteed. Start with the foreground defaults.

## How continuation works

The extension adds
`context_management: [{ type: "compaction", compact_threshold: ... }]`,
`store: false`, and `stream: true` to eligible ordinary requests. This in-stream
path needs no separate request. Compatible requests retain Pi's grammar
tools, hidden loadouts, reasoning options, and Fast settings.

For inline tool declarations, the extension derives the initial visible
function/custom tools from the provider's exact serialization and supplies them
in top-level namespaces, removing that redundant leading declaration from input.
It keeps later `additional_tools` items and all system messages in place.
Later additions and updates to inline-only tools do
not change the top-level base. A changed, removed or hidden base tool starts a
new base with the current effective loadout.

Pi folds the effective tool state into its system checkpoint after compaction.
The next request uses that current state as a new namespace base. Keeping an
older base across checkpoints was tested and rejected: it preserved some cache
but lost an inline-only tool during a later compacted response.

Text streams normally. After successful completion, the extension commits a
Pi compaction entry at `turn_end`, before the next assistant response. It stores
the latest encrypted checkpoint and the exact provider output following it.
On subsequent requests, it replaces the readable fallback and the retained
assistant's serialized items with that checkpoint and output suffix. Later
tool results and messages remain. While automatic adaptation is active, native
inline positions are preserved. When automatic mode is off or adaptation is
unavailable, current leading inline declarations are moved after the checkpoint,
before its output suffix, to repair replay from existing sessions.

Before adopting an in-stream checkpoint, the extension verifies the retained assistant
through the configured provider's public `streamSimple` / `onPayload` boundary.
This is a local serialization-only operation: it stops before transport, uses no
real credential, blocks fetch, and adds no model request or usage. It does not
import Pi's internal serializers or locate host files on disk. A serialization
failure leaves history intact.

The original transcript stays in the session file. Reload and tree navigation
use the selected branch, not a global cache. Turning the mode off stops requesting
new checkpoints but still replays a compatible saved checkpoint while the
extension remains loaded.

Successful in-stream adoption avoids a separate Pi compaction lifecycle, including between
tool continuations. It does **not** promise zero server-side delay or concurrent
inference during the server's compaction pass. It does not set `background: true`.

## Support and recovery

Authentication stays with Pi. `openai-codex` uses its own ChatGPT login.
On `openai`, **Sign in with ChatGPT** uses plan quota; an OpenAI API key
uses separate API billing. The extension never changes Pi's selected provider
or transfers credentials. A handoff can use quota on the original route.
Both methods use `/responses`. Eligibility does not guarantee that the server
accepts both `context_management` and `compaction_trigger` on a given account.

| Route | Behavior |
| --- | --- |
| `openai` + `openai-responses` at `https://api.openai.com/v1` | ChatGPT sign-in or API key. Existing live checks and their model coverage are recorded in the benchmark. |
| `openai-codex` + `openai-codex-responses` at `https://chatgpt.com/backend-api` | ChatGPT login. Live `gpt-6.3-astra` checks cover WebSocket tool continuation, cached turns, SSE, reload and recall. |
| Custom endpoints, Azure, third-party providers, other APIs, routed model mismatch | No server checkpoints or encrypted replay. They can receive a readable handoff. |

Virtual-model selections are also ineligible, including when their physical
dispatch returns to the same OpenAI model. The selected virtual model alone
does not identify the physical request or its credentials.
Existing checkpoints use readable context rather than opaque
replay. Pi's ordinary routed context-limit checks and standard compaction remain
available; no checkpoint identity is inferred from the payload's model name.

Live checks do not cover every GPT-5/GPT-6 variant.
Model eligibility is not proof of account availability.
The extension does not change the default model.

- Requests with unmappable inline tools, non-effort `configuration_update`, `compaction_trigger`, an existing
  `context_management`, stateful continuation, truncation, background processing,
  or enabled multi-agent mode are not opted in.
- Inline tools need the automatic namespace base. Inline-only requests
  lost tool access in direct Responses tests without Pi, before client replay.
  Unknown tool shapes, conflicting namespaces, foreign top-level declarations,
  missing effective loadouts, and inline tool declarations totaling over 4 MiB
  leave ordinary inference unchanged. Images and conversation history do not
  count toward this tool limit.
- Keep Pi's normal automatic compaction enabled. If neither server method
  supplies a usable checkpoint, Pi's standard recovery remains available.
- Context limits are checked on the **new** route. Incompatible encrypted
  checkpoints are never transferred between models. A
  session that is already too large may still need Pi's standard summarizer.
- Failed, cancelled, malformed, oversized, or unsupported output does not
  replace history. Cancellation, recognized network failures, HTTP 408, 429,
  and 5xx leave automatic mode enabled for the next eligible request. Other
  failed attempts pause it until `/server-compaction on` or reload. The extension does
  not issue an extra paid retry or switch credentials; Pi owns its own retries.
- Adoption supports reasoning, single-text assistant messages, function/custom
  calls, and compaction items. Other output shapes leave history intact.
- Replay requires the same provider, model, endpoint, auth mode, credential and relevant
  headers. Credential rotation, including OAuth refresh, conservatively uses
  the readable excerpt rather than an unverified checkpoint. New excerpts omit
  the hidden prompts that `@narumitw/pi-goal` uses to continue work or request a
  final summary. Visible messages and saved excerpts stay unchanged.
- Edits or transforms of the retained assistant prevent stale raw replay. The
  fallback is a bounded excerpt, **not a complete summary**. Edits to history
  already compacted cannot retroactively change an opaque checkpoint.
- Pi cannot measure the opaque checkpoint's token footprint natively. Local
  context estimates are not exact server-context measurements.
- Cache warming is stopped only when the last ordinary request actually enabled
  automatic compaction. Turning the toggle off does not make an already-cached
  automatic request safe to replay; a new ordinary non-automatic request clears
  that restriction. Unrelated providers retain their normal warming behavior.
- Cache reuse is a measured optimization, not a guarantee. Additive inline
  changes preserve the base; changes to that base or a new compaction epoch can
  invalidate cached prefixes. Stable subsequent requests can reuse cache again.
  The extension preserves Pi's existing affinity/cache fields and does not
  enable explicit-cache options rejected by the tested ChatGPT sign-in route.
- In-stream usage stays on the ordinary assistant response. An adopted explicit
  checkpoint records its separate usage once on the compaction entry. Pi's
  totals may not include discarded requests. Bounded success diagnostics stay
  local; they contain timing and size counters, not conversation content.

### Switching providers and switching back

Changing models cancels background preparation but spends no quota by itself.
Even `openai` and `openai-codex` with the same model ID cannot exchange
encrypted checkpoints. With `portableHandoff` on (the default in trusted projects):

1. The first turn on a different model or provider, including its automatic
   preflight, can ask the **original model** to summarize the active checkpoint.
   This adds latency and can consume its quota. The original route gets the
   checkpoint and a fixed prompt, not the new question, tools or later turns.
2. Pi saves the **plaintext summary** on the branch and sends it with recent
   conversation to the new provider. It asks for objectives, constraints,
   verified facts, references, hypotheses and open work. Check important facts
   against the sources; the model can omit or misstate them.
3. Later turns, reloads and other destinations reuse that handoff. Switching
   back restores the original encrypted checkpoint and intervening turns if
   the checkpoint is still active and its credential binding matches. A newer
   checkpoint or standard Pi summary replaces it on that branch.

Set `"serverCompaction": { "portableHandoff": false }` in Pi's `settings.json`
to stop generating and substituting handoffs. This does not erase stored text.
With handoffs off, a changed source credential, an unavailable source, or a
failed request, Pi uses the **limited excerpt** instead. It keeps at most the
first 4,000 and last 8,000 characters of serialized text; facts in the middle
can be missing. Pi warns in the UI. A sent request is not retried automatically
on that branch, even after cancellation or reload. Successful handoff usage is
recorded separately as `portable_handoff`.

Manual `/compact` commands never initiate a handoff. They can use one already
saved. On unsupported providers Pi handles compaction and `/compact server`
cancels. On the other eligible OpenAI route `/compact server` can build a new
checkpoint from a saved handoff, never from foreign ciphertext. If you compact
before the first turn and no handoff exists, Pi's summarizer can only see the
excerpt and recent history.

### Recovering a session that reports missing tools

Stop an active goal's continuation loop with `/goal pause`, if applicable.
Turning `/server-compaction off` stops new automatic checkpoints, but older
package versions still replay a saved checkpoint with declarations before it;
the command alone does not repair that case.

With the fixed package loaded, compatible saved checkpoints replay with the
current inline tools after the checkpoint. Reload the extension, then test one
harmless tool call before resuming work. Without the fix, start a fresh session
with server compaction off, or navigate to an entry before the faulty checkpoint,
turn server compaction off on that branch, and use standard `/compact`.
Do not delete or edit the original session file.

## Compatibility with older checkpoints

Existing `openai` automatic checkpoints retain their original credential
binding. For older checkpoints the extension checks the original assistant or
recorded model selection before requesting a handoff. If it cannot identify
the route, it uses the excerpt. Old RemoteCompactionV2 checkpoints
are not migrated. Session files are not rewritten.

Pi owns the Codex connection. This extension does not restore direct backend
requests, beta headers, private serializers or event-bus adapters. Fast and
grammar integrations use the ordinary Pi pipeline on both routes.

Pi 1.6 and later handle Codex reasoning updates without a separate extension.
See **Reasoning effort with compaction** above for Pi's own effort updates
together with automatic compaction.

## Validation and measured results

Tests use real Pi sessions with mocked transport to cover effective loadouts,
streaming, tool continuations, checkpoint ordering, branches, reloads,
cancellation, credential changes, context edits, provider round trips and
portable handoffs, manual selectors, preflight,
image budgets, idle and speculative adoption, and the standard compaction
safety net. The loading regression test packs the actual
npm tarball and loads it outside the checkout with only declared runtime
dependencies—no physical Pi peers. It uses the shipped bundled host's embedded
module mapping, not just the ordinary SDK's filesystem aliases. It checks CLI
flag registration and checkpoint adoption, tool continuation, and reload in
print, JSON, and RPC modes.

A small live subscription test with `gpt-6-astra` verified checkpoint adoption,
replay, and synthetic fact recall. At a deliberately low 1,000-token threshold,
automatic mode used two requests versus four for standard Pi. The first answer
completed sooner, but overall elapsed time and reported token use were higher.
That protocol test did not measure long-session streaming continuity and does
not establish cost or latency savings.

In a checkout, `tests/AUTOMATIC_BENCHMARK.md` contains the measurements, limits,
and Codex source comparison. `tests/benchmark-automatic.mjs` is an explicitly
gated live test and is not run by `npm test`. Live testing requires approval to
consume usage; use synthetic text, not private session history or images.

```bash
npm run -w packages/pi-codex-compaction check
npm test -w packages/pi-codex-compaction
npm run -w packages/pi-codex-compaction pack:dry-run
```

Run the additional **offline** host contracts against an installed
Pi SDK through its public entry point:

```bash
PI_COMPACTION_HOST_ENTRY=/path/to/pi-coding-agent/dist/index.js \
  npm test -w packages/pi-codex-compaction
```

The additional host suites mock all transport. They check native function/grammar declarations,
namespaced calls, calls before and after checkpoints, tool removal/redefinition,
mode-off, reload, branches, codemode-hidden tools, multiple compaction epochs,
cache-prefix stability, user-fact recall and Pi's threshold safety net.
Host suites are skipped by ordinary `npm test` unless the host entry is supplied.
Run `npm run test:host` from the repository root to include these additional
host suites and the native inline serializer contracts.

Earlier subscription comparisons reproduced inline tool loss and tested
full-snapshot alternatives. The selected implementation instead keeps native
system/tool history intact and preserves a stable namespace base between
checkpoints. The comparison harness retains rejected alternatives for research;
the published extension has one automatic implementation. Measurements in
`tests/AUTOMATIC_BENCHMARK.md` distinguish cache gains from unavoidable resets
and do not claim a globally optimal cost or latency result.

Before releasing, also install the candidate tarball outside the checkout with
host-peer installation suppressed, then load it through the installed Pi CLI.
`pi -ne -e /path/to/installed/package --offline --help` must show both
`--server-compaction` flags without loading errors or host-dependency warnings.
Never add Pi peers to the candidate directory to make this smoke test pass.

For an approved TUI smoke test, cross the configured threshold in a synthetic
session, then check facts from earlier turns and a tool continuation. Check replay
after `/reload`, mode-off, and branch navigation. Successful adoption should
not start Pi's separate compaction lifecycle.

For inline tool declarations, check a harmless tool call in a fresh synthetic
session, after several server checkpoints, and after reloading a saved checkpoint.
Automatic mode must promote the leading namespace base without moving later inline updates.
With automatic mode off, leading declarations must follow the saved checkpoint.
Tool results must remain after their calls. Keep standard Pi compaction enabled.
Use the actual installed host for this smoke test, not only the pinned development
SDK: their tool serialization differs.

References:

- [OpenAI compaction guide](https://developers.openai.com/api/docs/guides/compaction)
- [ChatGPT subscription inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [Subscription restrictions](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Reasoning-update restrictions](https://developers.openai.com/api/docs/guides/deployment-checklist)

Install telemetry is best-effort, once per version. Disable it with
`PI_OFFLINE=1`, `PI_TELEMETRY=0`, or `enableInstallTelemetry: false`.
