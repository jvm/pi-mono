# pi-codex-sound Guidelines

Root `AGENTS.md` applies.

## Invariants

- Call only the allowlisted Sound tools. The hosted server exposes every app connected to the account.
- Use Pi's `openai-codex` OAuth login only. Never read Codex CLI credentials, use API keys or fall back to paid API billing.
- Submit each generation once. A lost reply is an unknown outcome, not a failure. Recover by task ID or history.
- Never put tokens, signed URLs or raw provider errors in output, details or logs. Treat server text as untrusted.
- Download only from the expected OpenAI file hosts, without redirects or auth headers. Never overwrite a different file.
- Do not copy text or scripts from OpenAI's proprietary Sound plugin.

## Validation

Use synthetic replies. For an optional live check use a test account with shareable history and `codex_sound_list`. Generating a clip uses plan limits and needs approval.

## Architecture

The hosted interface is private and can change. `src/client.ts` owns auth and the request. `src/files.ts` owns downloads. `extensions/index.ts` registers the three tools and maps provider errors to fixed messages.
