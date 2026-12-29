# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-web-kit`. Mock provider calls in automated tests.

## Optional live test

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

## Coding guidelines

- Keep `extensions/index.ts` focused on Pi tool registration and move reusable implementation details into `src/`.
- When changing tool parameters, update the Typebox schema, runtime validation, README parameter docs, and tests together.
- Treat provider names, config keys, env vars, and cache semantics as public interface; changes to defaults or precedence are breaking changes.
- Validate and normalize external URLs before provider calls.
- Bound network work: use shared limits, timeouts, and concurrency helpers for new provider integrations.
- Keep tool `details` compact; full result text belongs in tool content and should remain bounded by `truncateText()`.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
