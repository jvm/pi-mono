# Contributing

## Development setup

Run these commands from `packages/pi-processes`:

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
pi install -l /path/to/pi-mono/packages/pi-processes
pi
```

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-processes --print "list loaded extensions"
```

## Pull request checklist

- Run `npm run check`.
- Run `npm audit --omit=dev`.
- Run `npm run pack:dry-run` and check the file list.
- Update `README.md` if user-facing behavior changes.
- Update `CHANGELOG.md` for notable changes.
- Keep examples and paths generic; do not commit machine-specific paths, API keys, tokens, or provider config containing secrets.

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- Keep process ownership and input approvals independent from rendering.
- Treat config keys and environment variables as public interface; changes to defaults or precedence are breaking changes.
- Test both pipe and PTY execution, cancellation, and process-group cleanup.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
