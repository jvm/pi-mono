# pi-agentsmd

Give coding agents the test commands, build steps, and conventions they need to work in your repository. `/init` asks Pi's active model to draft `AGENTS.md` from the files already in the project.

## Install

```bash
pi install npm:pi-agentsmd
```

Open Pi at the repository root and run `/init`. Review the generated commands before committing the file. The model is instructed not to run them.

[Security and telemetry](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Usage

![pi-agentsmd](./banner.png)

The prompt asks the model to check project configuration and documentation for:

- Non-obvious structure and package boundaries
- Exact build, test, lint, and type-check commands
- Focused verification steps and prerequisites
- Generated or protected files
- Conventions not enforced by tooling
- Repository-specific security and completion criteria

It asks the model to link to existing guidance instead of copying it and to avoid installing dependencies.

### Update existing AGENTS.md

If `AGENTS.md` already exists, use `--force` to reconcile it:

```bash
/init --force
```

Without `--force`, `/init` leaves an existing file alone. With `--force`, the model is asked to retain accurate guidance and correct stale or duplicate information. Review the diff before accepting it.

## How it works

The `/init` command sends a structured prompt to the active AI model. The model uses its file tools to inspect the repository and generate an `AGENTS.md` file tailored to the project. The package itself does not write the file — it delegates entirely to the model.

## Development

From the monorepo root:

```bash
npm ci
npm run -w packages/pi-agentsmd check
npm test -w packages/pi-agentsmd
npm run -w packages/pi-agentsmd pack:dry-run
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development workflow and pull request guidelines.

## License

MIT. See [LICENSE](LICENSE).

Includes a prompt derived from [OpenAI Codex](https://github.com/openai/codex), licensed under the Apache License 2.0. See [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES).
