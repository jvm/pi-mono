# pi-openai-transport

**Send less history between tool calls. Steer GPT-6 while it works.**

When Pi reads a file, edits code and runs tests, it can reuse one OpenAI
WebSocket and send only what changed. That can [cut the wait between tools](#where-it-can-be-faster).
If the model heads in the wrong direction, type a correction and press
**Enter** instead of waiting for the reply to finish.

Keep your [OpenAI API key, Sign in with ChatGPT or Codex login](#supported-connections).
You don't need the Codex CLI or a new account.

## Install

Use **Pi 1.12.0** and Node.js 22.19.0 or later. On other Pi versions the
extension leaves transport and steering to Pi.

```bash
pi install npm:pi-openai-transport
```

Start Pi or run `/reload`. No setup or warmup command is needed. To try the
extension from source instead, see [Development](#development).

**Usage and privacy:** Steering can start a second billed response. If the
connection drops during a tool call, [server warmup](#server-warmup-and-parallel-requests)
can use input tokens. To skip that extra request, start Pi with
`--openai-transport-server-warmup off`. See [install reporting and opt-out](#security-and-privacy).

### Try it

1. Select an available GPT-6 model such as `gpt-6.3-astra` in `/model`. Leave Pi's `transport` on `auto`.
2. Ask: “Compare three ways to expire old sessions in PostgreSQL.”
3. Ask a follow-up: “Show the SQL for the simplest option.”
4. Run `/openai-transport`. If **Reused** and **Incremental requests** both increased, Pi sent just the follow-up on the same connection.

To try **live steering**, ask for a detailed migration plan. While Pi is
working, type “Skip the migration. Show how to roll back instead.” Press
**Enter**. An `automatic successor` in [the status report](#checking-a-reply)
means OpenAI started the corrected reply without Pi resending your message.

[Performance](#where-it-can-be-faster) · [Controls](#controls) · [Troubleshooting](#troubleshooting) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-openai-transport](./banner.png)

- **Send less history** — when the conversation and request settings match, [WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode/) lets Pi send only new items, even across a series of tool calls.
- **Recover during long tools** — if a connection drops after a tool call, Pi can prepare the next connection while the tool runs. [Server warmup](#server-warmup-and-parallel-requests) can use input tokens.
- **Steer a running reply** — Pi normally queues your correction until the next turn. With [OpenAI steering](https://developers.openai.com/api/docs/guides/steering), the model can act on it at the next safe point in the response.
- **Keep both turns** — Pi records each response and its usage separately. Tool approvals, execution and results stay in Pi.

### Where it can be faster

The biggest opportunity is between tool calls. On a persistent connection,
[OpenAI can keep the conversation in memory](https://openai.com/index/speeding-up-agentic-workflows-with-websockets/)
instead of processing the same text from scratch each time. Small savings
can add up over dozens of calls. This works without `pi-fast` and doesn't
change the model's processing tier.

[OpenAI reports](https://developers.openai.com/api/docs/guides/websocket-mode/)
up to **roughly 40% faster end-to-end execution** on runs with **20+ tool calls**.
Our shorter test measured the wait after one tool call, not the time to
finish a long task.

In our **single-tool Pi test**, the median wait for the first text after a tool
result was **1.60 s over WebSockets vs 1.93 s over HTTP**. First calls and
follow-ups were slower overall. All 12 repeat WebSocket requests sent only new items:
the median request was about **0.5 KB of JSON instead of 41 KB**. These are
uncompressed sizes, not token savings. Codex can compress HTTP requests.

<details>
<summary>Measurements by login and test method</summary>

Median seconds, **HTTP streaming → WebSocket**, from Pi turn start to the
first tool call on the initial turn or first text on subsequent turns:

| Login | First tool call | After tool result | Follow-up |
| --- | ---: | ---: | ---: |
| OpenAI API key | 2.18 → 1.97 | 1.48 → 1.33 | 2.68 → 1.89 |
| Sign in with ChatGPT | 3.60 → 3.45 | 2.07 → 1.68 | 2.92 → 3.01 |
| Codex | 2.63 → 3.20 | 1.97 → 2.01 | 2.31 → 3.27 |
| All logins | 3.00 → 3.15 | 1.93 → 1.60 | 2.48 → 2.73 |

Pi 1.12.0, `gpt-6.3-astra`, low thinking, roughly 8,000 synthetic input
tokens, one lookup tool and one follow-up. Two matched runs per login and
transport, reversing the order, for 36 responses. Fresh processes, no
preconnect, Fast or compaction. The comparison used explicit `sse` versus
this extension in `auto`, **not** stock Pi's default Codex transport, which
can already use WebSockets. The sample is too small to predict a speedup
for a particular task, network or account.

</details>

## Controls

| What you want | Default action while Pi is working |
| --- | --- |
| Change the current task | **Enter** sends a steering message. Eligible text can go to OpenAI immediately. |
| Wait until the agent finishes | **Alt+Enter** queues a follow-up (**Ctrl+Q** on Windows and WSL). |
| Stop the run | **Esc** aborts the run. It cannot undo completed tool actions. |

Steering is **not cancellation**. The first response can still finish or
request a tool. Clearing the queue cannot recall text already sent to OpenAI.

| Pi startup flag | Effect |
| --- | --- |
| `--openai-transport auto` | Default. Use WebSockets and send eligible steering immediately. |
| `--openai-transport socket` | Use WebSockets but wait for Pi's next turn to send corrections. |
| `--openai-transport off` | Leave the provider and queue alone. Pi may itself use WebSockets. |

### Connection warmup

**Just send your prompt.** If Pi needs a new direct connection, it starts
connecting to OpenAI while it prepares the request. Later turns reuse the
open WebSocket when possible. This TLS setup makes no model request. Neither
TLS setup nor server warmup runs automatically at startup, while you type or
while Pi is idle.

To change the defaults, add this section to Pi's `settings.json` and reload:

```json
{
  "openaiTransport": {
    "mode": "auto",
    "warmup": "auto",
    "serverWarmup": "auto",
    "multiplex": "auto"
  }
}
```

`mode` accepts the same values as `--openai-transport` above. For `warmup`:

| Value | When Pi starts connecting |
| --- | --- |
| `auto` (default) | As soon as Pi resolves the account for a submitted turn, before it finishes preparing the request. |
| `manual` | Only `/openai-transport warm` starts a connection early. Otherwise Pi waits until the request is ready. |
| `off` | Always wait until the request is ready. Disable the manual command too. |

Startup flags override saved settings. For example, `pi --openai-transport-warmup off`
disables warmup for one session without disabling WebSocket reuse or live steering.
Warmup skips proxies. In offline mode, only manual warmup is available.

If you want a head start **before** submitting a prompt, `/openai-transport warm`
is still available in `auto` and `manual`. It can refresh your login and opens
a TLS connection for up to 30 seconds. It sends no prompt.

### Server warmup and parallel requests

Both features are automatic. They solve different problems:

- **A connection drops while a tool runs.** After a completed GPT-6 tool
  request, Pi can use the remaining tool time to prepare a replacement
  connection on any of the three logins. It sends `generate: false` with
  previously submitted instructions and tool declarations, not the user
  conversation or tool result. OpenAI returns no generated answer but can
  report **input token usage**. Pi records it as `openai-transport-prewarm`.
  The next request uses the prepared prefix only if it matches. Pi never
  waits for preparation or sends it on a healthy connection.
- **Two requests are ready at once.** With an OpenAI API key, compatible
  SDK requests during a Pi turn can share the socket using `stream_id`
  (multiplexing). Each gets its own reply; only Pi's main request continues
  the conversation. This doesn't start extra tasks or parallelize sequential
  tool calls. Both ChatGPT logins reject `stream_id`, so concurrent requests
  there use Pi's normal transport.

Set `serverWarmup` or `multiplex` to `off` to disable either feature.
For one launch, use `--openai-transport-server-warmup off` or
`--openai-transport-multiplex off`. Setting `warmup` to `manual` or `off`
also disables server warmup. To keep automatic TLS setup without extra
preparation requests, change **only** `serverWarmup` to `off`.

Server warmup skips Fast tiers, automatic compaction, pending corrections,
unrecognized request hooks and requests that can't use incremental history.
Multiplexing requires the same active Pi session, abort signal, model,
credentials, upgrade headers (including timeout) and proxy settings.
Requests with a separate signal or disabled continuation stay separate.

### Checking a reply

Run `/openai-transport` in interactive Pi. **Steering at request start** shows
whether the last request was eligible for live input. `queued (extension check)`
means Pi kept control of delivery, for example because a request hook can
change the input or a goal has a budget. A later change of account, proxy
or settings can still prevent an eligible request from accepting a correction.

**Opened** counts successful upgrades,
including **prewarmed** connections where TLS setup started early. **Reused** counts later
turns on an existing socket, even when Pi sent the full history.
**Server preparations** counts completed warmups adopted on a replacement
socket. **Parallel requests** counts requests sent on named streams.

**Incremental requests** counts requests OpenAI linked to a previous response.
**JSON bytes avoided** compares those requests with full WebSocket requests.
It excludes automatic replies that needed no request and cache misses that
required a full replay. **HTTP fallbacks** shows the count and last reason.
These counters reset on reload, branch navigation or a session change.

Check the **last event** to see how Pi handled a correction:

| Last event | What happened |
| --- | --- |
| `automatic successor` | OpenAI started a reply to the correction. Pi used it for the next turn instead of sending the correction again. |
| `tool continuation` | OpenAI needed a tool result first. Pi sent the result without repeating the accepted correction. |
| `WebSocket delta` | Pi sent only new items on an existing connection. This can happen without steering. |
| `WebSocket` | Pi sent a full request over the socket. |
| `WebSocket full replay` | OpenAI rejected a cached response ID. Pi sent the full history once. |
| `HTTP fallback` | Pi sent the request over HTTP instead of a WebSocket. Live steering was unavailable for this request. |

## Supported connections

| Pi provider | Authentication | WebSocket endpoint |
| --- | --- | --- |
| `openai` | OpenAI API key | `wss://api.openai.com/v1/responses` |
| `openai` | `/login openai` → Sign in with ChatGPT | `wss://api.openai.com/v1/responses` |
| `openai-codex` | `/login openai-codex` → ChatGPT OAuth for Codex | `wss://chatgpt.com/backend-api/codex/responses` |

GPT-5 and GPT-6 models on these built-in Responses routes can use WebSockets.
Live steering is for eligible single-agent GPT-6 requests. Availability depends
on the model and account. This extension never switches billing routes or
substitutes an API key for a subscription.

Pi's own `transport` setting is separate from the extension flag. `"sse"`
disables the extension's socket even in `auto` mode. `"auto"` and
`"websocket-cached"` allow incremental requests when history matches;
`"websocket"` sends full ordinary requests.
Automatic successors and required tool continuations always use the same
connection as their parent. With caching disabled the extension retains no
connection for an unrelated later turn.

The adapter checks the host version and session at runtime. Unsupported hosts,
custom endpoints, virtual selections, custom streaming providers and calls
outside the agent loop use Pi's own transport. Explicit conversation state,
non-streaming requests and requests without `store: false` do not use the
extension's socket. Pi's cache warmer and standalone summarizer keep their
own transport. They must not read or replace the conversation's continuation.

### What goes out early

The extension observes the original queue **after** Pi's input hooks and
prompt expansion. It sends only the next selected batch of plain user text.
Pi still delivers, displays and persists each message normally. `one-at-a-time`
and `all` remain Pi decisions. Follow-ups, images, extension messages, oversized
input and requests with unknown message or request transforms wait for Pi.
In particular, an image never bypasses Pi's resize or blocking policy.

An accepted steer is not yet a new turn. Pi first finishes the parent, including
its normal approvals and tool execution. For a tool pause, the extension sends
the requested results once and does not repeat the accepted text. For an
automatic successor, it checks the parent link, actual Pi delivery, request
settings and serialized history before consuming the new response. It never
runs a tool itself.

## Long sessions and optional extensions

- **`pi-codex-compaction`:** OpenAI rejects steering on requests with automatic
  `context_management`, even if no checkpoint is produced. Below the configured
  threshold, compatible versions defer automatic compaction for a steerable
  request. At the threshold or with unknown usage, compaction wins. An already
  linked successor retains the parent's settings. Saved encrypted checkpoints,
  manual `/compact` and Pi's recovery compactor remain available. Use `socket`
  to keep the companion's usual automatic policy on every eligible request.
  Automatic compaction permits incremental requests until a checkpoint changes
  the history. Pi then sends the new window in full. Explicit server checkpoints
  and portable summaries use separate, one-shot HTTP requests.
- **`pi-fast`:** the parent requests the selected tier; an automatic successor
  inherits it. Toggle Fast **before** sending a correction to use the new tier
  on a fresh request. The server may deliver a different tier.
- **`@mocito/pi-goal`:** timed and token-limited goals use normal Pi steering so the
  clock, usage limits and persistence rules run before another request.
- **`pi-processes` and `pi-codex-tools`:** normal input notifications, process
  waits, grammar tools, approvals and dispatch remain in Pi.

No companion is required. Some releases predate the live steering safety
check, including `pi-fast` 0.5.0, `@mocito/pi-goal` 0.6.0, `pi-processes`
0.6.0 and `pi-codex-compaction` 0.4.1. With those versions, Pi still uses
WebSockets but queues corrections until the next turn. For live steering,
use companion releases that support `pi-openai-transport`.

## Troubleshooting

**The correction waited until the next turn.** Check the Pi version, model,
startup flag and Pi's `transport` setting. Try a short text-only correction
on a new task. Images, automatic compaction, persistent reasoning and
unrecognized request hooks can prevent early delivery. If OpenAI explicitly
rejects a correction, Pi keeps it queued. You do not need to send it again.

**Pi used HTTP or sent the full history.** A proxy or network policy can
block WebSocket connections. After a failed connection attempt, the extension
waits one minute before trying again. A new connection needs the full
history unless Pi has prepared a matching prefix. If OpenAI explicitly rejects a cached response ID, the extension
can send one full request (`WebSocket full replay`).

**“OpenAI delivery uncertain”** means the server may already have accepted
work. The extension stops the run instead of guessing or silently resending.
Inspect the latest response, tool results and pending messages. Withdraw
obsolete input before resuming; resend only what is still needed. This also
applies if credentials, model, tools or history change after acceptance.

**Return to Pi's default behavior.** Start Pi with `--openai-transport off`
for one session, or run `pi remove npm:pi-openai-transport` and restart Pi.

**Still stuck?** [Open an issue](https://github.com/jvm/pi-mono/issues) with
your Pi and Node.js versions, login type, transport settings and a synthetic
example. Include the counters from `/openai-transport`, not session files,
headers or raw messages. [Report security issues privately](./SECURITY.md).

## Security and privacy

Only a live socket holds continuation state. A reload, branch switch or fresh
connection uses Pi's projected history, including applicable provider-encrypted
reasoning signatures. Encryption does not protect the rest of the session file.
The extension writes no separate transcript or credential file.

At startup, install reporting sends the package name, version and runtime
information to `mocito.dev` once per version. Disable it with `PI_TELEMETRY=0`
or `"enableInstallTelemetry": false` in Pi's global settings.
See [Security](./SECURITY.md) for network limits, proxy support and data handling.

## Development

To try the extension for one session without installing it, run these commands
from the repository root:

```bash
npm ci
pi -e ./packages/pi-openai-transport/index.ts
```

See [Contributing](./CONTRIBUTING.md) for offline tests and optional live checks.

## License

[MIT](./LICENSE)
