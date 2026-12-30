# Contributing

Follow the [workspace checks](../../CONTRIBUTING.md#development) and
[Code of Conduct](./CODE_OF_CONDUCT.md). From the repository root:

```sh
npm ci
export PI_TELEMETRY=0
npm run -w packages/pi-codex-transport check
npm test -w packages/pi-codex-transport
npm run -w packages/pi-codex-transport pack:dry-run
npm run test:host
```

Use synthetic accounts and in-memory peers. The entry tests use Pi's actual
loader, provider and `ws` framing with an in-memory HTTPS upgrade. Session
tests use real Pi queues, serializers, tool calls and persistence. Check both
extension orders and standalone behavior. Do not rely on provider selection
or a successful handshake alone.

Keep the pinned-host workaround in `src/host.ts`. Before enabling another
host, verify signal ownership, queue selection, request projection, retries,
abort, reload and disposal with the installed host. Never reimplement tool
execution or automatically replay a steer after a missing acknowledgement.

Live checks are optional and billable. Obtain explicit permission and a
response limit first. Use an empty disposable workspace, a fixed synthetic
system prompt and a separate session for each authentication route. Count
automatic successors, tools and retries. Steer during reasoning, check one
user entry per prompt, separate usage and an empty queue, then verify the
original reference on the next turn. Repeat with cancellation and Fast only
if approved. Never print raw frames, headers, provider errors or signatures.
