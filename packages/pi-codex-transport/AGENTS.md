# pi-codex-transport Guidelines

## Invariants

- Keep Pi's provider in charge of credentials, request serialization, streaming, usage and tool schemas. Never replace global fetch or WebSocket.
- Scope the reversible steering observer to the tested Pi host, active abort signal and session. Never dequeue, synthesize user turns or run tools.
- Use only the exact official endpoints. Never transfer an identity, checkpoint or live continuation between routes, accounts or branches.
- Distinguish acceptance from commitment. A linked successor belongs to the next real Pi turn, not the current assistant response. Never replay a request after ambiguous delivery.
- `ws` is required for authenticated TLS upgrades with request headers and bounded frames. Pi does not expose its socket. Do not replace it with a browser WebSocket that drops the headers. If the dependency is missing, restore the package installation; Pi's unmodified provider can run without this extension.

## Validation

For transport changes exercise the real session and serializers with fixture sockets, including failed steering, tool boundaries and teardown. Live tests require explicit quota approval and synthetic data; count automatic successors as generated responses.
