# pi-codex-transport

Change direction while GPT-6 is still answering in Pi. Type a correction and press **Enter**. Instead of waiting for the original answer to finish, you can get a revised reply in the same conversation.

## Install

Use **Pi 1.12.0** and Node.js 22.19.0 or later. On other Pi versions the extension leaves transport and steering to Pi.

Before the first npm release, [run from a local checkout](#development). Once published, install with:

```bash
pi install npm:pi-codex-transport
```

### Try a correction

Each reply can consume API credit or subscription quota, including the part of the original answer generated before the correction.

1. In Pi, use `/model` to select `gpt-6.3-astra` or another eligible GPT-6 model with your [usual login](#supported-connections).
2. Ask: “Plan a migration from PostgreSQL to Redis for session storage. Compare the rollout options.”
3. While Pi is working, type “Keep PostgreSQL instead. Show how to expire old sessions without another service.” Press **Enter**.
4. After the reply, run `/codex-transport` to [check how Pi handled the correction](#checking-a-reply).

[Controls](#controls) · [Troubleshooting](#troubleshooting) · [Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-codex-transport](./banner.png)

- **Steer a running reply** — Pi normally queues your correction until the next turn. With [OpenAI steering](https://developers.openai.com/api/docs/guides/steering), the model can act on it at the next safe point in the response.
- **Keep your login** — use Codex, Sign in with ChatGPT or an OpenAI API key. No extra account or Codex CLI is needed.
- **Send less history** — when the conversation and request settings still match, Pi can send just the new messages and tool results over the same WebSocket.
- **Keep both turns** — Pi records each response and its usage separately. Tool approvals, execution and results stay in Pi.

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
| `--codex-transport auto` | Default. Use WebSockets and send eligible steering immediately. |
| `--codex-transport socket` | Use WebSockets but wait for Pi's next turn to send corrections. |
| `--codex-transport off` | Leave the provider and queue alone. Pi may itself use WebSockets. |

### Checking a reply

Run `/codex-transport` in interactive Pi to see the mode and **last event**. The mode alone does not confirm that a correction went out early.

| Last event | What happened |
| --- | --- |
| `automatic successor` | OpenAI started a reply to the correction. Pi used it for the next turn instead of sending the correction again. |
| `tool continuation` | OpenAI needed a tool result first. Pi sent the result without repeating the accepted correction. |
| `WebSocket delta` | Pi sent only new items on an existing connection. This can happen without steering. |
| `WebSocket` | Pi sent a full request over the socket. |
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
extension's socket. Cache warming and standalone summarization are not
conversation continuations.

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
- **`pi-fast`:** the parent requests the selected tier; an automatic successor
  inherits it. Toggle Fast **before** sending a correction to use the new tier
  on a fresh request. The server may deliver a different tier.
- **`@mocito/pi-goal`:** timed and token-limited goals use normal Pi steering so the
  clock, usage limits and persistence rules run before another request.
- **`pi-processes` and `pi-codex-tools`:** normal input notifications, process
  waits, grammar tools, approvals and dispatch remain in Pi.

No companion is required. An older or incompatible request hook can disable
early delivery without disabling ordinary WebSocket streaming.

## Troubleshooting

**The correction waited until the next turn.** Check the Pi version, model,
startup flag and Pi's `transport` setting. Try a short text-only correction
on a new task. Images, automatic compaction, persistent reasoning and
unrecognized request hooks can prevent early delivery. If OpenAI explicitly
rejects a correction, Pi keeps it queued. You do not need to send it again.

**Pi used HTTP or sent the full history.** A proxy or network policy can
block WebSocket connections. After a failed connection attempt, the extension
waits one minute before trying again. A new connection needs the full
history. If OpenAI explicitly rejects a cached response ID, the extension
can send one full request (`WebSocket full replay`).

**“OpenAI delivery uncertain”** means the server may already have accepted
work. The extension stops the run instead of guessing or silently resending.
Inspect the latest response, tool results and pending messages. Withdraw
obsolete input before resuming; resend only what is still needed. This also
applies if credentials, model, tools or history change after acceptance.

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
pi -e ./packages/pi-codex-transport/index.ts
```

See [Contributing](./CONTRIBUTING.md) for offline tests and optional live checks.

## License

[MIT](./LICENSE)
