# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-insomnia`. Tests inject the sleep inhibitor; neither macOS nor systemd is required.

## Optional live test

To test a local installation, replace `<test-project>` and `/path/to/pi-mono` with your paths. Then run:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-insomnia
pi
```

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-insomnia --print "list loaded extensions"
```

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- Avoid adding commands or tools unless they are necessary; the default package behavior should remain automatic when installed.
- Treat config keys and environment variables as public interface; changes to defaults or precedence are breaking changes.
- Keep macOS-specific power-management behavior isolated so future platform backends can be added without changing extension wiring.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
