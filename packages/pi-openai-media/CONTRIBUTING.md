# Contributing

## Development setup

Install FFmpeg and ffprobe for the test that uses a synthetic recording.
Run these commands from the repository root:

```bash
npm run -w packages/pi-openai-media check
npm test -w packages/pi-openai-media
npm run -w packages/pi-openai-media pack:dry-run
```

## Test requirements

- Do not require paid credentials or external media for tests.
- Check that protocol fixtures, approval messages, and documented limits agree.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
