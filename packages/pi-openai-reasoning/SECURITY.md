# Security Policy

Security fixes apply to the latest released version.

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

## Security model

Pi extensions run with the user's permissions. Install only trusted packages.
On Pi 1.6 and later the extension registers no request hook, inspects no
provider payload and writes no session entries. Old entries are not migrated.

On older stable Pi hosts the extension transforms in-memory Codex request bodies through documented Pi
hooks. It never reads credentials, adds auth headers, registers a provider or
sends its own inference requests. Pi owns OAuth storage, refresh and transport.
Only the official Codex HTTPS origin and known endpoint paths are supported.

Session custom entries contain bounded effort values, positions and SHA-256
history fingerprints. They contain no prompts, raw reasoning, opaque checkpoints
or credentials. Fingerprints are not encryption: treat session metadata as
private. Imported state is validated before use, and only the active branch is
read. No project settings are read. No prompt or provider data is logged.

Fingerprint serialization stops at the remaining history byte budget, including
for individual strings. Unsupported JSON containers use normal Pi handling
instead. This bounds the extension's fingerprint work, not Pi's own request size.
Leading Pi inline tool declarations are fingerprinted without removal or
reordering. Only the first checkpoint after those declarations is normalized
within a recorded compaction window; changed declarations invalidate saved
effort positions.

The obsolete direct-compaction event-bus listener has been removed. Ordinary
request hooks remain the only runtime transformation path. Pi's standard
summarizer and its persisted compaction boundary remain supported.

Install telemetry sends only package/version/runtime metadata to
the project's telemetry service once per version, with a five-second
timeout. It respects CI, `PI_OFFLINE`, `PI_TELEMETRY` and the global
`enableInstallTelemetry: false` setting. No tokens or conversation data are sent.
Live smoke tests are explicit opt-in and use the existing subscription.
