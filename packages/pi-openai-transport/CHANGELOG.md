# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-30

### Added

- Stream supported GPT-5 and GPT-6 requests over WebSockets with an OpenAI API key, Sign in with ChatGPT or Codex. Send only new items when the conversation and settings match.
- Steer a running GPT-6 response. Keep Pi's normal queue when live steering is unavailable.
- Keep separate usage for each response and continue after tool calls without sending an accepted correction twice. Stop on uncertain delivery instead of silently resending a request.
- Start TLS automatically while Pi prepares a submitted request. No warmup command or extra model request is needed.
- Save defaults in Pi's `openaiTransport` settings. Override them with `--openai-transport` and the warmup and multiplexing flags.
- Inspect live steering eligibility, socket reuse, incremental requests, JSON bytes avoided, full replays and HTTP fallback reasons with `/openai-transport`.
- Prepare a replacement connection during tool execution after a disconnect. Record input usage from `generate: false` separately. Set `openaiTransport.serverWarmup` to `off` to skip this request.
- Multiplex compatible concurrent API-key requests without sharing conversation history. Set `openaiTransport.multiplex` to `off` to keep them separate.
- Coordinate steering with server compaction, Fast mode and goal limits. Preserve encrypted reasoning and checkpoint replay through Pi's session history.
- Allow verified incremental requests during automatic server compaction. Start a new chain when a checkpoint changes the history.
