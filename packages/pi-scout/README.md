# pi-scout

Compare how another project solves a problem without adding its source to your working tree. Pi Scout keeps a local Git clone that Pi can inspect again in later sessions.

## Install

```bash
pi install npm:pi-scout
```

Run `/scout jvm/pi-mono` in Pi, then ask: “How do the extensions in pi-mono register slash commands?” Use `/scout` to see your references.

[Security and telemetry](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-scout](./banner.png)

- **One-step registration** — add Git URLs, local paths, or GitHub `owner/repo` shorthand from `/scout` or natural-language requests.
- **Local exploration** — inspect cached repositories with Pi's normal file tools.
- **Cross-session memory** — keep registered references available while their cached clones exist.
- **No duplicate clones** — adding an already registered source and branch reuses its clone; `refresh` fast-forwards it to upstream.
- **Clean context** — tell the agent only which references exist and where to inspect them; stale clones are pruned automatically.

## Typed reference discovery

`scout_list({filter?, limit?, offset?, revision?})` lists existing references
without cloning or network access. Only IDs, names, local paths, optional
branches and timestamps are returned. Stale paths are pruned consistently with
prompt context. Names need not be unique; select by ID.

Pages sort by ID, default to 20 records (maximum 100), and stay within 50,000
bytes. `filter` (maximum 256 characters) matches ID/name case-insensitively.
Results contain `repos`, `total`, `revision`, `offset`, and optional `nextOffset`.
Continue with the same filter and returned revision/nextOffset. Membership or
public identity changes invalidate continuation; restart at offset zero.
Bookkeeping-only `lastSeenAt` changes do not invalidate pages.

```js
const refs = await tools.scout_list({ filter: "reference", limit: 10 });
text(refs.repos.map(r => ({ id: r.id, path: r.path })));
// Select one, then read only the relevant files at its path.
```

Full prompt context remains the default. `--scout-context compact` advertises
the reference count and listing recipe instead of injecting every path.
When `scout_list` is inactive/excluded, full context is preserved as a fallback.
This flag does not authorize registration/removal or override tool exclusions.

Registered repositories are cloned in a private, per-user directory under the OS temp directory (`<temp>/pi-scout-<uid>` on Unix-like systems). Root and clone permissions are restricted to the current user on Unix. Set `PI_SCOUT_TMPDIR` to override the parent temp directory. Pi Scout keeps records in Pi's agent directory and reuses them across sessions while the cloned directories still exist.

Pi Scout requests a shallow clone with `--depth 1`. Git ignores this option for plain local paths and can copy the full history. For a shallow local clone, use a `file://` URL when you first register the repository. Switching to the equivalent URL later reuses the existing clone.

Use Node.js 22.19.0 or later and a Pi host with structured tool results.

## Configuration

| Variable | Purpose |
|---|---|
| `PI_SCOUT_TMPDIR` | Overrides the parent directory for temporary clones. |
| `PI_OFFLINE=1` | Disables install/update telemetry. |
| `PI_TELEMETRY=0` | Disables install/update telemetry. |

## Usage

Open the Pi Scout menu:

```text
/scout
```

Register a repository directly with a Git URL/path or GitHub shorthand:

```text
/scout https://github.com/owner/repo.git
/scout owner/repo
```

Ask the agent to register one:

```text
Register https://github.com/owner/repo.git with Pi Scout, then inspect how it implements feature flags.
```

After a repository is registered, the agent sees its local path in the system prompt and can inspect it with local file tools.

### Prompt updates

Pi Scout uses Pi's structured prompt API to update only the `scout_repos` section. When the last reference is removed or its directory disappears, the section is removed on the next prompt.

The section contains only repository names, local paths, and read-only usage guidance. Origin URLs, credentials, branch names, and other record metadata are not included.

A deliberate full-prompt override from another extension (`systemPrompt` or `forceSystemPrompt`) takes precedence. Scout does not append to or rewrite that override, so its author controls whether reference context is included. Scout tools remain available according to their normal registration rules.

Pi records section updates in the session transcript. Providers that do not support mid-conversation system changes may require a full prompt checkpoint; this does not guarantee cache savings.

## Tools

| Tool | Purpose |
|---|---|
| `scout_add` | Clone and register a Git repository as a local reference codebase, or reuse its existing clone. Takes `source` (Git URL, local path, or GitHub `owner/repo` shorthand), optional `branch` (branch or tag), and optional `refresh`. |
| `scout_rm` | Remove a repository from Pi Scout records, optionally deleting the temporary clone. Available to the model only while repos are registered. |

### Reuse and refresh

