# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-insomnia`.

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

`pi-insomnia` is a Pi package. Pi extensions execute with the same permissions as the local user running Pi. Users should review installed Pi packages and only install packages from sources they trust.

Do not commit API keys, tokens, credentials, local settings, or machine-specific paths.

On macOS, the extension starts the system-provided `/usr/bin/caffeinate` helper while the Pi agent is working. It does not request elevated privileges, pass user prompts to the helper, or run shell commands. The helper is started directly with fixed arguments and is terminated when the agent becomes idle or the Pi session shuts down.

On Linux, the extension starts `systemd-inhibit` from a fixed absolute path (`/usr/bin/systemd-inhibit`, else `/bin/systemd-inhibit`) with fixed arguments and `/usr/bin/cat` (else `/bin/cat`) as the held command. It does not search `PATH`, run shell commands, or pass user prompts. It uses `--no-ask-password` (systemd 257 and later), so it never asks for interactive authentication or elevated privileges. If an older `systemd-inhibit` rejects that option, the extension retries once without it; releases before 257 never request interactive authorization, and the helper's stdin is a pipe, not a terminal. The helper's stdin is a pipe from Pi that carries no data; closing it ends the lock, including when Pi exits unexpectedly. The extension keeps at most 1 KiB of the helper's stderr to name the reason in a refusal notice and discards stdout.

On startup, `@mocito/install-telemetry` sends a best-effort install/update telemetry ping to the configured telemetry endpoint once per package version unless Pi telemetry is disabled, offline mode is enabled, or Pi runs in CI. The ping includes only the package name, version, and parsed platform/runtime/architecture from its User-Agent; it does not include prompts, file paths, config values, environment variables, or API keys.
