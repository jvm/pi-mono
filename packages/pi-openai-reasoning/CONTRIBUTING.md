# Contributing

## Development setup

Run these commands from the repository root:

```bash
npm run -w packages/pi-openai-reasoning check
npm test -w packages/pi-openai-reasoning
npm run -w packages/pi-openai-reasoning pack:dry-run
```

## Pull request checklist

- Enable only models that you have verified.
- For protocol changes, add a regression test that uses Pi. Run the optional live smoke test in the README.
- Keep provider requests out of the regular test suite.
- Do not commit credentials, sessions, or local paths.
- Update the README, changelog, and security policy when the change affects them.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
