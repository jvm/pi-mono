# pi-codex-transport

Change direction while GPT-6 is still answering. Send an ordinary Pi steering
message and OpenAI can switch to it at a safe output boundary, without waiting
for the original answer to finish. Pi keeps both turns, their usage and any
tool results in your session.

## Get started

This version targets **Pi 1.12.0** and Node.js 22.19 or later. To try the
unpublished workspace, run these commands from the repository root:

```sh
npm ci
pi -e ./packages/pi-codex-transport/index.ts
```

1. Select an eligible model, for example `gpt-6.3-astra`, with `/model`.
   Keep your usual login. No extra key or separate transport login is needed.
2. Ask a question that takes some reasoning. While Pi is answering, send a
   correction with **Enter**. Use **Alt+Enter** for a follow-up that should
   wait until the agent finishes instead.
3. Use `/codex-transport` to see the mode and last transport event. An
   **automatic successor** means Pi consumed the response that OpenAI started
   for the queued input. A **WebSocket delta** means Pi sent only new items
   on the existing connection.

Steering is **not cancellation**. The first response can still finish or
request a tool. A successor is another generated response and can consume
additional API credit or subscription quota. Clearing the queue cannot recall
text already transmitted. To stop the run, use Pi's normal abort control.

## Supported connections

| Pi provider | Authentication | WebSocket endpoint |
| --- | --- | --- |
| `openai` | OpenAI API key | `wss://api.openai.com/v1/responses` |
| `openai` | `/login openai` → Sign in with ChatGPT | `wss://api.openai.com/v1/responses` |
| `openai-codex` | ChatGPT OAuth for Codex | `wss://chatgpt.com/backend-api/codex/responses` |

GPT-5 and GPT-6 models on these built-in Responses routes can use WebSockets.
Live steering is for eligible single-agent GPT-6 requests. Availability depends
on the model and account. This extension never switches billing routes or
substitutes an API key for a subscription. It does not use a private Codex
protocol or require the Codex CLI.

## Controls

| Pi startup flag | Effect |
| --- | --- |
| `--codex-transport auto` | Default. Use WebSockets and offer eligible steering immediately. |
| `--codex-transport socket` | Use WebSockets but leave all steering to Pi's usual queue. |
| `--codex-transport off` | Leave the provider and queue alone. Pi may itself use WebSockets. |

Pi's `transport: "sse"` takes precedence. `auto` and `websocket-cached` allow
verified incremental requests; `websocket` sends full ordinary requests.
Automatic successors and required tool continuations always use the same
connection as their parent. With caching disabled the extension retains no
connection for an unrelated later turn.

The adapter checks the host version and session at runtime. Unsupported hosts,
custom endpoints, virtual selections, custom streaming providers and calls
outside the agent loop use Pi's own transport. Explicit conversation state,
non-streaming requests and requests without `store: false` do not use the
extension's socket. Cache warming and standalone summarization are not
conversation continuations.

## What goes out early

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
- **`pi-goal`:** timed and token-limited goals use normal Pi steering so the
  clock, usage limits and persistence rules run before another request.
- **`pi-processes` and `pi-codex-tools`:** normal input notifications, process
  waits, grammar tools, approvals and dispatch remain in Pi.

No companion is required. An older or incompatible request hook can disable
early delivery without disabling ordinary WebSocket streaming.

## Recovery and privacy

Before any frame is sent, a failed connection can fall back to the same Pi
HTTP request. A rejected cached response ID can trigger one full request.
An explicit steering rejection leaves the original message in Pi's queue.

**“OpenAI delivery uncertain”** means the server may already have accepted
work. The extension stops the run instead of guessing or silently resending.
Inspect the latest response, tool results and pending messages. Withdraw
obsolete input before resuming; resend only what is still needed. This also
applies if credentials, model, tools or history change after acceptance.

Only a live socket holds continuation state. A reload, branch switch or fresh
connection uses Pi's projected history, including applicable provider-encrypted
reasoning signatures. Encryption does not protect the rest of the session file.
No separate transcript or credential file is written. Install telemetry can be
disabled with `PI_TELEMETRY=0` or `enableInstallTelemetry: false`.

[Security and limits](./SECURITY.md) · [Testing](./CONTRIBUTING.md) ·
[OpenAI steering guide](https://developers.openai.com/api/docs/guides/steering)
