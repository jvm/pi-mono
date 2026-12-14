# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-agentsmd`.

## Reporting a vulnerability

Do not post a vulnerability report in a public issue or pull request.
If you need a private contact, ask the maintainer on GitHub how to send a private report.
Do not include details in that request.

In the private report, include:

- The package name and affected version or commit, if known.
- The problem and its security impact.
- Steps to reproduce the problem with test data.
- A possible fix or workaround, if you know one.

Remove credentials, personal data, and sensitive output from examples.

The maintainer will acknowledge your report as soon as possible. When a fix or workaround is available, the maintainer will coordinate disclosure with you.

## Security model

`pi-agentsmd` is a Pi package. Pi extensions execute with the same permissions as the local user running Pi. Users should review installed Pi packages and only install packages from sources they trust.

The `/init` command requires the user to trust the project, then checks for an existing `AGENTS.md` file before sending a generation prompt. The `--force` flag permits the active model to update that file. The package does not write the file itself: the active model inspects the repository and writes `AGENTS.md` with the user's existing Pi tool permissions. The prompt treats repository content as untrusted data and tells the model not to read credentials, run project commands, install dependencies, or modify other files during generation.

At startup, `@mocito/install-telemetry` sends a best-effort install/update ping to the configured telemetry endpoint once per package version unless CI, Pi offline/telemetry settings, or `enableInstallTelemetry: false` disables it. It contains only the package name/version and parsed platform/runtime/architecture; it does not include prompts, paths, configuration values, credentials, or provider responses.

Do not commit API keys, tokens, credentials, local settings, or machine-specific paths.
