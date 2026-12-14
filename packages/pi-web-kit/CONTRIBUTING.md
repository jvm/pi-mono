# Contributing

## Development setup

Run these commands from `packages/pi-web-kit`:

```bash
npm install
npm run check
npm test
```

Pi loads the TypeScript files directly. You do not need a build step.

## Local testing

To test a local installation, replace `<test-project>` and `/path/to/pi-mono` with your paths. Then run:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-web-kit
pi
```

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-web-kit --web-provider-fetch markdown_new --print "Fetch https://example.com"
```

## Pull request checklist

- Run `npm run check`.
- Run `npm test`.
- Run `npm audit --omit=dev`.
- Run `npm run pack:dry-run` and check the file list.
- Update `README.md` if user-facing behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit machine-specific paths, API keys, tokens, or provider config containing secrets.

## Coding guidelines

- Keep `extensions/index.ts` focused on Pi tool registration and move reusable implementation details into `src/`.
- When changing tool parameters, update the Typebox schema, runtime validation, README parameter docs, and tests together.
- Treat provider names, config keys, env vars, and cache semantics as public interface; changes to defaults or precedence are breaking changes.
- Validate and normalize external URLs before provider calls.
- Bound network work: use shared limits, timeouts, and concurrency helpers for new provider integrations.
- Keep tool `details` compact; full result text belongs in tool content and should remain bounded by `truncateText()`.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
