# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-openai-transport`.

## Reporting a vulnerability

Do not post a vulnerability report in a public issue or pull request.
If you need a private contact, ask the maintainer on GitHub how to send a private report.
Do not include details in that request.

In the private report, include:

- The package name, affected version or commit, and Pi version.
- The problem and its security impact.
- Steps to reproduce the problem with synthetic messages and a test account.
- A possible fix or workaround, if you know one.

Remove credentials, personal data and sensitive output. Do not attach real
request headers, WebSocket frames, reasoning signatures or session files.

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
The adapter uses HMAC-SHA-256 with a random in-memory key for these comparisons.
Each pending TLS connection also has a single-use HKDF-SHA-256 binding with
its own random salt. The adapter checks it against the final authorization
header before handing the connection to the WebSocket client. It saves
neither keys nor fingerprints to disk.
Changes, including token refresh, invalidate reuse. Before sending a
correction early, the adapter rechecks the account and proxy policy. If
either changed, it leaves delivery to Pi.

By default, once Pi resolves the account for a submitted turn, the extension
can start a direct TLS connection to the selected official host on port 443
while Pi prepares the request. This can happen before a request hook changes
or rejects the payload. It uses the resolved account without an extra login
lookup. Automatic warmup skips offline mode. `/openai-transport warm` can start
TLS earlier on explicit request and may refresh OAuth. Both skip proxies.
DNS and the TLS handshake disclose the destination and network address, but
the extension sends no credentials, headers, history or inference request on
that connection until a normal request passes the transport checks. It discards
an unused connection after 30 seconds, on unsolicited data, or on a mismatch
of route, model, session, bearer identity or proxy policy. There is no
automatic preconnect on install, startup, model selection or editor input.
Set `openaiTransport.warmup` to `manual` to disable automatic setup, or `off`
to disable both forms. Pi supplies global and trusted project settings;
`--openai-transport-warmup` overrides them for the current process.

**Server warmup** is separate from TLS setup. If the connection is lost
after a completed tool call, an active tool can overlap one authenticated
`generate: false` request. The extension rechecks the account before the
upgrade and again before sending. It reuses the already submitted request
settings, leading instructions and tool declarations. These may contain
private project details. It excludes user messages, tool results and
encrypted history. No pending steering input is sent by this path.
An attempt lasts at most eight seconds, with a one-minute cooldown. A
completed preparation can consume input tokens. Pi records returned usage
without a synthetic conversation turn. An interrupted request may still
consume quota even if no usage arrives. To prevent these requests, set
`openaiTransport.serverWarmup` to `off`.

**Multiplexing** shares a connection, not a response ID or conversation.
The default stream belongs to Pi. Only independent requests in the same
active run with matching API-key identity and headers can open named streams.
At most 15 can run alongside Pi; a socket admits 32 distinct names in total.
All streams share the receive limits below. A canceled reader detaches;
its name is never reused, and late packets are discarded. Detaching cannot
cancel provider work or charges. A connection failure can affect all readers.
Set `openaiTransport.multiplex` to `off` to keep these requests separate.

The socket uses `HTTPS_PROXY` or `ALL_PROXY` and respects `NO_PROXY`
(lowercase variants take precedence). HTTP and HTTPS proxies require
Node.js 22.21 or later in the 22.x series, or Node.js 24.5 or later.
With only `HTTP_PROXY` set,
an unsupported proxy URL or a configured proxy on an unsupported runtime,
the extension falls back to HTTP before sending a frame. Check the HTTP
client's own proxy policy before use on restricted networks.

The socket uses Pi's connect and stream-idle limits. Idle sockets expire after
four minutes. Ordinary requests rotate connections after 45 minutes. A frame
is limited to 16 MiB, the receive queue to 32 MiB or 8,192 events. Large
initial requests use HTTP. A steering batch is limited to 32 messages, 64
parts per message and 1 MiB of serialized input, with at most eight submissions
per response. The adapter buffers at most 32 leading metadata events
(1 MiB total) to distinguish a rejected request from a started response.
Raw WebSocket errors and rejected steering payloads are not
logged. Pi's native HTTP handling and other installed extensions have their
own logging policies.

The status command shows in-memory counts, byte totals, connection state and
fixed reason labels. These diagnostics contain no request or response content,
identifiers, credentials or provider error text. They are not written to the
session or sent with install reporting. Reloading, switching branches or
ending the session clears them.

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
counts on `pi-openai-transport:input-safety:v1`. The compaction companion can
ask about a prepared request on `pi-openai-transport:steering-query:v1`.
These local events contain session/model identifiers, hook names, counts or
mode, never prompts or credentials. This coordination is not a sandbox for
arbitrary extensions or modified SDK agents. Use `socket` or `off` if you
depend on additional pre-send review.

Reusing a response requires the same connection and matching serialized
prefix and settings. An unexpected parent response ID on a fresh request
or independent stream is rejected before Pi can run its tools.
The adapter does not publish or persist response caches.
Pi stores its normal session history, including encrypted signatures, usage
and tool data. The compaction companion separately binds checkpoint replay
to its credential and branch. Protect session files and review the projected
history before changing accounts. `store: false` is not a promise of zero
provider retention.

After an ambiguous write, disconnect or ownership mismatch, automatic replay
can duplicate charges or actions. The extension aborts that run and discards
the connection. It cannot revoke a message already sent or undo tool effects.

## Install reporting

At startup, `@mocito/install-telemetry` sends the package name and version to
`https://mocito.dev/api/report-install`. The `User-Agent` includes the platform,
runtime version and CPU architecture. The report contains no prompts, paths,
provider data or credentials. As with other network requests, the server can
see the connecting IP address.

After a successful report, the helper records the version in
`extensions/pi-openai-transport-install.json` under Pi's agent directory.
Failed reports can retry on a later startup. CI, `PI_OFFLINE=1`,
`PI_TELEMETRY=0` and `"enableInstallTelemetry": false` in Pi's global settings
disable reporting. The `--openai-transport off` flag controls inference only.