`scout_add` reuses the existing clone when the same source and `branch` are
already registered. Equivalent spellings match: `owner/repo` and its GitHub
HTTPS URL, scheme/host case, a trailing `.git` or `/` on remote URLs, URL
credentials/query, relative and absolute local paths, and `file://` URLs.
Different transports (HTTPS vs. SSH) and different branches get separate clones.
Sources must be `http(s)`, `ftp(s)`, `git`, `ssh` or `file` URLs, scp-like
`host:path`, local paths, or GitHub shorthand. Git remote-helper sources
(`<helper>::<address>`, such as `ext::` or `fd::`) and other URL schemes are
rejected because they make Git run a helper program; clone those yourself and
register the local path.
Relative local paths resolve against Pi's working directory. GitHub shorthand
needs an owner that starts with a letter or digit, so `./repo` and `../repo` are
local paths.

`branch` accepts a branch or tag name valid for `git clone --branch`. Names that
start with `-` or break Git ref-name rules are rejected before Git runs.

`refresh: true` fetches the clone's recorded upstream and fast-forwards it. It
uses the same 120-second timeout and 1 MiB output cap as cloning. Git never
prompts: HTTP username/password prompts are disabled through
`credential.interactive=false` and an empty `core.askPass` answer (credential
helpers still run), and SSH uses batch mode unless you set your own SSH command.
If the remote is unreachable,
authentication fails, local edits conflict, or upstream history was rewritten,
the call fails and the existing clone stays unchanged. Without `refresh`, reuse
makes no network request. Only clones in the current private clone directory can
be refreshed; remove and re-add older clones elsewhere.

`name` and `depth` stay out of the model-facing schema: names are inferred and
selection uses IDs, and shallow depth `1` is the intended mode for code
exploration. `/scout` still accepts an optional friendly name.

### Script results and discovery

Both tools declare output schemas and return objects, not strings, in codemode:

- `scout_add`: `{ repo, status }`, where `status` is `cloned`, `reused`, or `refreshed`.
- `scout_rm`: `{ removed: repo | null, deletedClone: boolean }`. Exact IDs take precedence over names. Use an ID when more than one repository has the same name.
- `repo`: `{ id, name, path, branch?, createdAt, lastSeenAt }`. Origin/source
  metadata is deliberately excluded from text, structured results, and renderer
  details. Pi still records caller arguments; use Git's credential mechanisms,
  not credentials embedded in `source`.

After an explicit registration request:

```js
const { repo } = await tools.scout_add({ source: "owner/repo" });
text({ id: repo.id, path: repo.path });
```

The namespace is `scout`; tool names are unchanged. Await
`describeNamespace("scout")`, `describeTool("scout_add")`, or
`searchTools("reference repository", { namespace: "scout" })` for discovery,
including with zero inline budget. When adding the first reference, start a
**new codemode call** before discovering/calling `scout_rm`: Pi snapshots the
callable tools at script start.

Clone/process/storage failures throw and reject scripted calls. A missing
removal target is successful `{ removed: null, deletedClone: false }` data.
`deletedClone: true` means deletion was requested and the removal completed;
filesystem errors throw, and state removal may already have happened. These tools
do not return a structured success object with `isError: true`.
Human-readable direct results and the `/scout` menu remain available without
codemode.

Both tools run sequentially within Pi's dispatch queue. Await dependent calls;
this is not a cross-process transaction. Addition is an idempotent local mutation
for an equivalent source and branch; cloning and `refresh` may contact a Git host. Removal is destructive, non-idempotent
(repeated names can match different records), and local-only. These advisory
hints do not authorize cloning or deletion; existing approval hooks still run.

No optional deferred/codemode exposure setting is added. Direct activation,
CLI exclusions, and conditional removal availability remain in force. Explicit
`defaultTools: ["-scout_rm"]` suppresses automatic removal-tool activation.
Manually disabling it is retained across prompts and reload, while repos remain.
If the repo set becomes empty and later gains a reference, the normal availability
transition can activate it again. Use a CLI exclusion for a lasting prohibition.

## Notes

- On startup, Pi Scout sends a best-effort install/update telemetry ping once per package version unless Pi telemetry is disabled, offline mode is enabled, or Pi runs in CI.
- Pi Scout uses local file access for exploration. It does not provide web search or remote content-fetching tools.
- Registering a Git URL still uses `git clone`, and `refresh` uses `git fetch`, so Git may contact the configured remote.
- Registered repositories are intended as read-only references unless the user explicitly asks otherwise.
- Repository state changes are serialized and persisted with atomic file replacement.
- The system prompt includes only registered repo names and local paths, not origin URLs or branch metadata.

## Development

From the monorepo root:

```bash
npm ci
npm run -w packages/pi-scout check
npm test -w packages/pi-scout
npm run -w packages/pi-scout pack:dry-run
```
