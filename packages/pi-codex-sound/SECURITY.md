# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-codex-sound`.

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

Pi extensions run with your permissions. This package sends your sound description and settings to `chatgpt.com` with the access token from Pi's `openai-codex` login. It does not read Codex CLI credentials or use API keys. Pi stores and refreshes the login.

The ChatGPT service also exposes other apps connected to your account. The package can call only three Sound tools: generate, get a result and list history.

OpenAI can keep prompts and clips in your Sound history. Generated files stay in Pi's agent directory until you delete them. Prompts, file paths, task IDs and history previews can enter session logs and reach your chat provider.

Downloads come only from OpenAI file hosts over HTTPS, without redirects or your access token. The package limits file sizes and does not replace a different file. It removes signed links from tool output. Treat server messages and history previews as untrusted text.

Best-effort install telemetry reports the package name, version and platform once per version. Disable it with `enableInstallTelemetry: false` in Pi settings, `PI_TELEMETRY=0` or `PI_OFFLINE=1`. CI skips telemetry. These switches do not disable sound generation.
