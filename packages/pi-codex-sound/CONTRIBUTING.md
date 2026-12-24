# Contributing

Run these commands from the repository root:

```bash
npm run -w packages/pi-codex-sound check
npm test -w packages/pi-codex-sound
npm run -w packages/pi-codex-sound pack:dry-run
```

## Test requirements

- Use synthetic replies. Do not require a ChatGPT login or real recordings.
- Remove tokens, account IDs, task IDs and signed links from fixtures and reports.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
