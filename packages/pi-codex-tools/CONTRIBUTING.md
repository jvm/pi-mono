# Contributing

## Development setup

Run these commands from the repository root:

```bash
npm install
npm run -w packages/pi-codex-tools check
```

Pi loads the TypeScript files directly. You do not need a build step.

## Pull request checklist

- Run `npm run -w packages/pi-codex-tools check`.
- Run `npm test -w packages/pi-codex-tools`.
- Run `npm audit --omit=dev`.
- Run `npm run -w packages/pi-codex-tools pack:dry-run` and check the file list.
- Update `README.md` if user-visible behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit API keys, tokens, auth headers, local settings, or provider configuration containing secrets.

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
