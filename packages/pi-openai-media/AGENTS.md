# pi-openai-media

## Invariants

- Inspect only regular files in trusted workspaces. Decode the same private snapshot the user approves.
- Keep analysis approval per call. Never use session auth or billing fallback.
- Bound decoder and network work. Never pass model strings to a shell.
- Never return binary media, file IDs, prompts or raw provider errors in tool details.

## Validation

Run package check, tests and pack:dry-run. Exercise generated fixtures with FFmpeg. Use mocked Responses and Files endpoints; live calls require separate approval.
