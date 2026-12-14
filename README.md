# pi-mono

I built these extensions for things I do every day in [Pi](https://pi.dev): keep a task moving across turns, check how another project solved a problem, or run tests while I work on something else.

## Install

Install only the extensions you need. For example, to give Pi a goal that lasts across turns:

```bash
pi install npm:@mocito/pi-goal
```

In Pi, try `/goal Find the cause of the failing test, fix it, and rerun the test.` Use `/goal status` to check progress or `/goal pause` to stop automatic continuation.

To try an extension for one session, use `pi -e npm:@mocito/pi-goal`. To install it only for a trusted project, use `pi install -l npm:@mocito/pi-goal`. Substitute the exact package name from the index below.

Each package below links to its own setup, examples, and limits. Use Node.js 22.19.0 or later. Extensions run with your permissions. Review the source and the package's security notes before installing.

On startup, each extension tries to report an install or update to `mocito.dev` once per version. To opt out, set `PI_TELEMETRY=0` before starting Pi or set `enableInstallTelemetry` to `false` in Pi's global settings. This does not disable provider requests.

## Find a package

### Guide the agent

| Need | Package | What it adds |
| --- | --- | --- |
| Continue a task across turns | [@mocito/pi-goal](./packages/pi-goal) | `/goal` tracks progress on the current session branch. Token budgets and deadlines control automatic continuation. |
| Document how to work in a repository | [pi-agentsmd](./packages/pi-agentsmd) | `/init` asks the model to draft `AGENTS.md` from the project's files. |
| Choose which skills Pi sees | [pi-skillful](./packages/pi-skillful) | Use `/skill:name` anywhere in a prompt and manage visibility with `/skillful`. |
| Compare implementations | [pi-scout](./packages/pi-scout) | `/scout` keeps local Git references available across sessions. |

### Work with model providers

| Need | Package | What it adds |
| --- | --- | --- |
| Request faster processing | [pi-fast](./packages/pi-fast) | `/fast` requests Fast mode on supported OpenAI models. Costs or quota use can change. |
| Check subscription limits | [pi-subs-usage](./packages/pi-subs-usage) | See usage in the footer and compare configured subscriptions with `/subs-usage`. |
| Apply edits across files | [pi-codex-tools](./packages/pi-codex-tools) | Adds `apply_patch` for OpenAI and Codex models that support grammar tools. |
| Compact long conversations | [pi-codex-compaction](./packages/pi-codex-compaction) | Supported OpenAI and Codex requests can create a checkpoint without a separate summary call. |

### Research and create

| Need | Package | What it adds |
| --- | --- | --- |
| Look up an API or a code example | [pi-web-kit](./packages/pi-web-kit) | Search the web, read pages in chunks, and retrieve library documentation. |
| Generate or edit images | [pi-codex-image-gen](./packages/pi-codex-image-gen) | Use a ChatGPT subscription and up to five reference images. The Pi tools never switch to API billing. |
| Review recordings | [pi-openai-media](./packages/pi-openai-media) | Inspect files locally with FFmpeg. Each remote analysis requires approval and a separately billed OpenAI API key. |

### Run commands and long tasks

| Need | Package | What it adds |
| --- | --- | --- |
| Check shell commands before they run | [pi-dcg](./packages/pi-dcg) | Applies your local Destructive Command Guard policy. Requires a separate `dcg` installation. |
| Run tests or a server in the background | [pi-processes](./packages/pi-processes) | On macOS and Linux, inspect output and stop jobs with `/processes`. |
| Keep a machine awake while Pi works | [pi-insomnia](./packages/pi-insomnia) | Inhibits idle sleep with `caffeinate` on macOS or `systemd-inhibit` on Linux. |

### Older Pi versions

[pi-openai-reasoning](./packages/pi-openai-reasoning) handles Codex reasoning effort changes on supported Pi versions before 1.6. **Pi 1.6 and later handle this natively.**

## Retired packages

- `pi-compound-engineering` is no longer maintained. Its last published version, 3.19.2, remains on npm and is deprecated.
  The source is available at the git tag [`archive/pi-compound-engineering`](https://github.com/jvm/pi-mono/tree/archive/pi-compound-engineering).

## Development

This repo uses npm workspaces. Run commands from the repository root unless package-specific docs say otherwise.

Pi supplies the runtime. The [development baseline](./CONTRIBUTING.md#development) explains which host the workspace tests cover.

```bash
npm ci
npm run validate
npm run test:host
```

`npm run validate` checks the package structure, runs type checks and tests, audits production dependencies, and previews the npm packages. To work on one extension, use the workspace path, even for scoped packages:

```bash
npm run -w packages/pi-goal check
npm test -w packages/pi-goal
npm run -w packages/pi-goal pack:dry-run
pi -e ./packages/pi-goal
```

See [Contributing](./CONTRIBUTING.md) and each package's development notes for additional checks.

`test:host` verifies the pinned Pi host in a disposable installation.
Run it after root validation, not concurrently: image OAuth fixtures share a
loopback callback port.

## Security

Security policy and vulnerability reporting instructions are in [SECURITY.md](./SECURITY.md). GitHub security automation includes TruffleHog, Semgrep, CodeQL, zizmor, OpenSSF Scorecard, pinned action SHAs, Dependabot, and production dependency auditing.

Never commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.

## Publishing

Maintainers publish each workspace independently. The root npm package is private. Before release, check the package's version, changelog, and `pack:dry-run` output. GitHub release tags use `<package>@<version>`, including the npm scope when present.

The publish workflow dynamically resolves `packages/<package-slug>/package.json`, validates that the tag version matches the selected package's `package.json` version, then runs `npm publish --workspace packages/<package-slug> --provenance --access public`.

For a new npm package, an authenticated maintainer must publish the first version before configuring its GitHub trusted publisher. That bootstrap publication has no CI provenance. The workflow checks npm before publishing: it skips an existing version only when its SHA-512 tarball integrity matches the local package exactly. A different artifact or registry error fails the release instead of being treated as a successful publication.

When working in Pi, the project-local `/release-package` command discovers publishable workspaces from `packages/*/package.json`, performs the validation, prints the exact commands it will run, asks for confirmation, then tags, pushes, and creates the GitHub release without invoking the agent:

```text
/release-package <package> <version>
```

The confirmation lists validation and release steps separately. During validation, press **Esc** to stop after the current check. Pi will not stage, commit, tag or push. It restores prepared version files only if they have not changed since preparation. Once validation succeeds, release steps start automatically and cancellation is locked.

## License

Unless otherwise noted, this repository is licensed under the MIT License. See [LICENSE](./LICENSE).

[pi-codex-image-gen](./packages/pi-codex-image-gen) and [pi-codex-tools](./packages/pi-codex-tools) are distributed under Apache-2.0. See each package's `LICENSE` and notices for details.
