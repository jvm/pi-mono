# pi-insomnia

Keep your Mac or Linux computer awake while Pi works. When the task ends, the extension releases the sleep lock. Your usual power settings then apply.

## Install

```bash
pi install npm:pi-insomnia
```

On Linux, you need `systemd-inhibit` and permission to acquire the sleep lock.

Start a task in Pi. A coffee cup in the footer shows that the lock is active. You do not need a separate command.

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-insomnia](./banner.png)

- **Automatic protection** — inhibit idle sleep only while Pi has active work.
- **Full-run awareness** — stay awake through retries, compaction, and queued follow-up work, then release when Pi settles.
- **Platform tools** — use the built-in `caffeinate` on macOS or `systemd-inhibit` on Linux.
- **Compact state** — show one coffee-cup icon in the TUI footer while sleep inhibition is active.
- **Safe cleanup** — release assertions on session shutdown, reload, and quit.

The icon is palette-neutral and is absent in print, JSON or RPC
mode. Sleep inhibition itself follows the same active-work lifecycle in all modes.

### Footer icon

The footer uses **󰅶** (`nf-md-coffee`, `U+F0176`) only while sleep inhibition
is active, and clears it when the agent settles or the session shuts down.
There is no spinner, animation timer, or text fallback.

Configure the terminal to use **Nerd Font 3 or later**, preferably its **Mono**
variant for single-cell alignment. Pi does not install fonts or detect missing
glyphs; an unsupported font may display a box. Font support affects only the
indicator, not sleep inhibition.

## Platform support

`pi-insomnia` supports macOS and Linux with systemd-logind. On other platforms it silently no-ops.

### macOS

On macOS, the extension launches:

```bash
/usr/bin/caffeinate -i -w <pi-pid>
```

`-i` prevents idle system sleep while the process is running. `-w <pi-pid>` also ties the assertion to the Pi process so the helper exits if Pi exits unexpectedly. The extension still explicitly terminates the helper when Pi becomes fully idle after any automatic retries, compaction retries, or queued follow-up work.

### Linux

On Linux, the extension launches `/usr/bin/systemd-inhibit` (or `/bin/systemd-inhibit`):

```bash
systemd-inhibit --what=idle:sleep --who=pi-insomnia --why="Pi agent is working" \
  --mode=block --no-ask-password /usr/bin/cat
```

systemd added `--no-ask-password` in version 257. When an older `systemd-inhibit` rejects the option, the extension retries once without it; those releases never ask for interactive authorization.

The lock blocks idle handling and suspend/hibernate, not shutdown. `systemd-inhibit` holds it until `cat` exits. `cat` reads a pipe from Pi, so the lock ends when the extension terminates the helper on settle or shutdown, and also when Pi exits unexpectedly and the pipe closes.

If `systemd-inhibit` is missing or logind refuses the lock, the extension stays inactive for the rest of the session. This can occur in an SSH session that requires interactive polkit authentication or in a container without logind.

The terminal interface shows one warning. Print, JSON, and RPC modes show no warning. The extension never asks for a password.

## Configuration

| Variable | Purpose |
|---|---|
| `PI_OFFLINE=1` | Disables install/update telemetry. |
| `PI_TELEMETRY=0` | Disables install/update telemetry. |

`pi-insomnia` has no behavior configuration. If the package is installed and Pi is running on macOS or Linux, sleep inhibition is automatic while the agent is working.

## Notes

- The extension inhibits idle system sleep, not display sleep. It does not use `caffeinate -d`.
- The extension does not request elevated privileges.
- Install telemetry runs at most once per version. Set `PI_TELEMETRY=0` to opt out.

## Development

From the monorepo root:

```bash
npm ci
npm run -w packages/pi-insomnia check
npm test -w packages/pi-insomnia
npm run -w packages/pi-insomnia pack:dry-run
```

Footer smoke test on macOS: select a Nerd Font Mono, start an agent request,
and check that the coffee cup appears while work is active and disappears when
the agent settles. Repeat at narrow and wide terminal widths and in light and
dark Pi themes. Shutdown during active work must release sleep inhibition.
