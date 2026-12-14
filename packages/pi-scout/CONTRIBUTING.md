# Contributing

## Development setup

Run these commands from `packages/pi-scout`:

```bash
npm install
npm run check
```

Pi loads the TypeScript files directly. You do not need a build step.

## Local testing

To test a local installation, replace `<test-project>` and `/path/to/pi-mono` with your paths. Then run:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-scout
pi
```

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-scout --print "list your tools"
```

## Pull request checklist

For prompt changes, also run the shared real-session contracts from the monorepo root:

```bash
node --import tsx --test tests/structured-prompts.test.mjs
```

These load both Scout and Skillful through Pi's SDK and inspect serialized provider requests and session history. They use disposable profiles, synthetic credentials, temporary reference directories, and mocked provider responses; they do not contact Git remotes, use a live model, or change existing Scout records. Coverage includes stale-reference pruning, section removal, extension load order, explicit prompt overrides, codemode, reload, resume, fork/tree navigation, and providers that collapse system updates.

- Run `npm run check`.
- Run `npm audit --omit=dev`.
- Run `npm run pack:dry-run` and check the file list.
- Update `README.md` if user-facing behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit machine-specific paths, API keys, tokens, or provider config containing secrets.

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- When adding tools, update Typebox schemas, runtime validation, README parameter docs, and tests together.
- Treat config keys, environment variables, and command names as public interface; changes to defaults or precedence are breaking changes.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
