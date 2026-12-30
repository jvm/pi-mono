# Changelog

## [Unreleased]

### Added

- Start TLS automatically while Pi prepares a submitted request. No warmup command or extra model request is needed.
- Save `codexTransport.mode` and `codexTransport.warmup` in Pi settings. Choose `auto`, `manual` or `off` for warmup, or override it with `--codex-transport-warmup`. Use `/codex-transport warm` for an optional earlier start.
- Inspect socket reuse, incremental requests, JSON bytes avoided, full replays and HTTP fallback reasons with `/codex-transport`.
- Prepare a replacement connection during tool execution after a disconnect. Record input usage from `generate: false` separately. Set `codexTransport.serverWarmup` to `off` to skip this request.
- Multiplex compatible concurrent API-key requests without sharing conversation history. Set `codexTransport.multiplex` to `off` to keep them separate.

### Changed

- Allow verified incremental requests during automatic server compaction. Start a new chain when a checkpoint changes the history.

## [0.1.0] - 2026-12-30

### Added

- Steer a running GPT-6 response in Pi with Codex, Sign in with ChatGPT or an OpenAI API key. Keep Pi's normal queue when live steering is unavailable.
- Stream supported GPT-5 and GPT-6 requests over WebSockets and send only new items when the conversation and settings match.
- Keep separate usage for each response and continue after tool calls without sending an accepted correction twice.
- Coordinate steering with server compaction, Fast mode and goal limits. Preserve encrypted reasoning and checkpoint replay through Pi's session history.
- Inspect the last transport event with `/codex-transport` and select `auto`, `socket` or `off` at startup. Stop on uncertain delivery instead of silently resending a request.
