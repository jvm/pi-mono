# Changelog

All notable changes to this project will be documented in this file.

This project follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and uses semantic versioning for releases.

## [Unreleased]

## [0.6.1] - 2026-12-29

### Fixed

- Prevent a disposed subagent or replaced Pi session from crashing a redraw of the startup `[Skills]` list or skill toggle border. Background sessions no longer overwrite startup colors or reset the parent session’s toggles. (#272)

## [0.6.0] - 2026-12-22

### Added

- Show the active `/skillful` scope even with plain themes such as Pi Web's. Allow RPC clients that support custom components to open the menu.
- Keep description previews at two lines. Press `Space` (configurable via `descriptionKey`) to read the full description and Pi's Confirm key to toggle visibility.

### Changed

- Improved the clarity and consistency of user and contributor documentation.

## [0.5.5] - 2026-12-14

- Refresh the package description and explain how to invoke skills and manage automatic discovery.

## [0.5.4] - 2026-12-12

- Respect Pi CLI `--no-skills` and `-ns` in progressive discovery. Sanitize terminal controls in skill labels and descriptions.

## [0.5.3] - 2026-11-24

### Fixed

- Render skill-toggle borders on Pi 1.6 without modifying the previous editor's cached lines.

## [0.5.2] - 2026-11-12

### Fixed

- Read and write global skillful settings in Pi's agent directory, honoring `PI_CODING_AGENT_DIR`, instead of always using `~/.pi/agent`.

## [0.5.1] - 2026-10-30

### Changed

- Target Pi 1.4.0 for development and contract tests; older hosts are no longer test targets. Pi remains a host-supplied peer dependency.

## [0.5.0] - 2026-10-09

### Fixed

- Read the current theme when rendering session-toggle borders and fit the complete border at very narrow widths. Extend editor composition coverage for paste, padding, indicators, and disposal.

### Changed

- Update skill visibility and session toggles through Pi's structured prompt API instead of replacing the rendered system prompt. Preserve unrelated sections and deliberate full-prompt overrides.
- Update the shared Pi development and contract-test baseline to 1.1.0; require Node.js >=22.19.0 to match the host runtime. Pi remains a host-supplied peer dependency.
- Share install telemetry mechanics through `@mocito/install-telemetry` while preserving Pi-specific settings and state paths.

### Fixed

- Apply visibility settings to Pi 1.1.0's wrapped skills section, including when file readers are hidden behind codemode.
- Keep frontmatter and earlier extensions' visibility restrictions when session toggle slots are active.
- Restore hidden-skill startup colors on Pi 1.x while preserving theme changes, expanded resource paths, and reloads.
- Let `enableInstallTelemetry: false` override an enabled `PI_TELEMETRY` environment flag.

## [0.4.0] - 2026-07-28

### Added

- Progressive skill loading: discover `.agents/skills/` directories from all ancestor directories (like `AGENTS.md`), not just within the git repo boundary. Uses the `resources_discover` event to contribute missed paths.

## [0.3.14] - 2026-07-17

### Fixed

- Restore red/dim coloring for hidden and visible skills in Pi's startup `[Skills]` list while preserving project-trust-aware settings.

## [0.3.13] - 2026-07-17

### Fixed

- Ignore project `skillful` settings and block project-scope writes when Pi does not trust the current project.
- Let an explicit project `toggleModifier: "alt"` override a non-default global modifier; unsupported explicit values now follow the documented `"alt"` fallback.
- Consume only configured modifier-slot combinations in the prompt editor instead of registering all 54 possible shortcuts.
- Propagate focus and custom-editor hooks through the session-toggle editor wrapper for IME and extension compatibility.
- Remove the stale package-local `package-lock.json` in favor of the monorepo root lockfile.

## [0.3.12] - 2026-07-13

### Fixed

- Preserve configured hidden skills at session start instead of pruning settings from a temporarily incomplete loaded-skill list.

## [0.3.11] - 2026-07-01

### Fixed

- Color hidden skills in the startup `[Skills]` list on Pi 0.80+, which moved the rendered resources into `loadedResourcesContainer`.

### Changed

- Raise the Pi development dependency floor to `^0.80.0`.

## [0.3.9] - 2026-06-14

### Fixed

- Skipped Pi package-bundled skills when applying hidden-skill and toggle-slot configuration so `skillful` only affects global and project skills.

## [0.3.8] - 2026-06-06

### Changed

- Aligned package structure with monorepo guidelines (added root `index.ts` re-export, `src/index.ts`, fixed extension entry point).
- Update `author` field to full name for monorepo consistency.

## [0.3.7] - 2026-05-20

### Changed

- Moved package source to the `jvm/pi-mono` monorepo.
- Updated npm metadata to point at the monorepo package directory.

## [0.3.6] - 2026-05-12

### Changed

- Made project skill visibility and toggle slots inherit global settings until the project scope is explicitly changed.
- Added `/skillful` menu support for assigning session toggle slots in global or project scope.

## [0.3.5] - 2026-05-12

### Fixed

- Fixed preserving session skill toggle state across `/new` after Pi reloads extension instances.

## [0.3.4] - 2026-05-12

### Changed

- Preserve session skill toggle state across `/new` within the same Pi process.

## [0.3.3] - 2026-05-12

### Fixed

- Fixed session skill toggles so hidden skills toggled active are included in the next system prompt.

## [0.3.2] - 2026-05-10

### Fixed

- Disabled install telemetry reporting when running in CI workflows.

## [0.3.1] - 2026-05-10

### Added

- Install/update telemetry, gated by Pi telemetry/offline settings and deduplicated per package version.

## [0.3.0] - 2026-05-09

### Added

- Added session-scoped skill toggle slots with configurable modifier-number shortcuts and prompt-editor top-border status.

## [0.2.4] - 2026-05-09

### Changed

- Switched local development, CI, and publishing workflows from Bun to npm for consistency with Pi package conventions.
- Made the Pi extension entry path explicit as `./extensions/index.ts`.

## [0.2.3] - 2026-05-07

### Fixed

- Flattened extension entry point from `extensions/pi-skillful/index.ts` to `extensions/index.ts` so Pi displays the extension as `pi-skillful` instead of `pi-skillful:pi-skillful` in the startup banner.

## [0.2.2] - 2026-05-07

### Changed

- Migrated peer dependencies from `@mariozechner` to `@earendil-works` scope (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` v0.74.0).

## [0.2.1] - 2026-05-07

### Fixed

- Pruned stale hidden skills from config on session start to avoid referencing removed skills.

## [0.2.0] - 2026-05-07

### Added

- Inline `/skill:name` expansion anywhere in a prompt.
- `/skillful` menu for global/project skill prompt visibility.
- `skillful.hiddenSkills` settings support.
- Startup `[Skills]` list highlights hidden skills in the error color.
