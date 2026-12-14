# Contributing

## Development setup

Run these commands from the repository root:

```bash
npm install
npm run -w packages/pi-fast check
```

Pi loads the TypeScript files directly. You do not need a build step.

## Pull request checklist

- Run `npm run -w packages/pi-fast check`.
- Run `npm test -w packages/pi-fast`.
- Run `npm audit --omit=dev`.
- Run `npm run -w packages/pi-fast pack:dry-run` and check the file list.
- Update `README.md` if user-visible behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit API keys, tokens, auth headers, local settings, or provider configuration containing secrets.

## Coding guidelines

- Keep provider/model capability checks explicit and conservative.
- Preserve the off-by-default, session-local behavior.
- Add a regression test when changing request rewriting or toggle state.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
