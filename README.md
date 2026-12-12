# pi-mono

Packages that make [Pi](https://pi.dev) better at sustained engineering work: stronger workflows, richer research, safer execution, and less friction.

Each package installs independently. Pick the capability you need, then follow its linked README for setup and usage.

## Find a package

### Build and manage work

| Need | Package | What it adds |
| --- | --- | --- |
| Keep Pi working toward a durable objective | [pi-goal](./packages/pi-goal) | Long-running, branch-aware goals with automatic continuation, budgets, and progress tracking. |
| Help agents understand a repository | [pi-agentsmd](./packages/pi-agentsmd) | One-command generation of project-aware `AGENTS.md` guidance. |
| Control how skills are invoked and discovered | [pi-skillful](./packages/pi-skillful) | Inline invocation, prompt visibility controls, and session skill toggles. |
| Learn from reference implementations | [pi-scout](./packages/pi-scout) | Reusable local reference repositories for agent exploration. |

### Performance and providers

| Need | Package | What it adds |
| --- | --- | --- |
| Use supported provider fast modes on demand | [pi-fast](./packages/pi-fast) | Session-local Fast toggles for provider/model pairs that advertise faster processing. |
| Watch the active subscription's limits | [pi-subs-usage](./packages/pi-subs-usage) | Provider-aware quota bars, reset times, and credit usage using Pi's credentials. |
| Give grammar-capable Codex models their native patch tool | [pi-codex-tools](./packages/pi-codex-tools) | Raw `apply_patch` grammar tooling with Pi-style filesystem access and model-aware activation. |
| Keep long OpenAI sessions flowing | [pi-codex-compaction](./packages/pi-codex-compaction) | Automatic server-side compaction on `openai` and `openai-codex` without a separate summary request. |
| Keep Codex effort updates on older hosts | [pi-openai-reasoning](./packages/pi-openai-reasoning) | Compatibility adapter. Pi 1.6 and later handle effort updates natively; no extension is needed. |

### Research and create

| Need | Package | What it adds |
| --- | --- | --- |
| Search the web, docs, and real code | [pi-web-kit](./packages/pi-web-kit) | Context-efficient web search, page fetch, library docs, and code search tools. |
| Generate or edit images | [pi-codex-image-gen](./packages/pi-codex-image-gen) | Conversation and codemode image workflows through ChatGPT subscription auth, with a separate optional API fallback. |
| Review recordings | [pi-openai-media](./packages/pi-openai-media) | Local inspection and approval-gated audio and video analysis with a separate OpenAI API key. |

### Safety and continuity

| Need | Package | What it adds |
| --- | --- | --- |
| Stop destructive shell commands | [pi-dcg](./packages/pi-dcg) | Destructive Command Guard checks before agent or user shell commands execute. |
| Run commands without polling loops | [pi-processes](./packages/pi-processes) | Extend `bash` with background execution, task-scoped results, a live process manager, explicit attention/cleanup controls, and approved PTY input. |
| Keep a Mac or Linux machine awake while Pi works | [pi-insomnia](./packages/pi-insomnia) | Automatic macOS and Linux idle-sleep prevention for active agent runs. |

## Retired packages

- `pi-compound-engineering` is no longer maintained. Its last published version, 3.19.2, remains on npm and is deprecated.
  The source is available at the git tag [`archive/pi-compound-engineering`](https://github.com/jvm/pi-mono/tree/archive/pi-compound-engineering).

## Development

This repo uses npm workspaces. Run commands from the repository root unless package-specific docs say otherwise.

Use Node.js >=22.19.0. Pi 1.10.0 is the only development and contract-test target
across all workspaces; Pi remains a host-supplied peer dependency. Older hosts
are no longer in the test matrix. CI validates the minimum Node version and
Node 24.

```bash
npm install
npm run check
npm test
npm run pack:dry-run
npm run validate
npm run test:host
```

Package-specific validation and Pi smoke-test instructions live in each package's README and AGENTS.md.
`test:host` verifies the pinned Pi 1.10.0 host in a disposable installation.
Run it after root validation, not concurrently: image OAuth fixtures share a
loopback callback port.

## Tests

Run the monorepo test suite from the repository root:

```bash
npm test
```

## Security

Security policy and vulnerability reporting instructions are in [SECURITY.md](./SECURITY.md). GitHub security automation includes TruffleHog, Semgrep, CodeQL, zizmor, OpenSSF Scorecard, pinned action SHAs, Dependabot, and production dependency auditing.

For the full local validation loop, run:

```bash
npm run validate
```

Never commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.

## Publishing

Each package is published independently to npm from its workspace package root.

```bash
npm publish --workspace packages/pi-web-kit
```

Before publishing a package, run its package-level validation and verify the package contents:

```bash
npm run pack:dry-run --workspace packages/pi-web-kit
```

The monorepo root is private and is not intended to be published.

GitHub release publishing uses package-specific tags in the form `<package>@<version>`:

```bash
git tag pi-web-kit@0.2.2
git push origin main pi-web-kit@0.2.2
gh release create pi-web-kit@0.2.2 --title "pi-web-kit@0.2.2" --notes "..."
```

Scoped package tags are also supported, for example `@mocito/pi-goal@0.1.10`.

The publish workflow dynamically resolves `packages/<package-slug>/package.json`, validates that the tag version matches the selected package's `package.json` version, then runs `npm publish --workspace packages/<package-slug> --provenance --access public`.

For a new npm package, an authenticated maintainer must publish the first version before configuring its GitHub trusted publisher. That bootstrap publication has no CI provenance. The workflow checks npm before publishing: it skips an existing version only when its SHA-512 tarball integrity matches the local package exactly. A different artifact or registry error fails the release instead of being treated as a successful publication.

When working in Pi, the project-local `/release-package` command discovers publishable workspaces from `packages/*/package.json`, performs the validation, prints the exact commands it will run, asks for confirmation, then tags, pushes, and creates the GitHub release without invoking the agent:

```text
/release-package pi-web-kit 0.2.2
/release-package @mocito/pi-goal 0.1.10
```

The confirmation lists validation and release steps separately. During validation, press **Esc** to stop after the current check. Pi will not stage, commit, tag or push. It restores prepared version files only if they have not changed since preparation. Once validation succeeds, release steps start automatically and cancellation is locked.

## License

Unless otherwise noted, this repository is licensed under the MIT License. See [LICENSE](./LICENSE).

Individual packages may declare different licenses in their own `package.json` and `LICENSE` files. In particular, [pi-codex-image-gen](./packages/pi-codex-image-gen) is distributed under Apache-2.0 because it contains Apache-2.0-licensed material derived from OpenAI Codex.
