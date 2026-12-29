# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.5.0] - 2026-12-29

### Added

- Set `PI_MONO_FOOTER=text` to show `Awake` instead of the coffee icon.

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.4.1] - 2026-12-14

- Add a package banner and clarify how Pi prevents idle sleep on macOS and Linux.

## [0.4.0] - 2026-11-12

### Added

- Prevent idle sleep on Linux with `systemd-inhibit` (`idle:sleep` lock) for the same active-work lifetime as `caffeinate` on macOS. A missing binary or a refused lock shows one TUI warning and leaves the extension inactive. systemd releases before 257, which lack `--no-ask-password`, are supported.

## [0.3.1] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

## [0.3.0] - 2026-10-11

### Changed

- Replace the animated `sleep inhibited` footer label with one palette-neutral Nerd Font coffee-cup icon. Remove the animation timer; require Nerd Font 3 or later for the indicator, without changing sleep-inhibitor behavior.

## [0.2.0] - 2026-10-09

### Fixed

- Restrict the footer spinner to TUI mode while preserving sleep-inhibitor lifecycle in other modes.

### Changed

- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.
- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.

### Fixed

- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.

## [0.1.3] - 2026-07-17

### Fixed

- Keep macOS sleep inhibition active across automatic retries, compaction retries, and queued follow-up work until Pi emits `agent_settled`.

## [0.1.2] - 2026-07-01

### Changed

- Update Pi core development dependency for Pi 0.80 compatibility.

## [0.1.1] - 2026-06-09

### Changed

- Replace the static footer icon with an animated Braille spinner while sleep inhibition is active.

## [0.1.0] - 2026-06-08

### Added

- Initial `pi-insomnia` package scaffold.
- Automatic macOS idle sleep inhibition while Pi agent runs are active.
- Cleanup on agent completion and session shutdown.
- Footer status indicator while sleep inhibition is active.
- Best-effort install/update telemetry, gated by Pi telemetry/offline settings and disabled in CI.
