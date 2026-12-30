# Contributing

Follow the [workspace checks](https://github.com/jvm/pi-mono/blob/main/CONTRIBUTING.md#development)
for `pi-openai-transport`. The package tests use synthetic credentials and
make no live provider calls.

## Development

Run these commands from the repository root, not from an installed npm package:

```bash
export PI_TELEMETRY=0
npm ci
npm run -w packages/pi-openai-transport check
npm test -w packages/pi-openai-transport
npm run -w packages/pi-openai-transport pack:dry-run
npm run test:host
```

For documentation and packaging changes, run `npm run validate:packages`.
Check that `banner.png` renders in the README and is included in the tarball.
Keep the banner at 1100 × 550 pixels and omit private image metadata.

## Regression tests

Use synthetic accounts and in-memory peers. The entry tests use Pi's actual
loader, provider and `ws` framing with an in-memory HTTPS upgrade. Session
tests use real Pi queues, serializers, tool calls and persistence. Check both
extension orders and standalone behavior. Do not rely on provider selection
or a successful handshake alone.

Keep the pinned-host workaround in `src/host.ts`. Before enabling another
host, verify signal ownership, queue selection, request projection, retries,
abort, reload and disposal with the installed host. Never reimplement tool
execution or automatically replay a steer after a missing acknowledgement.

## Optional live checks

Live checks can consume API credit or subscription quota. Obtain explicit permission and a
response limit first. Use an empty disposable workspace, a fixed synthetic
system prompt and a separate session for each authentication route. Count
automatic successors, tool continuations, retries, named streams and
`generate: false` preparations against the limit.
Never print raw frames, headers, provider errors or signatures.

1. Give the model a synthetic reference word. Steer during reasoning and
   check for one user entry per prompt, separate usage and an empty queue.
2. Ask for the reference word on the next turn to check history replay.
3. If approved, steer as a harmless fixture tool starts. For a pending steer,
   verify one tool execution and a continuation containing only its result.
4. Test cancellation, compaction and Fast only if approved. Distinguish the
   requested service tier from the tier the provider reports.
5. To test server preparation, drop the connection **after** a completed
   tool request. Keep the synthetic tool busy while Pi prepares the prefix.
   Verify zero output, a usage entry and a linked continuation. A healthy
   connection must not send a preparation request.
6. With an API key, start a second SDK request during the main response.
   Use the same session, signal, model and provider options, but different
   synthetic prompts. Check both answers, one socket, distinct streams and
   no change to the main continuation. Test subscription bypass offline.

### Comparing transports

Compare Pi's explicit `sse` setting with `auto` in fresh processes. Use the
same model, thinking level, tools and prompt in each pair. Reverse the order
for the next pair. Keep Fast, preconnect (`--openai-transport-warmup off`)
and automatic compaction off for the baseline. Count three responses per run:

1. Provide about 8,000 tokens of synthetic padding and a random reference.
   Ask for one empty-argument lookup. Record `turn_start` to `toolcall_start`.
2. Return a random value from the fixture tool. Check that the model repeats
   it exactly. Record `turn_start` to the first nonempty `text_delta`.
3. Ask for the original reference and lookup value together. Check the answer
   and measure the same interval. Confirm one tool execution across all turns.

Report medians by route and turn, sample sizes and whether the connection
was reused. Compare UTF-8 JSON bytes separately from compressed body sizes.
Do not infer token, billing or generation-speed changes from transport bytes.
Test default warmup separately without a command. Confirm no connection
while idle, then check for one prewarmed socket and two incremental requests.
Also check explicit `/openai-transport warm` in manual mode and verify `off`
disables both paths without disabling socket reuse.

## Code of conduct

Follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
