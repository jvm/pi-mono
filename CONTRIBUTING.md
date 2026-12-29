# Contributing

## Development

Use Node.js and npm matching the root `package.json`. Run commands from the repository root. `npm ci` installs the pinned Pi development libraries. You do not need a global Pi installation, a paid plan or provider credentials for automated checks. The pin identifies the test environment, not a minimum runtime version.

**Local checks.** Start with the affected workspace. For example:

```bash
npm ci
npm run -w packages/pi-goal check
npm test -w packages/pi-goal
npm run -w packages/pi-goal pack:dry-run
```

Inspect the packed file list. Run relevant root tests separately with `node --import tsx --test tests/persistent-goal.test.mjs` or the appropriate test file. See the [validation matrix](AGENTS.md#validation-matrix) and package guides for additional checks. Use `PI_TELEMETRY=0` when testing locally. Some packages need Python 3, FFmpeg or native PTY support; see their development notes.

Review `git diff --stat` and `git diff --check`. Docs-only changes normally need no build or tests. Run `npm run validate:packages` for index changes, and `npm run validate` for shared scripts, workflows, security-sensitive changes and migrations. After staging, run `node scripts/check-privacy.mjs`; pass `--list` locally to locate flagged files.

**CI.** Required checks run on Linux, including `npm run validate`, process tests and the isolated `npm run test:host`. Run these suites sequentially on one host; their OAuth fixtures share port 1455. For macOS-specific changes, request the manual **macOS process tests** workflow in your PR. You do not need a Mac.

**Optional acceptance.** Use disposable profiles and synthetic inputs. Physical terminals, devices, live providers and paid services are not contribution prerequisites. Get explicit permission and agree on a request budget before consuming quota. Report what you could not verify; a maintainer can coordinate additional testing.

## Documentation

- Start with the result the user needs. Give one action per step.
- Keep command names, configuration keys, and examples exact.
- Put development and release instructions after the user guide.
- Include a version only when it affects setup, compatibility, a known limit, or a measurement.
- Record release history in the package changelog.
- Explain project decisions and evidence, not private conversations, local tool preferences or account history.

## Pull requests

Use a topic branch in your fork or the upstream repository. Target the upstream `main` branch. Keep each pull request focused on one change. Follow the code of conduct in the package directory. Preserve existing credits and license notices. Discuss new package names, scopes, attribution and required dependencies with maintainers before implementation.

- Summarize the change.
- List the checks you ran and their results.
- Include regression coverage for behavior changes. For optional integrations, verify standalone behavior and the benefit with companions present in either load order.
- Explain security and privacy effects for changes to configuration, providers, network access, authentication, logs, or packaging.

## Security checklist

- Do not commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.
- Keep package `files` arrays explicit and review `npm pack --dry-run` output before release.
- Document any new external data flow, telemetry, cache behavior, or local file access.
- Redact secrets from logs, test fixtures, snapshots, examples, and error output.
- Use synthetic paths and accounts. Check commit metadata, screenshots, embedded binary paths and session-derived filenames before sharing them. Use a public contact alias or a GitHub noreply address if preferred.
- Prefer least-privilege GitHub Actions permissions and set `persist-credentials: false` on checkout unless a job must push.

## Vulnerabilities

Please do not report vulnerabilities in public issues. See [SECURITY.md](./SECURITY.md).
