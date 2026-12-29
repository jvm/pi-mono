# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-skillful`.

## Optional local smoke test

To test a local installation, replace `<test-project>` and `/path/to/pi-mono` with your paths. Then run:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-skillful
pi
```

Then run `/skillful` inside Pi.

To test the extension for one session without changing your settings, run:

```bash
pi -e /path/to/pi-mono/packages/pi-skillful
```

## Pull request checklist

For prompt changes, also run the shared real-session contracts from the monorepo root:

```bash
node --import tsx --test tests/structured-prompts.test.mjs
```

These load both Skillful and Scout through Pi's SDK, inspect serialized provider requests and session history, and exercise the toggle editor wrapper. They use disposable profiles, synthetic credentials, temporary reference directories, and mocked provider responses; they do not use a live model or existing user settings. Coverage includes extension load order, explicit prompt overrides, hidden skill invocation, codemode, reload, resume, fork/tree navigation, and providers that collapse system updates.

## Coding guidelines

- Keep extensions small and focused.
- Prefer Pi's documented extension APIs and TUI primitives over private internals.
- Preserve explicit skill invocation even when a skill is hidden from model auto-discovery.
- Be careful when writing project settings. If `.pi/settings.json` would become empty after removing `skillful`, delete it instead.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).

## Pi terminal contract tests

From the monorepo root, run `node --import tsx --test tests/tui-contracts.test.mjs`
alongside the package tests. `tests/TUI_AUDIT.md` records coverage, known host
limitations, and the disposable-profile physical-terminal acceptance procedure.
