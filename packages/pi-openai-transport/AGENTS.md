# pi-openai-transport Guidelines

## Invariants

- Keep Pi's provider in charge of credentials, request serialization, streaming, usage and tool schemas. Never replace global fetch or WebSocket.
- Scope the reversible steering observer to the tested Pi host, active abort signal and session. Never dequeue, synthesize user turns or run tools.
- Use only the exact official endpoints. Never transfer an identity, checkpoint or live continuation between routes, accounts or branches.
- Preconnect only for a submitted turn after Pi resolves auth, or on explicit manual request. Never on startup, typing or idle timers. Skip proxies, respect warmup settings and wait for Pi's final headers to upgrade. Keep diagnostics local and free of identifiers and payloads.
- Keep server preparation separate from TLS setup. Only restore an already sent instruction/tool prefix on a lost connection during tool execution. Revalidate auth, record reported usage and never delay a real generation for a warmup.
- Reserve the default stream for Pi. Only multiplex independent, identically scoped API-key requests. Route frames by stream, never by arrival order; do not recycle detached ids or share continuations.
- Permit incremental automatic compaction only while the projection matches. A checkpoint starts a fresh chain. Never take over one-shot summaries or cache warming.
- Distinguish acceptance from commitment. A linked successor belongs to the next real Pi turn, not the current assistant response. Never replay a request after ambiguous delivery.
- `ws` is required for authenticated TLS upgrades with request headers and bounded frames. Pi does not expose its socket. Do not replace it with a browser WebSocket that drops the headers. If the dependency is missing, restore the package installation; Pi's unmodified provider can run without this extension.

## Validation

For transport changes exercise the real session and serializers with fixture sockets, including failed steering, tool boundaries and teardown. Live tests require explicit quota approval and synthetic data; count all requests, including warmups, parallel streams and automatic successors.
