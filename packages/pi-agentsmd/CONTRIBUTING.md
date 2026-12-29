# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-agentsmd`.

## Optional live test

To test a local installation, replace `<test-project>` and `/path/to/pi-mono` with your paths. Then run:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-agentsmd
pi
```

Then run `/init` inside the test project to verify AGENTS.md generation.

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-agentsmd --print "list your commands"
```

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- Treat command names and flags as public interface; changes are breaking changes.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
