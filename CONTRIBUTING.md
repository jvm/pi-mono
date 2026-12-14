# Contributing

## Development

Use a Node.js version that matches the range in the root `package.json`. All workspaces test against the same Pi release. See `devDependencies` and the root lockfile for the exact version. This version identifies the test environment. It does not set a minimum Pi version or guarantee compatibility with other hosts.

Run these commands from the repository root before you open a pull request. For documentation changes only, run `git diff --check` instead.

```bash
npm ci
npm run validate
```

See the package README and `AGENTS.md` for smoke tests and release checks.

## Documentation

- Start with the result the user needs. Give one action per step.
- Keep command names, configuration keys, and examples exact.
- Put development and release instructions after the user guide.
- Include a version only when it affects setup, compatibility, a known limit, or a measurement.
- Record release history in the package changelog.

## Pull requests

Keep each pull request focused on one change. Follow the code of conduct in the package directory.

- Summarize the change.
- List the checks you ran and their results.
- If behavior changes, include the package smoke test results.
- Explain security and privacy effects for changes to configuration, providers, network access, authentication, logs, or packaging.

## Security checklist

- Do not commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.
- Keep package `files` arrays explicit and review `npm pack --dry-run` output before release.
- Document any new external data flow, telemetry, cache behavior, or local file access.
- Redact secrets from logs, test fixtures, snapshots, examples, and error output.
- Prefer least-privilege GitHub Actions permissions and set `persist-credentials: false` on checkout unless a job must push.

## Vulnerabilities

Please do not report vulnerabilities in public issues. See [SECURITY.md](./SECURITY.md).
