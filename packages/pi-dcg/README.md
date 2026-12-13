# pi-dcg

Stop destructive shell commands before they damage your system.

`pi-dcg` brings [Destructive Command Guard (dcg)](https://github.com/Dicklesworthstone/destructive_command_guard) policy checks into Pi, screening both agent-generated shell calls and your own `!` commands before execution.

## Features

- **Pre-execution protection** — block dangerous commands before Pi runs them.
- **Guard agent and user commands** — cover `bash` and `exec_command` startup calls plus `!command` and `!!command` invocations.
- **Recover from a block** — use `/dcg blocked` to see a safer alternative, grant one future check or change one rule to ask every time.
- **Redirect the agent** — deny a request and tell the agent what to do instead.
- **Your policy stays yours** — honor dcg's Pi-specific profiles, packs, allowlists, exceptions, and audit history.
- **Configurable failure posture** — choose fail-open convenience or fail-closed protection when dcg is unavailable.

`pi-dcg` is a Pi extension bridge. It does not bundle dcg, replace dcg policy, or provide a sandbox.

The TUI footer uses palette-neutral shield icons, with the configured
`blocking`/`fail-open` policy kept in text when unavailable. It does not retain
colors from an old theme. RPC confirmations and notifications remain separate
from this terminal-only status.

### Footer icons

| Display | State | Nerd Font glyph |
| --- | --- | --- |
| 󰕥 | DCG is available | `nf-md-shield_check` (`U+F0565`) |
| 󰶚 | Startup health probe is pending | `nf-md-shield_search` (`U+F0D9A`) |
| 󰦞 fail-open | DCG is unavailable; bridge failures allow commands | `nf-md-shield_off` (`U+F099E`) |
| 󰦞 blocking | DCG is unavailable; bridge failures block commands | `nf-md-shield_off` (`U+F099E`) |

Icons are the only display for healthy/checking states; the version remains
available through `/dcg`. Degraded states always retain the failure policy in
text, rather than relying on shape or color alone. Health is not a guarantee
that a specific command is safe or that dcg provides a sandbox.

Configure the terminal to use **Nerd Font 3 or later**, preferably its **Mono**
variant. There is no text fallback for icons and Pi cannot detect missing glyphs;
an unsupported font may display boxes. Guard decisions do not depend on the
terminal font.

## Requirements

- Node.js 22.19.0 or newer
- Pi 1.10.0, supplied by the host and used for development and contract tests
- A separately installed `dcg` executable; dcg 0.6.8 or newer is recommended

Install dcg using its [upstream installation instructions](https://github.com/Dicklesworthstone/destructive_command_guard#installation), review its release-verification guidance, and confirm that the binary is visible in the same environment as Pi:

```bash
dcg --version
```

> **Separate license:** dcg is external software with its own nonstandard license, including an OpenAI/Anthropic rider. It is not included in this package. Review the [dcg license](https://github.com/Dicklesworthstone/destructive_command_guard/blob/main/LICENSE) before installing or using it.

## Install

```bash
pi install npm:pi-dcg
```

For project-local installation:

```bash
pi install -l npm:pi-dcg
```

For a one-off checkout test:

```bash
pi -e /path/to/pi-mono/packages/pi-dcg
```

## What it guards

By default, the extension checks both Pi shell events available to extensions:

- agent calls to Pi's `bash` tool, including the managed modes from `pi-processes` and nested calls through codemode (`on` and `only`) or `ctx.executeTool()`;
- third-party `exec_command` startup calls, checked in their resolved `workdir` (`pi-processes` now uses `bash`);
- user `!command` and `!!command` invocations.

Pi's separate RPC control-channel `{"type":"bash"}` command does not emit either event in current Pi releases and cannot be intercepted by `pi-dcg`; see [Limitations](#limitations).

For every non-empty command, the extension starts dcg directly without a shell, sends a Claude-compatible `PreToolUse` payload on stdin, and waits for dcg's decision before Pi executes the command.

Pi allows `tool_call` handlers to rewrite tool arguments in sequence. `pi-dcg` checks **in-place** mutations made by earlier handlers, then seals the approved `command`, freezes all startup arguments, and seals their input reference. Changes during asynchronous checks or later changes to mode, cwd, or command block execution. Managed bash working directories are canonicalized before policy checks and execution, but only when the registered executor advertises the local `pi-processes.bash-workdir.v1` capability and the call uses an explicit managed mode. Ordinary bash ignores extra `workdir` arguments, so those arguments never select its policy directory. Pi 1.10.0 has a separate argument-identity limitation when an earlier handler replaces the entire input object; see [Limitations](#limitations).

DCG does not replace the bash executor, activate excluded tools, or bypass another extension's approval hooks.

For `exec_command`, DCG canonicalizes `workdir`, checks `cmd` there, and seals all startup arguments against later changes. Interactive `write_stdin` is not DCG-validated: partial input can combine into commands that cannot be safely checked in isolation. `pi-processes` instead requires explicit human approval for every non-empty write. The earlier-input-object replacement limitation below also applies to `exec_command`.

| dcg response | Pi behavior |
| --- | --- |
| Empty stdout / explicit `allow` | Execute the command |
| `permissionDecision: "deny"` | Block and show bounded rule/remediation details |
| `permissionDecision: "ask"` | Show the directory and escaped command for confirmation. Block without a UI. |
| Bridge failure | Allow by default, warning when UI is available; configurable to block |

Hard denials stop the original call without prompting. The agent sees a policy block, the reason and any safer alternative, not a redemption code. A user denial tells the agent not to retry an equivalent command without new instructions. Cancellation tells it to stop. A guard failure in blocking mode asks it to report the problem instead of trying again.

DCG confirmation dialogs run one at a time per extension instance, so parallel bash calls cannot replace each other's DCG prompt. Policy checks and allowed commands remain concurrent. Turn cancellation dismisses the active confirmation and blocks queued confirmations; runtime shutdown, including reload or session replacement, also cancels pending checks and confirmations. Cancellation blocks even with `PI_DCG_ON_ERROR=allow`, and a late dialog response cannot approve a cancelled call.

### Review a command

`pi-dcg` chooses the dialog automatically. Both show the quoted, escaped command and working directory, with policy guidance in plain text.

**Short reviews** use Pi's standard Yes/No dialog. **Enter selects Yes by default** and **Esc** denies. This dialog can be taller than a small terminal. Enlarge the terminal or use [Moshi](#approve-from-moshi-on-ios) if you cannot see the full request.

**Long or formatting-sensitive reviews** open a compact terminal panel. The controls stay visible while the text scrolls:

- **Y** approves once the last page of the command review is visible. Enter never approves.
- **N** or **Esc** denies from any page.
- **R** denies an agent command and lets you type a redirect, such as “Show the diff instead.” The agent gets the note in the blocked result, without a new turn. Cancel the input to deny without a note.
- **Space** advances one page. **B** goes back. Arrow keys and Page Up/Page Down also work.
- **D** shows the matched rule, explanation, and safer alternative when available. Press **D** again to return to the command before approving.

Below 16 columns or 4 rows, enlarge the terminal to review and approve in the panel. You can still deny.

RPC extension UI receives the full warning in one confirmation. Print/JSON sessions without UI block `ask` decisions. RPC **agent tool calls** are distinct from the excluded RPC control-channel `bash` command.

Run `/dcg` to probe the binary and show the active bridge configuration.

### After a denial

**You chose No:** use `/dcg redirect` in the terminal after denying an agent request, including from Moshi. Your note goes to Pi as a user message. It steers the current turn or starts a new one if Pi is idle. The extension doesn't resend the command. Neither redirect path applies to `!` or `!!`.

**Policy blocked the command:** open `/dcg blocked` in the terminal. The newest block comes first. Press **M** for another block, **D** for details or **N**/**Esc** to leave it blocked. Available actions depend on the information dcg returned:

- **O → G** — review **one use**, then grant it. Check the directory or project and expiry. The next matching dcg check in that scope can consume the grant, even in another session. This doesn't change your policy.
- **P → S** — review **Ask every time**, then save it for the matched rule in your user policy. This affects **all matching commands across projects and DCG clients** that use that policy. It never sets a rule to allow. Stricter policy can still block, and clients without a confirmation UI may deny.

Both require an idle, trusted session. Page through the confirmation with **Space**. **G** or **S** works only on the last page. Enter never commits a change. **Nothing reruns automatically.** Ask for a retry when ready; the new call still goes through dcg.

The review list holds up to ten distinct command/directory pairs in memory until reload or session shutdown. Pairs over 65,536 characters aren't retained. The recovery operations use dcg's structured CLI output, tested with 0.18.1. An expired or unverifiable ticket, an explicit blocklist override, or an incompatible CLI can prevent a grant. Use `dcg allow-once list` to inspect dcg's records. RPC retains its separate manual authorization notification; the new actions are terminal-only.

**Policy files:** the extension updates just the matching `[policy.rules]` entry in the user `dcg/config.toml` under `$XDG_CONFIG_HOME` or `~/.config`. For a plain file managed by chezmoi it edits the matching source and applies that file. It refuses explicit `DCG_CONFIG` overrides, templates, symlinks, drift, or changes it cannot verify. To undo, restore the previous entry or remove the added key in the same file, then apply it if managed.

**Interrupted save?** Wait for any other Pi session to finish saving. If no save is running, compare `.pi-dcg-update.toml` beside the file shown in the review with `config.toml`. Move the leftover staging file to a private backup location before retrying. Don't commit it to your dotfiles.

### Approve from Moshi on iOS

With [Moshi's Pi hook](https://getmoshi.app/docs/chat-view-pi#approvals) installed, paired and running, choose **Allow** or **Deny** in Chat View or the inbox for standard Pi confirmations. No `pi-dcg` setting is required.

Moshi reads only the dialog title. If the command, directory, severity and reason together could exceed 256 characters or change when Moshi removes Markdown or collapses spaces, `pi-dcg` uses the compact panel instead. For example, `printf 'a  b'` needs both spaces. If Moshi shows only a waiting notice or cannot verify the prompt, answer in the terminal.

**Privacy:** Pi shares standard confirmation titles with prompt listeners. The command, directory and warning can appear in lock-screen notifications. Disable forwarding integrations before working with sensitive commands or paths.

## Why this uses hook mode

The short upstream Pi recipe calls `dcg --robot test`. `pi-dcg` deliberately uses dcg's normal hook protocol instead because the current hook path provides the behavior expected from an agent integration:

- Pi-specific agent profiles and their pack/allowlist changes;
- hook policy and confidence handling;
- scoped allow-once checks and pending exception records;
- history/audit integration;
- structured rule, severity, explanation, and remediation fields.

The bridge sets `PI_CODING_AGENT=true` so dcg resolves `[agents.pi]` policy. It also sets `DCG_NO_SELF_HEAL=1` only for the child process: dcg's default hook self-healing targets Claude settings and should not rewrite those files merely because Pi asked for a decision.

## Configuration

`pi-dcg` uses environment variables for bridge behavior. dcg's own `DCG_*` variables and TOML files continue to control policy.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_DCG_BIN` | `DCG_BIN`, then `dcg` | Executable name or path. Leading `~/` is expanded. |
| `PI_DCG_TIMEOUT_MS` | `5000` | Whole child-process timeout, from 100 to 60000 ms. |
| `PI_DCG_ON_ERROR` | `allow` | `allow` (fail open) or `block` when the bridge cannot obtain a valid decision. |
| `PI_DCG_GUARD_USER_BASH` | `1` | Set to `0`, `false`, `no`, or `off` to skip user `!`/`!!` commands. |

Examples:

```bash
PI_DCG_BIN="$HOME/.local/bin/dcg" pi
PI_DCG_ON_ERROR=block pi
PI_DCG_GUARD_USER_BASH=0 pi
```

`PI_DCG_ON_ERROR=block` covers bridge failures such as a missing executable, timeout, malformed output, or oversized output. It cannot turn dcg's own intentional fail-open analysis decisions into failures. Configure dcg itself for stricter heredoc and hook behavior.

### Pi-specific dcg policy

Current dcg releases recognize the `pi` agent profile:

```toml
# ~/.config/dcg/config.toml or .dcg.toml
[agents.pi]
trust_level = "medium"
extra_packs = ["database", "containers"]
```

Use real pack or category IDs reported by `dcg packs`.

## Process and data handling

- The policy check sends the command to the local dcg child process over stdin. Pi also exposes standard confirmation titles to prompt listeners such as Moshi.
- The extension never invokes a shell to start dcg.
- dcg runs with Pi's current working directory for ordinary `bash`, or the resolved command `workdir` for managed `bash` and `exec_command`, preserving project policy and allow-once scope.
- Captured stdout and stderr share a 512 KiB limit.
- dcg's human stderr output is captured rather than copied into Pi logs or model context.
- Denial text sent back to Pi is bounded to prevent context flooding.

On startup, this package also sends the monorepo-standard best-effort install/update telemetry ping to `mocito.dev`, once per package version. It is disabled in CI and respects Pi offline and telemetry settings. It contains the package name/version and platform/runtime/architecture only—never commands, paths, dcg output, or policy.

## Limitations

This extension intercepts Pi events, not operating-system process execution. It cannot see:

- custom tools that execute commands under names other than `bash` or `exec_command`;
- interactive stdin sent to an already-running command;
- Pi's RPC control-channel `{"type":"bash"}` command, which does not emit a `user_bash` event;
- `pi.exec()` or child processes started internally by another extension;
- destructive behavior performed directly through non-shell tools;
- the contents of an opaque script invoked only as `./script.sh` unless dcg can infer or inspect the payload;
- commands that dcg itself intentionally allows after a parse, size, or deadline fallback.

`user_bash` handlers are first-result-wins in Pi. An earlier extension that fully handles `!` commands can prevent later handlers, including `pi-dcg`, from seeing them.

Host composition characterization (Pi 1.10.0):

- If an earlier `tool_call` handler assigns a new object to `event.input`, Pi can execute the original arguments while DCG checks the replacement. Integrations must mutate argument fields in place, not replace the input object. DCG cannot repair this host contract after the replacement has occurred.
- The confirmation queue covers this DCG instance, not other extensions' dialogs. Pi 1.10.0 has a host-owned dialog stack: closing the top prompt restores the preceding prompt. Mixed DCG startup/process-input tests exercise this restoration and separate denials. No local scheduler or executor patch is installed.

The earlier-input-object replacement defect remains reproduced on Pi 1.10.0.
This is a known host limitation, not a passing safety guarantee. D4's approved
outcome is to document/track it at the host ownership layer, not weaken the guard.

Use a container, VM, sandbox, restricted credentials, backups, and review controls when a hard security boundary is required.

## Development

```bash
npm install
npm run -w packages/pi-dcg check
npm run -w packages/pi-dcg test
npm run -w packages/pi-dcg pack:dry-run
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [SECURITY.md](./SECURITY.md).

## License

`pi-dcg` is MIT licensed. dcg is separate external software and is not covered by this package's MIT license. See [THIRD-PARTY-NOTICES](./THIRD-PARTY-NOTICES).
