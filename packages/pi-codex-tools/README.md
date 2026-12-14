# pi-codex-tools

Let Pi edit several files in one patch. Supported OpenAI and Codex models get `apply_patch` directly; other models keep their usual editing tools.

On supported models, the extension activates `apply_patch` even if you omit it from your tool selection. Restricting `edit` and `write` alone does not prevent patch writes. Apply approval rules to `apply_patch` separately.

## Install

```bash
pi install npm:pi-codex-tools
```

In Pi, select a model that supports OpenAI grammar tools. Try: “Use `apply_patch` to rename this helper and update its tests in the same patch.”

[Security and telemetry](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-codex-tools](./banner.png)

- **Raw `apply_patch`** — sends Codex's Lark grammar as an OpenAI custom tool, so patches are not JSON-wrapped.
- **Model-only exposure** — `apply_patch` is available directly to the model, never through codemode or other nested tool calls.
- **Capability-based activation** — requires `openai-codex-responses` or `openai-responses` plus `model.compat.supportsOpenAIGrammarTools === true`; model names alone are never enough.
- **Pi-style filesystem access** — accepts relative or absolute paths and follows symlinked files and directories, including macOS `/tmp`. Uses Node filesystem APIs without a native binding or platform gate.
- **Validated patches** — limits patches to 1 MiB and target-file reads to 64 MiB, preflights all hunks, and serializes writes with Pi's mutation queue.
- **Native editing through codemode** — supported models see `apply_patch` instead of native `edit` and `write` declarations. Selected native tools remain callable through codemode with their existing approval wrappers.
- **Sequential patch calls** — the extension marks patch execution sequential while leaving provider-side parallel tool calls enabled.
- **Streaming progress** — while a patch is generated, the TUI shows a live, color-coded glimpse of the content being written (new-file content, or `+`/`-` lines for updates) plus a running `+added -removed` tally and a per-file roster for multi-file patches. It reuses Pi's shared diff rendering and mirrors the built-in `write`/`edit` previews; patch execution is unchanged.

This extension adds only `apply_patch`. It leaves Pi's `read` and `bash` tools in place. **Patches run with your filesystem permissions, not in a sandbox.**

## Compatibility notes

The extension groups `apply_patch` under `codex_files`, without
renaming it or changing exposure. Its advisory hints are mutating, destructive,
non-idempotent, and local-only. There is no public output schema: it intentionally
remains model-only, not discoverable/callable from scripts. Metadata does not
replace approvals or change native file-tool implementations.

While this package's `apply_patch` is active, its public
`prepareLoadout` hook hides selected native `edit` and `write` declarations from
model requests. The tools keep their original implementations and `direct`
exposure, and remain in `pi.getActiveTools()`. Activate `codemode` to call them
from scripts; `describeTool("edit")` and `describeTool("write")` provide their
schemas. The `apply_patch` description points to these helpers when codemode is
active, including in codemode's `on` mode where direct tools are not listed
inline.

Explicitly activating a native file tool makes it callable but does not reveal
its declaration while `apply_patch` is active. Deactivating it removes nested
access too. Switching to an unsupported model stops hiding native declarations;
other loadout hooks, such as codemode's `only` mode, still apply. Reloads preserve
the active selection without a package-owned snapshot.

Native `edit` and `write` tools omitted from `defaultTools` or an explicit `--tools` selection are not
introduced into codemode. Other extensions' file-tool implementations, including
approval wrappers registered during or after `session_start`, are not replaced
or hidden by this package. If another extension replaces `apply_patch`, this
package's loadout hook does not apply to that replacement.

### If `apply_patch` is missing

Check the selected model's API and `supportsOpenAIGrammarTools` flag. A virtual
model that lacks the flag does not inherit it from the model its router chooses.
Select a compatible model directly or use the enabled native editing tools.

With `pi-codex-compaction` installed, public server-side compaction uses Pi's
ordinary effective request, including this tool's grammar, calls and results.

### Filesystem behavior

- Add and update follow file symlinks and preserve the links. Add can create the target of a dangling symlink.
- Symlinked parents work for add, update, delete, and move, including paths outside the current directory.
- Delete removes the named entry. Deleting a symlink leaves its target unchanged.
- Move writes the updated content to the destination, then removes the source entry. A symlink destination is followed; a symlink source is removed without deleting its target.
- Preflight shares virtual content across symlink aliases and rejects moves onto the same resolved target.
- Symlink loops are rejected.
- Patches operate on regular text files, not directories, devices, sockets, or pipes.

Like native Pi tools, normal path-based I/O does not protect against another process replacing a path during execution. Preflight is not a transaction; an I/O failure can leave earlier files changed. See [SECURITY.md](./SECURITY.md).

### Text format

`apply_patch` is line-oriented rather than byte-oriented:

- `*** Add File` requires at least one `+` line and writes a trailing newline. A `+`-only hunk creates a one-newline file, not a zero-byte file.
- Line endings stay local. Lines the patch does not change, including unchanged context lines, keep their LF or CRLF byte-for-byte, so mixed-ending files are not rewritten outside the patched hunks. Added lines that replace removed lines take the ending of the first removed line; pure insertions take the ending of the line before them (or after them at the start of a file). A file with no line breaks uses LF. Only LF and CRLF count as line breaks.
- A file without a trailing newline keeps that property while its last line is untouched. When an update replaces the last line or appends after it, the result ends with a newline, as in Codex.
- Use `bash` when exact byte-level output or a truly empty file is required.

Matching and add/delete semantics intentionally match Codex `apply_patch`; line-ending preservation is stricter than Codex.

Integration tests cover streamed raw calls, patch execution, and result replay
using mocked HTTP responses. They do not verify live account access.

For a manual smoke test:

1. Start Pi with this extension, the normal file tools, `codemode`, and a model that advertises `supportsOpenAIGrammarTools`.
2. Ask it to create and update a disposable file through a symlinked directory (on macOS, `/tmp` is suitable). Verify raw `apply_patch` calls, changed referent content, and an intact symlink.
3. Verify that `describeTool("edit")` and `describeTool("write")` work inside codemode and that scripts can edit a disposable file. `apply_patch` must not be callable inside codemode.
4. Run `/reload` and repeat the nested-editing check.
5. Switch to an unsupported model and verify that the selected native file tools remain usable. With codemode in `on` mode, their direct declarations return.

Automated contract tests cover provider declarations, codemode's `on` and `only` modes, reloads, exclusions, and approval wrappers registered in either extension load order.

## Development

```bash
npm run -w packages/pi-codex-tools check
npm test -w packages/pi-codex-tools
npm run -w packages/pi-codex-tools pack:dry-run
```

Install/update telemetry is disabled in CI and can be disabled with `PI_OFFLINE=1`, `PI_TELEMETRY=0` or `PI_TELEMETRY=false`, or Pi's `enableInstallTelemetry: false` setting. See [SECURITY.md](./SECURITY.md).

## License

This package is Apache-2.0 licensed because its grammar/parser behavior is adapted from OpenAI Codex. See [NOTICE](./NOTICE).
