# Contributing

## Development setup

Run these commands from the repository root:

```bash
npm ci
npm run -w packages/pi-codex-sound check
npm test -w packages/pi-codex-sound
npm run -w packages/pi-codex-sound pack:dry-run
```

Pi loads the TypeScript files directly. You do not need a build step.

## Local testing

To test the extension for one session without changing your settings, replace `/path/to/pi-mono` with your path. Then run:

```bash
pi -e /path/to/pi-mono/packages/pi-codex-sound
```

Use a test account or a history you can share with your chat provider. Ask Pi to call `codex_sound_list` with `limit: 1`. An empty history is a valid result. This checks the login and the service without generating audio.

Only with explicit approval, ask Pi to generate one two-second sound effect. Check that the WAV decodes as two seconds of non-silent stereo audio and that the saved files are private. Use `codex_sound_result` with the returned task ID to verify recovery without another generation. If the outcome is unclear, check history instead of submitting another request.

## Pull request checklist

- Run the commands in [Development setup](#development-setup) and check the packed file list.
- Update `README.md` if user-facing behavior changes.
- Update `SECURITY.md` if data flow, credentials, or network access changes.
- Update `CHANGELOG.md` for notable changes.
- Use synthetic replies in tests. Do not commit tokens, account IDs, real task IDs, signed links, or generated clips.

## Coding guidelines

- Register Pi tools in `extensions/index.ts`. Put reusable code in `src/`.
- Do not add a hosted tool to the allowlist without a security review.
- Do not add automatic retries for generation.
- Treat tool names, parameters, and output paths as public interfaces.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
