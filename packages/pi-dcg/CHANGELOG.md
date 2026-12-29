# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.6.0] - 2026-12-29

### Added

- Set `PI_MONO_FOOTER=text` for plain-text guard health and failure policy.

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.5.1] - 2026-12-14

- Add a package banner and clarify dcg setup, command review, and recovery limits.

## [0.5.0] - 2026-12-13

### Added

- Short warnings automatically use Pi's Yes/No dialog so you can approve or deny from Moshi on iOS. The title exposes the command, directory and warning to prompt integrations and may appear in notifications.
- `/dcg blocked` reviews recent policy blocks. Grant one future matching check or save “Ask every time” for the matched rule across DCG clients. Neither action runs the blocked command.
- Press **R** in a compact agent review to deny with instructions, or use `/dcg redirect` after a native denial. The agent now receives distinct guidance for policy blocks, user denials, cancellation and guard failures.

### Fixed

- Strip formatting tags from policy guidance. For long or formatting-sensitive reviews, keep the controls visible in a compact terminal panel. Press **D** for details, **Space** or **B** to page, **Y** to approve on the last page, or **N** to deny. Enter never approves in this panel.

## [0.4.3] - 2026-12-12

- Show the working directory and escaped command in warning dialogs. Review long commands in a scrollable TUI or receive the full warning over RPC.

## [0.4.2] - 2026-10-30

### Fixed

- Do not let extra `workdir` or `mode` arguments on ordinary bash select a different policy directory. Honor managed working directories only for the registered executor's local capability.

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.
- Check managed `bash` in its canonical working directory and freeze all approved bash arguments, including execution mode. Block argument changes during asynchronous policy checks.

## [0.4.1] - 2026-10-13

### Fixed

- Render terminal confirmation details in normal-weight text using the theme's text color instead of inheriting the title's bold accent style.

## [0.4.0] - 2026-10-12

### Added

- Guard `exec_command` process startup in its resolved working directory and seal all startup arguments. Keep incremental PTY input outside DCG's coverage; `pi-processes` requires separate per-write human approval.

## [0.3.0] - 2026-10-11

### Changed

- Compact the footer into palette-neutral Nerd Font shield variants for healthy, checking, and unavailable states. Keep `fail-open`/`blocking` in text when unavailable and keep version diagnostics in `/dcg`. Require Nerd Font 3 or later for icons; command guarding is unchanged.

## [0.2.0] - 2026-10-09

### Fixed

- Keep footer labels palette-neutral and terminal-only, preserving RPC confirmations and notifications.

### Changed

- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.
- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.

### Fixed

- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.
- Cancel active and queued confirmations on turn abort or runtime shutdown, reject late approvals, and preserve cancellation blocking in both bridge-error modes.
- Serialize DCG confirmation dialogs so parallel bash calls cannot displace each other's prompt.

### Added

- Real Pi 1.1.0 session contracts for direct, codemode, and custom nested bash calls, with mocked provider/process/shell boundaries, native TUI selector checks, approval composition, reload, and user `!`/`!!` coverage.

### Security

- Document the remaining Pi 1.1.0 input-object replacement and cross-extension dialog scheduling limitations; DCG does not replace the host executor or claim those upstream gaps are fixed.

## [0.1.0] - 2026-07-17

### Added

- Initial `pi-dcg` Pi package.
- Guarding for agent `bash` calls and user `!`/`!!` commands through dcg's hook protocol.
- Pi-native handling for allow, deny, and ask decisions.
- Bounded, cancellable dcg subprocess execution with configurable bridge error behavior.
- Startup health status and `/dcg` diagnostics command.
- Best-effort install/update telemetry following monorepo policy.
- Unit and integration coverage for protocol, process, client, and extension behavior.

### Fixed

- Made checked-command sealing idempotent when the package is loaded at more than one Pi scope.
- Avoided empty stdin writes for probe commands, which could race with fast-exiting dcg binaries and falsely report that dcg was unavailable.

### Security

- Sealed approved agent `bash` commands and their input references so later Pi handlers cannot replace them after the dcg check.
- Kept dcg allow-once commands out of model-visible denial results while retaining user-only UI guidance.
- Documented that Pi's RPC control-channel `bash` command does not emit an extension event and therefore cannot be guarded by `pi-dcg`.
