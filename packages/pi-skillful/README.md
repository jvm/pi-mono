# pi-skillful

Use one or more skills in a Pi prompt. Choose which skills the model can find automatically. You do not need to edit the skill files.

## Install

```bash
pi install npm:pi-skillful
```

Run `/skillful` in Pi to choose which skills the model can see.

To use a specific skill, type `/skill:name` anywhere in your prompt. Replace `name` with the name of an installed skill.

[Security](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Features

![pi-skillful](./banner.png)

- **Progressive skill loading**: discover `.agents/skills/` from every ancestor directory (like `AGENTS.md`), not just within the git repo boundary.
- **Inline skill invocation**: invoke one or more skills anywhere in a prompt with `/skill:name`.
- **Skill prompt visibility**: choose which skills are hidden from the model's automatic skill-discovery prompt while keeping them explicitly invokable.
- **Session skill toggles**: assign up to nine skills to number slots and toggle model visibility while writing a prompt.

### Progressive skill loading

Pi discovers `.agents/skills/` directories in ancestor folders, but stops at the git repo root — skills above the repo boundary are invisible. `pi-skillful` removes that boundary by walking the full ancestor chain to the filesystem root, mirroring how `AGENTS.md` context files work.

No configuration needed. When a git repo is detected, `pi-skillful` automatically contributes `.agents/skills/` directories from parent directories above the repo root (excluding `~/.agents/skills/`, which Pi already loads globally). In projects without a git repo, Pi already walks to the filesystem root and this feature has no effect.

Skill name collisions follow Pi's first-wins rule: skills discovered closer to the working directory take precedence over skills with the same name found higher up.

### Inline skill invocation

Vanilla Pi expands `/skill:name` only when it appears at the beginning of the prompt. `pi-skillful` expands known skill markers anywhere in the prompt, including multiple skills:

```text
Use /skill:code-security and /skill:semgrep to review this change.
```

The extension replaces each known marker with that skill's `SKILL.md` content before Pi's built-in skill/template expansion runs.

### Skill prompt visibility

Hide skills from the `<available_skills>` section of the system prompt without editing each skill's `disable-model-invocation` frontmatter.

Hidden skills:

- appear in the startup `[Skills]` list in the theme's error color, while visible skills appear dimmed;
- are not advertised to the model for automatic skill selection;
- remain loaded by Pi;
- remain available for explicit invocation with `/skill:name`, including inline invocation.

Skills bundled in Pi packages are never affected by `skillful`; only global and project skills can be hidden or toggled.

Configuration is stored under the `skillful` key in Pi settings:

```json
{
  "skillful": {
    "hiddenSkills": ["pdf", "xlsx"],
    "descriptionKey": "space"
  }
}
```

Supported scopes:

- Global: `settings.json` in Pi's agent directory (`~/.pi/agent/settings.json` by default, or `$PI_CODING_AGENT_DIR/settings.json` when set)
- Project: `.pi/settings.json`

Project visibility, toggle slots, and `descriptionKey` inherit global settings. Changing visibility or slots in the Project tab writes a full project override containing both `hiddenSkills` and `toggleSlots`; matching values remove those keys so the project inherits global settings again. An explicitly configured project `descriptionKey` overrides the global key.

Open the menu with:

```text
/skillful
```

**Custom UI support.** The menu marks the active scope with brackets (`[Global]` or `[Project]`) so it remains visible with plain themes such as [Pi Web](https://github.com/agegr/pi-web)'s. RPC clients must implement Pi's custom UI components. If the client does not support them, `/skillful` shows a warning.

**Stable descriptions.** Description previews stay at two lines while navigating, so different description lengths do not resize the menu. Press `descriptionKey` (`Space` by default) to open or close the complete description in a bounded, scrollable view.

The menu lists configurable skills alphabetically. The configured Pi Confirm action (`Enter` by default) continues to toggle the selected skill, including while filtering; `1` through `9` assigns or clears that scope's session toggle slot. In the Project tab, inherited on/off values are shown normally; project overrides are highlighted. Visibility and toggle slots are independent.

Project settings are read and the Project tab is available only when Pi trusts the current project. In an untrusted project, `pi-skillful` ignores `.pi/settings.json` and exposes only global settings.

When the project settings file contains only `skillful` settings and the project override is removed, `.pi/settings.json` is deleted instead of leaving an empty settings file behind.

### Session skill toggles

Assign skills to up to nine prompt-editor slots with JSON settings:

```json
{
  "skillful": {
    "hiddenSkills": ["pdf", "xlsx"],
    "toggleSlots": {
      "1": "typescript",
      "2": "code-review",
      "3": "git"
    },
    "toggleModifier": "alt",
    "descriptionKey": "space"
  }
}
```

The top border of the prompt editor shows each slot as `N skill-name`. The editor shortens long names to keep all slot numbers visible. Active slots use the accent color. Inactive slots use the muted color.

By default, press `alt+1` through `alt+9` to switch a slot on or off for this session. The editor handles only the configured modifier and assigned numbers while it has focus. If you have no slots, it reserves no shortcuts.

If a project override defines `toggleSlots`, it replaces the global list. Otherwise, the Project tab shows the global slots and the editor uses them.

`toggleModifier` defaults to `"alt"`. Supported values are `"alt"`, `"ctrl"`, `"ctrl+shift"`, `"alt+shift"`, `"ctrl+alt"`, and `"ctrl+alt+shift"`. Change it if your terminal reserves `alt+number` shortcuts. An explicitly configured project value takes precedence over the global value, including explicit `"alt"`. Unsupported explicit values fall back to `"alt"` in that scope.

`descriptionKey` defaults to `"space"` and accepts Pi key identifiers such as `"ctrl+o"`. Invalid or empty values fall back to `"space"`. If it conflicts with an existing menu action, that action keeps its behavior and the description shortcut is not shown.

Available key combinations depend on the client. In Pi Web, prefer printable keys or simple combinations such as `"ctrl+o"` and `"alt+o"`; function keys, Super, and multi-modifier combinations may not be transmitted by its input bridge.

On app startup, non-hidden skills are active and hidden skills are inactive. Within a running Pi process, `/new` preserves the current toggle state for the new session. Resuming, forking, cloning, reloading, or restarting Pi resets toggle state from settings. Inline `/skill:name` invocation remains explicit and works even when that skill is inactive. Skills bundled in Pi packages are never modified by these toggles.

### Prompt updates and extension composition

Toggle-border colors follow the current theme without another toggle or reload.
At very narrow widths, the complete border is clipped to the available columns.

Visibility controls and toggles use Pi's structured `systemPromptOptions.skills` API instead of rewriting the full system prompt. Pi records skill-list changes in the session transcript alongside updates from other extensions such as Scout.

An active slot can lift a restriction from `skillful.hiddenSkills`, but does not clear `disable-model-invocation` frontmatter or a restriction applied by an earlier prompt handler. Later handlers see the updated list and can apply their own policy. Package-bundled skills remain outside Skillful's visibility controls and toggle slots.

A deliberate full-prompt override from another extension (`systemPrompt` or `forceSystemPrompt`) takes precedence. Skillful updates the structured skill list but does not rewrite that override; its author controls any skill descriptions embedded in the replacement text. Explicit skill invocation remains available.

Structured changes let Pi update individual prompt sections. Providers that cannot accept mid-conversation system changes may still need a full prompt checkpoint; cache savings are not guaranteed.

## Usage

1. Start Pi in a project with this package installed.
2. Run `/skillful`.
3. Select the Global or Project tab.
4. Toggle skills on/off.
5. Send a prompt normally, or explicitly invoke hidden skills with `/skill:name` anywhere in the prompt.

Example:

```text
Please analyze this using /skill:code-security, then summarize the risk.
```

## Development

This package is source-distributed. Pi loads the TypeScript extensions directly via its extension loader.

From the monorepo root:

```bash
npm ci
npm run -w packages/pi-skillful check
npm test -w packages/pi-skillful
npm run -w packages/pi-skillful pack:dry-run
```

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for development workflow and pull request guidelines.

## Security

Please report security issues privately. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).
