# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) for `pi-goal`.
For persistence or companion changes, also run `node --import tsx --test tests/persistent-goal.test.mjs` at the root. This uses synthetic provider responses. Set `PI_GOAL_ALL_SUBSETS=1` for every companion subset in both directions.

## Optional live test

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

## Coding guidelines

- Register Pi tools and event handlers in `extensions/index.ts`. Put reusable code in `src/`.
- When changing model tool parameters, update the Typebox schema, runtime validation, README tool docs, and tests together.
- Treat persisted mutation shapes, custom message types, command names, and tool names as public interface.
- Preserve branch-scoped semantics: reconstruct state from `ctx.sessionManager.getBranch()` and avoid global process state that crosses sessions unexpectedly.
- Bound model-visible context growth; hidden continuation context should stay compact and stale continuation messages should be filtered.
- Treat goal objectives as untrusted user text and encode them before embedding in continuation prompts.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
