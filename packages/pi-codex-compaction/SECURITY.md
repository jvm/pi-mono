# Security Policy

## Supported versions

Security fixes apply to the latest release of `pi-codex-compaction`.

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

## Reasoning effort updates

Reasoning-effort configuration updates from Pi are accepted only in their
exact bounded shape (`type`, `reasoning: {effort}` with a bounded lowercase
token). On requests that carry `context_management` they are removed and the
latest effort is sent as `reasoning.effort`; elsewhere they stay chronological
across replay. Neither path weakens assistant-output hash verification. Unknown
configuration fields remain fail-closed. If the API rejects compaction together
with such an update (HTTP 400), the extension asks Pi for one more request for
the same turn, without `context_management`; no other failure is retried.

## Security model

Pi extensions execute with the permissions of the local user. Install only
trusted packages. Automatic compaction defaults on only for eligible GPT-5/GPT-6
models with these exact combinations of provider, API and base URL:

- `openai` / `openai-responses` / `https://api.openai.com/v1`
- `openai-codex` / `openai-codex-responses` / `https://chatgpt.com/backend-api`

An auth override must resolve to the same endpoint. Stream events and the
retained assistant must match the request's provider, API and model. The two
endpoints have distinct replay bindings even with identical credentials.

The extension transforms ordinary Pi requests. It does not open a connection,
register a provider, add beta headers or send private compaction requests.
Pi owns TLS, transport limits, cancellation, provider retries, authentication,
and credential refresh. The extension does not copy credentials between
providers or fall back from subscription authentication to API-key billing.

## Checkpoints and local data

Raw `response.output_item.done` items are copied, bounded to 1,024 items and
4 MiB total, and adopted only after matching successful stream completion.
Added/partial items are never treated as checkpoints. Unknown output forms,
missing indices, failed streams, and cancellation leave history intact.
Encrypted checkpoint strings are additionally limited to 2 million characters.
The complete persisted details are bounded to 4 MiB.

The checkpoint and its exact post-checkpoint output suffix are sensitive session
data. Provider encryption does not make the surrounding transcript or suffix
public. Neither is logged or sent through install telemetry.

A domain-separated HMAC-SHA-256 binds replay to the current credential, auth
mode, model, endpoint and headers. The provider-issued, high-entropy bearer
credential and potentially secret headers form the HMAC key material and are
never stored in checkpoint details. Only non-secret routing/auth-mode metadata
is used as the HMAC message. This is
credential binding, not storage or verification of user-chosen passwords.
Rotation invalidates replay, including OAuth token refresh. The fallback is
a bounded transcript excerpt, not a complete summary. The original history and
fallback remain subject to the user's Pi session-file permissions and retention.
New excerpts skip hidden `@narumitw/pi-goal` continuation and summary requests
with a goal ID. Other hidden messages can still appear in the excerpt.

Replay checks the canonical retained assistant and serialized output
fingerprints. Before adoption, serialization uses the configured provider's
public payload hook and aborts before transport. It uses a non-credential
placeholder (an unsigned synthetic account claim for the Codex serializer),
SSE-only transport to prevent WebSocket connections, a fetch function that
always throws, and zero retries; it does not
resolve real authentication or send an additional inference request. Missing
hooks, serialization errors, or an attempted fetch prevent adoption. No host
filesystem lookup or private serializer imports are required. Omitted, edited,
or transformed messages fall back rather than restoring stale raw content. As with Pi text summaries, edits to already-compacted
source history cannot alter an opaque checkpoint. Legacy checkpoint details are
not migrated or replayed across provider/authentication boundaries.

## Extension composition and recovery

Load this extension after request transformers. Its compatibility check cannot
constrain a later trusted extension that changes the payload. It skips observed
unsupported configuration updates, explicit stateful continuation, truncation, multi-agent
requests, and preexisting compaction policies.
Pi may subsequently encode a matching input prefix as a cached WebSocket
continuation. After checkpoint adoption the new input no longer matches that prefix.

For Pi's inline declarations, the adapter derives a namespace base exclusively
from the provider-serialized, currently visible function/custom tools. It does
not execute tools, broaden Pi's active loadout, read tool definitions from project
files, or invent function/grammar schemas. Only the redundant leading inline
declaration is removed after promotion. Later inline updates and system messages
retain their positions. A changed, removed or hidden base tool starts a new base,
as does Pi's tool-state checkpoint after compaction. Missing, ambiguous, oversized
or unsupported inline state is not opted into automatic compaction.

Checkpoint replay preserves native declaration positions when the namespace
adapter is active. When automatic mode is off or adaptation is unavailable,
current leading inline declarations are moved after the saved checkpoint as a
recovery workaround. That does not repair tool loss inside an already running
response and does not enable an additional inference request.

Cache warming is stopped only for a cached request that actually enabled
automatic compaction, because replay could produce an uncommitted checkpoint.
Other providers and skipped requests retain Pi's normal warming behavior.
Turning automatic mode off still blocks warming the old automatic request until
a new ordinary request replaces it.

The extension does not execute tools, duplicate response usage, or issue an
automatic paid retry after a failed attempt. Pi's standard compaction remains
available. Local success diagnostics contain only a version, elapsed
milliseconds, byte count and output-item count.

No project settings are read. Install telemetry is best-effort, once per
version, with a five-second timeout. It sends only package/version/runtime
metadata and respects CI, `PI_OFFLINE`, `PI_TELEMETRY`, and
`enableInstallTelemetry: false`.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for validation and live-test precautions.
