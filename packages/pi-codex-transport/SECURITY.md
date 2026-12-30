# Security Policy

Security fixes target the latest version of `pi-codex-transport`. Do not
report a vulnerability in a public issue or pull request. Ask the maintainer
on GitHub for a private reporting channel without disclosing details. Include
the affected version, impact and a synthetic reproduction. Omit credentials,
headers, provider frames, opaque reasoning and private sessions.

## Network and credentials

Pi extensions run with your permissions. Install only trusted extensions.
Pi resolves and refreshes the selected credentials. This adapter uses the
final request headers in memory. It does not read other accounts, parse OAuth
claims, store keys or probe another endpoint. It only upgrades requests to
the corresponding TLS WebSocket on `api.openai.com/v1/responses` or
`chatgpt.com/backend-api/codex/responses`. The `ws` dependency supports
authenticated upgrades with explicit headers, TLS checks and payload limits.
Redirects, protocol compression and plaintext sockets are disabled.

Connection reuse is scoped to the session instance and a fingerprint of
the provider, model, session, effective headers and proxy configuration.
Changes, including token refresh, invalidate reuse. An unsupported proxy
configuration or Node version without proxy support leaves HTTP transport to
Pi. For HTTPS targets the socket uses `HTTPS_PROXY` or `ALL_PROXY` and
`NO_PROXY` (lowercase variants take precedence). Check the HTTP client's own
proxy policy before use on restricted networks.

The socket uses Pi's connect and stream-idle limits. Idle sockets expire after
four minutes. Ordinary requests rotate connections after 45 minutes. A frame
is limited to 16 MiB, the receive queue to 32 MiB or 8,192 events. Large
initial requests use HTTP. A steering batch is limited to 32 messages, 64
parts per message and 1 MiB of serialized input, with at most eight submissions
per response. Raw WebSocket errors and rejected steering payloads are not
logged. Pi's native HTTP handling and other installed extensions have their
own logging policies.

## Session and execution boundaries

The Pi 1.12.0 adapter briefly observes the receiver of its synchronous
`getActiveTools()` call, restoring the prototype descriptor before returning.
It checks the session manager and active signal, observes `Agent.steer` only
on that agent, and dispatches the resolved provider by signal. It never
replaces global `fetch` or `WebSocket`. Normal Pi requests still own input
admission, serialization, context projection, tool declarations and approvals.

Early steering sends eligible user text **before** the next ordinary Pi
message and request hooks. The extension checks for unrecognized handlers at
these boundaries. Trusted companions can synchronously attest to their hook
counts on `pi-codex-transport:input-safety:v1`. The compaction companion can
ask about a prepared request on `pi-codex-transport:steering-query:v1`.
These local events contain session/model identifiers, hook names, counts or
mode, never prompts or credentials. This coordination is not a sandbox for
arbitrary extensions or modified SDK agents. Use `socket` or `off` if you
depend on additional pre-send review.

Reusing a response requires the same connection and matching serialized
prefix and settings. The adapter does not publish or persist response caches.
Pi stores its normal session history, including encrypted signatures, usage
and tool data. The compaction companion separately binds checkpoint replay
to its credential and branch. Protect session files and review the projected
history before changing accounts. `store: false` is not a promise of zero
provider retention.

After an ambiguous write, disconnect or ownership mismatch, automatic replay
can duplicate charges or actions. The extension aborts that run and discards
the connection. It cannot revoke a message already sent or undo tool effects.

## Install reporting

`@mocito/install-telemetry` sends a best-effort ping to
`https://mocito.dev/api/report-install` once per version and stores a local
deduplication marker in Pi's agent extensions directory. The ping contains
only the package, version and platform/runtime/architecture information, not
prompts, paths, provider data or credentials. CI, `PI_OFFLINE=1`,
`PI_TELEMETRY=0` and `enableInstallTelemetry: false` disable it.
