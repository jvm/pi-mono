# Contributing

Thanks for your interest in contributing to `pi-dcg`.

## Development setup

```bash
npm install
npm run -w packages/pi-dcg check
npm run -w packages/pi-dcg test
```

This package is source-distributed: Pi loads its TypeScript extension files directly. There is no runtime build step.

## Local testing

Install the checkout into a temporary Pi project:

```bash
mkdir -p <test-project>
cd <test-project>
pi install -l /path/to/pi-mono/packages/pi-dcg
pi
```

Run `/dcg` to verify binary discovery. Exercise safe and destructive fixtures only through `dcg test` or a disposable sandbox; do not run genuinely destructive commands to test the bridge.

### Automated session and TUI smoke tests

From the repository root:

```bash
npm run -w packages/pi-dcg test
node --import tsx --test packages/pi-dcg/tests/ui-contract.test.mjs
```

The second command is the focused TUI smoke test. It drives Pi's native selector and the compact approval panel, including automatic selection, phone-sized layouts, resizing, keyboard input, and focus changes. It also exercises the `!`/`!!` entry point. The terminal, provider requests, and DCG responses are mocked. The process-input test uses a harmless local PTY in a temporary profile. No real credentials, user policy files, live model requests, or destructive commands are needed.

The TUI suite also drives `/dcg blocked` and inline redirect. `tests/recovery.test.mjs` exercises the installed dcg 0.18.1 CLI when available, with an additional managed-file case when chezmoi is installed. It creates disposable home, XDG and project directories, submits fixture text only to the hook, and verifies deny → one use → deny → repeated asks. Never run the fixture as a shell command or substitute a live profile.

The session tests use the real extension factory, `DcgClient` parser, loader, event runner, tool registry, and codemode. A negative control without DCG proves that the shell-execution spy can be reached. Blocked calls must never reach it. Check nested execution-end events and parent IDs rather than assuming nested calls are transcript entries or that pre-execution blocks emit `tool_result`.

Private TUI method access is confined to `tests/ui-contract.test.mjs`; production code uses public extension APIs. These tests do not simulate every terminal emulator. For terminal-specific failures, use a disposable profile and harmless commands, confirm that parallel DCG prompts appear one at a time, then interrupt a pending prompt and check that it disappears without execution. Never change your normal Pi settings to perform the smoke test.

For an optional device smoke test, use a paired Moshi test session and a disposable DCG policy that asks on a harmless `printf` command. Check that the card shows the complete command, directory and reason. Deny once and verify no output, then repeat and allow once. Repeat with two consecutive spaces inside a quoted argument: only the terminal panel should offer a decision. Automated tests cover Pi's prompt events and selector, not delivery to iOS.

### Upstream follow-ups from #166

Pi 1.10.0 can detach `tool_call` event input from the actual execution arguments when an earlier handler replaces the object. The named test deliberately characterizes this behavior; it does not certify it as safe. Pi 1.10.0's dialog stack restores independent prompts; the mixed DCG/process test verifies separate denials.

An upstream fix must preserve input identity from the start of dispatch. Do not patch installed Pi files, replace bash, or weaken DCG policy to hide this gap. When the host fixes it, update the shared baseline and replace the characterization assertions with the desired guarantee. Do not treat the local #166 work as closing that upstream requirement.

## Pull request checklist

- Run `npm run -w packages/pi-dcg check`.
- Run `npm run -w packages/pi-dcg test`.
- Run `npm audit --omit=dev`.
- Run `npm run -w packages/pi-dcg pack:dry-run` and inspect included files.
- Update README and SECURITY for behavior, environment, process, or data-flow changes.
- Update CHANGELOG for notable changes.
- Keep examples free of credentials, command secrets, machine-specific paths, and local policy content.

## Coding guidelines

- Keep extension wiring in `extensions/index.ts` and reusable behavior in `src/`.
- Start dcg directly; never interpolate command text into a shell command.
- Preserve hard-deny, cancellation, output-bound, cwd, and child-environment invariants documented in AGENTS.md.
- Treat environment variable names and defaults as public API.
- Keep tests independent of a real dcg installation.

## Code of conduct

This project follows the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md).
