# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-codex-tools`.

## Coding guidelines

- Keep model capability checks explicit and conservative; never switch on model names alone.
- Keep raw grammar input separate from JSON tool arguments.
- Add regression coverage for parser, path-safety, mutation, or model-switching changes.
- Preserve OpenAI Codex attribution when changing adapted parser or grammar behavior.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Pi terminal contract tests

From the monorepo root, run `node --import tsx --test tests/tui-contracts.test.mjs`.
The suite uses actual regular/fullscreen tool shells, theme invalidation, resize,
Unicode and host-owned output padding. See `tests/TUI_AUDIT.md` for remaining
physical-terminal and export acceptance checks.
