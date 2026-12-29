# pi-agentsmd Guidelines

Root `AGENTS.md` applies.

## Invariants

- Keep root `index.ts` as re-export; extension wiring stays in `extensions/`, reusable logic in `src/`.
- `/init` must not overwrite `AGENTS.md` without `--force`.
- Preserve Apache-2.0 attribution for Codex-derived prompt content.

## Validation

Check `/init` registration and overwrite protection in a disposable project. Live prompt generation is optional.
