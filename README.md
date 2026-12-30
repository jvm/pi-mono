# pi-mono

A collection of extensions for the [Pi](https://pi.dev) coding agent. Each extension is published separately, so you can use it on its own or combine it with others.

## Install

Use Node.js 22.19.0 or later. Extensions run with your permissions. Before you install an extension, review its source and security notes.

For plain-text terminal indicators instead of the default icons in Goal, Fast, DCG and Insomnia, start Pi with `PI_MONO_FOOTER=text pi`. Each extension supports this independently.

At startup, extensions report their name, version and runtime information to the project maintainer at `mocito.dev` once per version. Pi's `--offline` mode disables this. To opt out without going offline, set `PI_TELEMETRY=0` or `"enableInstallTelemetry": false` in global Pi settings.

Choose a package from the [index](#find-a-package). For example, to give Pi a goal that lasts across turns, install `@mocito/pi-goal`:

```bash
pi install npm:@mocito/pi-goal
```

In Pi, try `/goal Find the cause of the failing test, fix it, and rerun the test.`

- To check progress, run `/goal status`.
- To stop automatic continuation, run `/goal pause`.

For a different installation scope, use one of these commands instead:

| Scope | Command |
| --- | --- |
| One session, without installation | `pi -e npm:@mocito/pi-goal` |
| Current trusted project only | `pi install -l npm:@mocito/pi-goal` |

## Find a package

Use the exact package name in the install command. Select a package below for setup instructions, examples, and limits.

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
| Change direction mid-response | [pi-codex-transport](./packages/pi-codex-transport) | Send queued steering to a running GPT-6 response over WebSockets with Codex, ChatGPT sign-in or an OpenAI API key. |
| Check subscription limits | [pi-subs-usage](./packages/pi-subs-usage) | See usage in the footer and compare configured subscriptions with `/subs-usage`. |
| Apply edits across files | [pi-codex-tools](./packages/pi-codex-tools) | Adds `apply_patch` for OpenAI and Codex models that support grammar tools. |
| Compact long conversations | [pi-codex-compaction](./packages/pi-codex-compaction) | Supported OpenAI and Codex requests can create a checkpoint without a separate summary call. |

### Research and create

| Need | Package | What it adds |
| --- | --- | --- |
| Look up an API or a code example | [pi-web-kit](./packages/pi-web-kit) | Search the web, read pages in chunks, and retrieve library documentation. |
| Generate or edit images | [pi-codex-image-gen](./packages/pi-codex-image-gen) | Use a ChatGPT subscription and up to five reference images. The Pi tools never switch to API billing. |
| Generate sound effects and music | [pi-codex-sound](./packages/pi-codex-sound) | Use a ChatGPT subscription to create WAV clips. No Codex CLI or API key needed. |
| Review recordings | [pi-openai-media](./packages/pi-openai-media) | Inspect files locally with FFmpeg. Each remote analysis requires approval and a separately billed OpenAI API key. |

### Run commands and long tasks

| Need | Package | What it adds |
| --- | --- | --- |
| Check shell commands before they run | [pi-dcg](./packages/pi-dcg) | Applies your local Destructive Command Guard policy. Requires a separate `dcg` installation. |
| Run tests or a server in the background | [pi-processes](./packages/pi-processes) | On macOS and Linux, inspect output and stop jobs with `/processes`. |
| Keep a machine awake while Pi works | [pi-insomnia](./packages/pi-insomnia) | Inhibits idle sleep with `caffeinate` on macOS or `systemd-inhibit` on Linux. |

## Retired packages

- `pi-openai-reasoning` is no longer maintained. Pi 1.6 and later handle Codex reasoning effort changes directly. Use Pi's thinking selector or the SDK method `setThinkingLevel`. You do not need to migrate sessions.
  The last published version is 0.3.2. See the [archived source](https://github.com/jvm/pi-mono/tree/archive/pi-openai-reasoning/packages/pi-openai-reasoning).
- `pi-compound-engineering` is no longer maintained. Its last published version, 3.19.2, remains on npm and is deprecated.
  The source is available at the git tag [`archive/pi-compound-engineering`](https://github.com/jvm/pi-mono/tree/archive/pi-compound-engineering).

## Development

See [Contributing](./CONTRIBUTING.md#development) for workspace setup, focused checks and CI. To try a checkout in Pi without installing it, run `pi -e ./packages/pi-goal` from the repository root, substituting the desired workspace.

## Security

Report suspected vulnerabilities privately. See [SECURITY.md](./SECURITY.md) for reporting instructions and automated checks.

Never commit API keys, tokens, auth headers, local Pi settings, provider configuration containing secrets, or machine-specific paths.

## Publishing

Maintainers release workspaces independently. See [Maintaining](./MAINTAINING.md) for Pi upgrades, release checks and publishing.

## License

Unless otherwise noted, this repository is licensed under the MIT License. See [LICENSE](./LICENSE).

[pi-codex-image-gen](./packages/pi-codex-image-gen) and [pi-codex-tools](./packages/pi-codex-tools) are distributed under Apache-2.0. See each package's `LICENSE` and notices for details.
