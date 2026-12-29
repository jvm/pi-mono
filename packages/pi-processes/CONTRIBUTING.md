# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-processes`. Use native PTY bindings on a supported platform. Linux CI is required. Maintainers can run the [manual macOS workflow](../../.github/workflows/macos-processes.yml) and must verify macOS before release.

## Optional live test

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

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- Keep process ownership and input approvals independent from rendering.
- Treat config keys and environment variables as public interface; changes to defaults or precedence are breaking changes.
- Test both pipe and PTY execution, cancellation, and process-group cleanup.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
