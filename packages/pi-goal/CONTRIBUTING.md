# Contributing

## Development setup

Run these commands from `packages/pi-goal`:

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
pi install -l /path/to/pi-mono/packages/pi-goal
pi
```

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-goal
```

## Pull request checklist

- Run `npm run check`.
- Run `npm test`.
- Run `npm audit --omit=dev`.
- Run `npm run pack:dry-run` and check the file list.
- Update `README.md` if user-facing behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit machine-specific paths, session files, API keys, tokens, or local Pi settings.

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- When changing model tool parameters, update the Typebox schema, runtime validation, README tool docs, and tests together.
- Treat persisted mutation shapes, custom message types, command names, and tool names as public interface.
- Preserve branch-scoped semantics: reconstruct state from `ctx.sessionManager.getBranch()` and avoid global process state that crosses sessions unexpectedly.
- Bound model-visible context growth; hidden continuation context should stay compact and stale continuation messages should be filtered.
- Treat goal objectives as untrusted user text and encode them before embedding in continuation prompts.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
