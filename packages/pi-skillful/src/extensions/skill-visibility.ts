import { stripVTControlCharacters } from "node:util";
import {
  DynamicBorder,
  getSettingsListTheme,
  InteractiveMode,
  type ExtensionAPI,
  type Skill,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Key,
  type KeyId,
  type KeybindingsManager,
  matchesKey,
  type SettingItem,
  SettingsList,
  truncateToWidth,
  type TUI,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  normalizeSkillName,
  normalizeSkillNames,
  readEffectiveHiddenSkills,
  readScopedSkillfulSettings,
  SKILL_TOGGLE_SLOTS,
  type SkillfulScope,
  type SkillToggleSlot,
  writeHiddenSkills,
  writeProjectSkillfulOverride,
  writeToggleSlots,
} from "../config.js";
import { isTopLevelSkill, listLoadedSkills, type LoadedSkillInfo } from "../skills.js";
import { hasActiveSessionSkillToggles, refreshSessionSkillToggles } from "./session-skill-toggles.js";
const SCOPES: SkillfulScope[] = ["global", "project"];
const DESCRIPTION_LINES = 2;
// SettingsList forwards these actions to its search input.
const SEARCH_ACTIONS = [
  "tui.editor.undo", "tui.editor.deleteCharBackward", "tui.editor.deleteCharForward",
  "tui.editor.deleteWordBackward", "tui.editor.deleteWordForward",
  "tui.editor.deleteToLineStart", "tui.editor.deleteToLineEnd",
  "tui.editor.yank", "tui.editor.yankPop", "tui.editor.cursorLeft", "tui.editor.cursorRight",
  "tui.editor.cursorLineStart", "tui.editor.cursorLineEnd",
  "tui.editor.cursorWordLeft", "tui.editor.cursorWordRight",
] as const;
const DESCRIPTION_DETAIL_CHROME_LINES = 6;
const DESCRIPTION_DETAIL_MAX_LINES = 12;
const DESCRIPTION_DETAIL_RESERVED_LINES = 2;
const STORE_KEY = Symbol.for("pi-skillful.skillVisibilityStore");
// Install the new component contract even after reloading a V3-patched process.
const STARTUP_PATCH_KEY = Symbol.for("pi-skillful.startupPatchV4");

function formatKeyList(keys: string[], fallback: string): string {
  const labels = [...new Set(keys)].map((key) =>
    key
      .split("+")
      .map((part) => (part === "escape" ? "Esc" : `${part.charAt(0).toUpperCase()}${part.slice(1)}`))
      .join("+"),
  );
  return labels.join("/") || fallback;
}

function canonicalKeyId(key: string, legacyControls = false): string {
  const parts = key.toLowerCase().split("+");
  const base = parts.pop() || "";
  const aliases: Record<string, string> = { esc: "escape", return: "enter" };
  const canonical = [...new Set(parts)].sort().concat(aliases[base] || base).join("+");
  if (!legacyControls) return canonical;
  const legacyAliases: Record<string, string> = {
    "ctrl+@": "ctrl+space",
    "ctrl+h": "backspace",
    "ctrl+i": "tab",
    "ctrl+j": "enter",
    "ctrl+m": "enter",
    "ctrl+[": "escape",
    "ctrl+?": "backspace",
  };
  return legacyAliases[canonical] || canonical;
}

interface SkillVisibilityStore {
  hiddenSkillsByCwd: Map<string, Set<string>>;
  theme: Theme | null;
  getTheme?: () => Theme | undefined;
}

interface ExpandableTextLike {
  getCollapsedText?: () => string;
  build?: () => string;
  invalidate?: () => void;
  setText: (text: string) => void;
}

interface BoxLike {
  children: unknown[];
}

interface InteractiveModeLike {
  loadedResourcesContainer?: BoxLike;
  showLoadedResources?: (options?: unknown) => void;
  getStartupExpansionState?: () => boolean;
  session?: { resourceLoader?: { getSkills: () => { skills: Skill[]; diagnostics: unknown[] } } };
  sessionManager?: { getCwd?: () => string };
}

const store = (((globalThis as Record<PropertyKey, unknown>)[STORE_KEY] as SkillVisibilityStore | undefined) ??= {
  hiddenSkillsByCwd: new Map<string, Set<string>>(),
  theme: null,
}) as SkillVisibilityStore;

type SkillListItem = LoadedSkillInfo;
type HiddenSkillsByScope = Record<SkillfulScope, Set<string>>;
type ToggleSlotsByScope = Record<SkillfulScope, Partial<Record<SkillToggleSlot, string>>>;
type DefinedByScope = Record<SkillfulScope, boolean>;
type DescriptionKeysByScope = Record<SkillfulScope, KeyId>;

interface SkillfulVisibilityMenuOptions {
  cwd: string;
  descriptionKeysByScope: DescriptionKeysByScope;
  projectTrusted: boolean;
  mode: "tui" | "rpc";
  skills: SkillListItem[];
  hiddenByScope: HiddenSkillsByScope;
  hiddenSkillsDefinedByScope: DefinedByScope;
  toggleSlotsByScope: ToggleSlotsByScope;
  toggleSlotsDefinedByScope: DefinedByScope;
  keybindings: KeybindingsManager;
  theme: Theme;
  tui: TUI;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  onToggleSlotsChanged: () => Promise<void>;
  done: () => void;
}

interface SettingsListSelectionView {
  filteredItems?: SettingItem[];
  items?: SettingItem[];
  selectedIndex?: number;
  submenuComponent?: unknown;
}

function setStartupTheme(ui: { readonly theme: Theme }): void {
  // Pi's theme proxy stays live across theme changes. For UIs that replace
  // the theme object, follow the getter without keeping the UI or runner alive.
  const source = new WeakRef(ui);
  store.theme = ui.theme;
  store.getTheme = () => source.deref()?.theme;
}

export default function skillVisibility(pi: ExtensionAPI) {
  installStartupSkillListPatch();

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    setStartupTheme(ctx.ui);
    await refreshHiddenSkillCache(ctx.cwd, ctx.isProjectTrusted());
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (hasActiveSessionSkillToggles(pi)) return;

    const hidden = ctx.mode === "tui"
      ? await refreshHiddenSkillCache(ctx.cwd, ctx.isProjectTrusted())
      : await readEffectiveHiddenSkills(ctx.cwd, ctx.isProjectTrusted());
    if (hidden.size === 0 || !event.systemPromptOptions.skills?.length) return;

    event.systemPromptOptions.skills = event.systemPromptOptions.skills.map((skill) =>
      isTopLevelSkill(skill) && hidden.has(skill.name) ? { ...skill, disableModelInvocation: true } : skill,
    );
  });

  pi.registerCommand("skillful", {
    description: "Open the pi-skillful skill visibility menu.",
    handler: async (_args, ctx) => {
      const mode = ctx.mode;
      if (!ctx.hasUI || (mode !== "tui" && mode !== "rpc")) {
        ctx.ui.notify("/skillful requires interactive UI", "warning");
        return;
      }

      const skills = getSkillItems(pi);
      if (skills.length === 0) {
        ctx.ui.notify("No skills are currently loaded.", "info");
        return;
      }

      const projectTrusted = ctx.isProjectTrusted();
      const scoped = await readScopedSkillfulSettings(ctx.cwd, projectTrusted);
      const opened = await ctx.ui.custom<true>((tui, theme, keybindings, done) =>
        new SkillfulVisibilityMenu({
          cwd: ctx.cwd,
          descriptionKeysByScope: {
            global: scoped.global.descriptionKey,
            project: scoped.project.descriptionKeyDefined
              ? scoped.project.descriptionKey
              : scoped.global.descriptionKey,
          },
          projectTrusted,
          mode,
          skills,
          hiddenByScope: {
            global: new Set(scoped.global.hiddenSkills),
            project: new Set(scoped.project.hiddenSkills),
          },
          hiddenSkillsDefinedByScope: {
            global: scoped.global.hiddenSkillsDefined,
            project: scoped.project.hiddenSkillsDefined,
          },
          toggleSlotsByScope: {
            global: { ...scoped.global.toggleSlots },
            project: { ...scoped.project.toggleSlots },
          },
          toggleSlotsDefinedByScope: {
            global: scoped.global.toggleSlotsDefined,
            project: scoped.project.toggleSlotsDefined,
          },
          keybindings,
          theme,
          tui,
          notify: (message, type) => ctx.ui.notify(message, type),
          onToggleSlotsChanged: () =>
            refreshSessionSkillToggles(pi, ctx.cwd, projectTrusted, ctx.mode === "tui" ? ctx.ui : undefined),
          done: () => done(true),
        }),
      );
      if (opened !== true) ctx.ui.notify("/skillful requires custom UI support", "warning");
    },
  });
}

async function refreshHiddenSkillCache(cwd: string, projectTrusted: boolean): Promise<Set<string>> {
  const hidden = await readEffectiveHiddenSkills(cwd, projectTrusted);
  store.hiddenSkillsByCwd.set(cwd, hidden);
  return hidden;
}

// Pi has no public hook for styling the built-in startup resource list, so patch the
// prototype from Pi's own module and keep the workaround isolated here.
export function installStartupSkillListPatch(
  realPrototype: InteractiveModeLike = (InteractiveMode as unknown as { prototype: InteractiveModeLike }).prototype,
): void {
  if (!realPrototype) return;

  const patchState = realPrototype as Record<PropertyKey, unknown>;
  if (patchState[STARTUP_PATCH_KEY]) return;

  const original = realPrototype.showLoadedResources;
  if (typeof original !== "function") return;

  realPrototype.showLoadedResources = function (this: InteractiveModeLike, options?: unknown): void {
    const loader = this.session?.resourceLoader;
    const originalGetSkills = loader?.getSkills;
    if (!loader || typeof originalGetSkills !== "function") {
      original.call(this, options);
      return;
    }

    const cwd = this.sessionManager?.getCwd?.();
    let rawSkillNames: string[] = [];
    loader.getSkills = () => {
      const result = originalGetSkills.call(loader);
      rawSkillNames = result.skills.map((skill) => normalizeSkillName(skill.name));
      return result;
    };

    try {
      original.call(this, options);
    } finally {
      loader.getSkills = originalGetSkills;
    }

    if (rawSkillNames.length === 0 || !cwd || !this.loadedResourcesContainer) return;

    const colorized = () => buildColorizedSkillList(
      rawSkillNames,
      store.hiddenSkillsByCwd.get(cwd) ?? new Set<string>(),
      store.getTheme?.() ?? store.theme,
    );
    const collapsedText = buildColorizedSkillList(rawSkillNames, new Set(), null);
    // Pi clears and rebuilds this container, including during /reload.
    for (const entry of this.loadedResourcesContainer.children) {
      const child = entry as ExpandableTextLike | undefined;
      if (child && typeof child.build === "function") {
        // Pi 1.x closes over expansion state in ThemedText.build instead of
        // exposing getCollapsedText. Decorate only the compact skill list;
        // leave expanded paths and other sections to Pi. Rebuild colors on
        // invalidation so theme changes never retain captured ANSI strings.
        const build = child.build;
        if (!stripVTControlCharacters(build.call(child)).startsWith("[Skills]\n")) continue;
        child.build = () => {
          const text = build.call(child);
          return stripVTControlCharacters(text) === collapsedText ? colorized() : text;
        };
        child.invalidate?.();
        break;
      }
      if (!child || typeof child.getCollapsedText !== "function") continue;
      if (!child.getCollapsedText().includes("[Skills]")) continue;

      // Retain the older Pi component contract without collapsing an
      // initially expanded resource listing.
      child.getCollapsedText = colorized;
      if (!this.getStartupExpansionState?.()) child.setText(colorized());
      break;
    }
  };

  patchState[STARTUP_PATCH_KEY] = true;
}

function displaySkillText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
}

export function buildColorizedSkillList(names: string[], hidden: Set<string>, theme: Theme | null): string {
  const sorted = [...names].sort((a, b) => a.localeCompare(b));
  if (!theme) return `[Skills]\n  ${sorted.map(displaySkillText).join(", ")}`;

  const header = theme.fg("mdHeading", "[Skills]");
  const parts = sorted.map((name) => theme.fg(hidden.has(name) ? "error" : "dim", displaySkillText(name)));
  return `${header}\n  ${parts.join(", ")}`;
}

function getSkillItems(pi: ExtensionAPI): SkillListItem[] {
  return listLoadedSkills(pi.getCommands()).filter(isTopLevelSkill).map((skill) => ({
    ...skill,
    description: displaySkillText(skill.description || "No skill description provided."),
  }));
}

class SkillfulVisibilityMenu implements Component {
  private readonly cwd: string;
  private readonly descriptionKeysByScope: DescriptionKeysByScope;
  private readonly projectTrusted: boolean;
  private readonly mode: "tui" | "rpc";
  private readonly scopes: SkillfulScope[];
  private readonly skills: SkillListItem[];
  private readonly hiddenByScope: HiddenSkillsByScope;
  private readonly hiddenSkillsDefinedByScope: DefinedByScope;
  private readonly toggleSlotsByScope: ToggleSlotsByScope;
  private readonly toggleSlotsDefinedByScope: DefinedByScope;
  private readonly keybindings: KeybindingsManager;
  private readonly theme: Theme;
  private readonly tui: TUI;
  private readonly notify: (message: string, type?: "info" | "warning" | "error") => void;
  private readonly onToggleSlotsChanged: () => Promise<void>;
  private readonly done: () => void;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private scope: SkillfulScope;
  private settingsList: SettingsList;
  private descriptionExpanded = false;
  private descriptionScroll = 0;
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(options: SkillfulVisibilityMenuOptions) {
    this.cwd = options.cwd;
    this.descriptionKeysByScope = options.descriptionKeysByScope;
    this.projectTrusted = options.projectTrusted;
    this.mode = options.mode;
    this.scopes = options.projectTrusted ? SCOPES : ["global"];
    this.scope = options.projectTrusted ? "project" : "global";
    this.skills = options.skills;
    this.hiddenByScope = options.hiddenByScope;
    this.hiddenSkillsDefinedByScope = options.hiddenSkillsDefinedByScope;
    this.toggleSlotsByScope = options.toggleSlotsByScope;
    this.toggleSlotsDefinedByScope = options.toggleSlotsDefinedByScope;
    this.keybindings = options.keybindings;
    this.theme = options.theme;
    this.tui = options.tui;
    this.notify = options.notify;
    this.onToggleSlotsChanged = options.onToggleSlotsChanged;
    this.done = options.done;
    this.topBorder = new DynamicBorder((text: string) => this.theme.fg("accent", text));
    this.bottomBorder = new DynamicBorder((text: string) => this.theme.fg("accent", text));
    this.settingsList = this.createSettingsList();
  }

  render(width: number): string[] {
    if (this.descriptionExpanded) return this.renderDescriptionDetail(width);
    return [
      ...this.topBorder.render(width),
      truncateToWidth(`  ${this.theme.bold(this.theme.fg("accent", "pi-skillful"))}  ${this.renderTabs()}`, width),
      truncateToWidth(this.theme.fg("dim", "  Toggle skills shown in the model-invocation system prompt"), width),
      "",
      ...this.settingsList.render(width).slice(0, -2),
      "",
      ...this.renderSelectedDescription(width),
      "",
      truncateToWidth(this.theme.fg("dim", this.renderHelp()), width),
      ...this.bottomBorder.render(width),
    ];
  }

  handleInput(data: string): void {
    if (this.descriptionExpanded) {
      if (this.keybindings.matches(data, "tui.select.confirm")) {
        this.toggleSelectedSkill();
        return;
      }
      if (this.keybindings.matches(data, "tui.select.cancel")) {
        this.descriptionExpanded = false;
        this.tui.requestRender();
        return;
      }

      const pageSize = this.descriptionPageSize();
      let scrollDelta = 0;
      if (this.keybindings.matches(data, "tui.select.up")) scrollDelta = -1;
      else if (this.keybindings.matches(data, "tui.select.down")) scrollDelta = 1;
      else if (this.keybindings.matches(data, "tui.select.pageUp")) scrollDelta = -pageSize;
      else if (this.keybindings.matches(data, "tui.select.pageDown")) scrollDelta = pageSize;

      if (scrollDelta !== 0) {
        this.descriptionScroll = Math.max(0, this.descriptionScroll + scrollDelta);
        this.tui.requestRender();
        return;
      }
      if (matchesKey(data, this.descriptionKeysByScope[this.scope])) {
        this.descriptionExpanded = false;
        this.tui.requestRender();
      }
      return;
    }
    if (this.keybindings.matches(data, "tui.select.confirm")) {
      this.toggleSelectedSkill();
      return;
    }
    if (
      this.keybindings.matches(data, "tui.select.cancel") ||
      this.keybindings.matches(data, "tui.select.up") ||
      this.keybindings.matches(data, "tui.select.down")
    ) {
      this.settingsList.handleInput(data);
      this.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
      this.switchScope(1);
      return;
    }
    if (matchesKey(data, Key.shift(Key.tab)) || matchesKey(data, Key.left)) {
      this.switchScope(-1);
      return;
    }
    if (/^[1-9]$/.test(data)) {
      this.toggleSelectedSkillSlot(data as SkillToggleSlot);
      return;
    }
    if (matchesKey(data, this.descriptionKeysByScope[this.scope]) && !this.descriptionKeyConflictsWithExistingAction()) {
      if (this.selectedSkillName()) {
        this.descriptionExpanded = true;
        this.descriptionScroll = 0;
        this.tui.requestRender();
      }
      return;
    }

    this.settingsList.handleInput(data);
    this.tui.requestRender();
  }

  invalidate(): void {
    this.topBorder.invalidate();
    this.bottomBorder.invalidate();
    this.settingsList.invalidate();
  }

  private renderSelectedDescription(width: number): string[] {
    const name = this.selectedSkillName();
    const skill = this.skills.find((candidate) => candidate.name === name);
    const contentWidth = Math.max(1, width - 4);
    const wrapped = wrapTextWithAnsi(skill?.description ?? "", contentWidth);
    const lines = wrapped.slice(0, DESCRIPTION_LINES);

    if (wrapped.length > DESCRIPTION_LINES) {
      lines[DESCRIPTION_LINES - 1] = truncateToWidth(`${lines[DESCRIPTION_LINES - 1]}…`, contentWidth, "…");
    }
    while (lines.length < DESCRIPTION_LINES) lines.push("");

    return lines.map((line) => truncateToWidth(this.theme.fg("dim", `  ${line}`), width));
  }

  private renderDescriptionDetail(width: number): string[] {
    const name = this.selectedSkillName();
    const skill = this.skills.find((candidate) => candidate.name === name);
    const description = skill?.description ?? "";
    const descriptionLines = wrapTextWithAnsi(description, Math.max(1, width - 4));
    const pageSize = this.descriptionPageSize();
    const maxScroll = Math.max(0, descriptionLines.length - pageSize);
    this.descriptionScroll = Math.min(this.descriptionScroll, maxScroll);
    const visibleLines = descriptionLines.slice(this.descriptionScroll, this.descriptionScroll + pageSize);
    const visibleEnd = this.descriptionScroll + visibleLines.length;
    const descriptionBackKeys = this.descriptionKeyConflictsWithExistingAction(true)
      ? []
      : [this.descriptionKeysByScope[this.scope]];
    const backKeys = formatKeyList(
      [...descriptionBackKeys, ...this.keybindings.getKeys("tui.select.cancel")],
      "Description/Cancel",
    );
    const confirmKeys = formatKeyList(this.keybindings.getKeys("tui.select.confirm"), "Confirm");
    const scrollKeys = formatKeyList(
      [...this.keybindings.getKeys("tui.select.up"), ...this.keybindings.getKeys("tui.select.down")],
      "Up/Down",
    );
    const scrollHelp = maxScroll > 0 ? ` · ${scrollKeys} scroll · ${this.descriptionScroll + 1}-${visibleEnd}/${descriptionLines.length}` : "";

    return [
      ...this.topBorder.render(width),
      truncateToWidth(`  ${this.theme.bold(this.theme.fg("accent", displaySkillText(name || "Skill description")))}`, width),
      "",
      ...visibleLines.map((line) => truncateToWidth(this.theme.fg("dim", `  ${line}`), width)),
      "",
      truncateToWidth(this.theme.fg("dim", `  ${backKeys} back · ${confirmKeys} on/off${scrollHelp}`), width),
      ...this.bottomBorder.render(width),
    ];
  }

  private descriptionPageSize(): number {
    if (this.mode !== "tui") return DESCRIPTION_DETAIL_MAX_LINES;
    return Math.max(
      1,
      Math.min(
        DESCRIPTION_DETAIL_MAX_LINES,
        (this.tui.terminal?.rows ?? 24) - DESCRIPTION_DETAIL_CHROME_LINES - DESCRIPTION_DETAIL_RESERVED_LINES,
      ),
    );
  }

  private renderTabs(): string {
    return this.scopes
      .map((scope) => {
        const label = scope === "global" ? "Global" : "Project";
        if (scope !== this.scope) return this.theme.fg("muted", ` ${label} `);

        return this.theme.bg("selectedBg", this.theme.fg("accent", `[${label}]`));
      })
      .join(" ");
  }

  private descriptionKeyConflictsWithExistingAction(includePaging = false): boolean {
    const keys = [
      ...this.keybindings.getKeys("tui.select.confirm"),
      ...this.keybindings.getKeys("tui.select.cancel"),
      ...this.keybindings.getKeys("tui.select.up"),
      ...this.keybindings.getKeys("tui.select.down"),
      ...(includePaging
        ? [...this.keybindings.getKeys("tui.select.pageUp"), ...this.keybindings.getKeys("tui.select.pageDown")]
        : [Key.tab, Key.right, Key.shift(Key.tab), Key.left, ...SKILL_TOGGLE_SLOTS,
          ...SEARCH_ACTIONS.flatMap((action) => this.keybindings.getKeys(action))]),
    ];
    const legacyControls = this.mode !== "tui" || this.tui.terminal?.kittyProtocolActive !== true;
    const descriptionKey = canonicalKeyId(this.descriptionKeysByScope[this.scope], legacyControls);
    return keys.some((key) => canonicalKeyId(key, legacyControls) === descriptionKey);
  }

  private renderHelp(): string {
    const scopeHelp = this.projectTrusted ? "Tab/←/→ scope · " : "";
    const confirmKeys = formatKeyList(this.keybindings.getKeys("tui.select.confirm"), "Confirm");
    const descriptionHelp = this.descriptionKeyConflictsWithExistingAction()
      ? ""
      : `${formatKeyList([this.descriptionKeysByScope[this.scope]], "Description")} details · `;
    const cancelKeys = formatKeyList(this.keybindings.getKeys("tui.select.cancel"), "Cancel");
    return `  Type to search · ${scopeHelp}1-9 slot · ${confirmKeys} on/off · ${descriptionHelp}${cancelKeys} close`;
  }

  private switchScope(direction: 1 | -1): void {
    const current = this.scopes.indexOf(this.scope);
    this.scope = this.scopes[(current + direction + this.scopes.length) % this.scopes.length];
    this.settingsList = this.createSettingsList();
    this.tui.requestRender();
  }

  private createSettingsList(): SettingsList {
    const items: SettingItem[] = this.skills.map((skill) => {
      const hidden = this.isHidden(this.scope, skill.name);
      return {
        id: skill.name,
        label: displaySkillText(skill.name),
        currentValue: this.skillValue(skill.name, hidden),
        values: [this.skillValue(skill.name, false), this.skillValue(skill.name, true)],
      };
    });

    return new SettingsList(
      items,
      12,
      getSettingsListTheme(),
      (id, newValue) => this.updateSkillVisibility(id, newValue.includes("off")),
      () => this.close(),
      { enableSearch: true },
    );
  }

  private toggleSelectedSkill(): void {
    const skillName = this.selectedSkillName();
    if (!skillName) return;
    this.updateSkillVisibility(skillName, !this.isHidden(this.scope, skillName));
    this.tui.requestRender();
  }

  private updateSkillVisibility(skillName: string, hidden: boolean): void {
    this.setHidden(this.scope, skillName, hidden);
    this.settingsList.updateValue(skillName, this.skillValue(skillName, hidden));
    this.persistScope(this.scope);
  }

  private isHidden(scope: SkillfulScope, skillName: string): boolean {
    if (scope === "project" && !this.hiddenSkillsDefinedByScope.project) return this.hiddenByScope.global.has(skillName);
    return this.hiddenByScope[scope].has(skillName);
  }

  private setHidden(scope: SkillfulScope, skillName: string, hidden: boolean): void {
    const hiddenSkills = scope === "project" ? this.ensureFullProjectOverride().hiddenSkills : this.ensureWritableHiddenSkills(scope);
    if (hidden) hiddenSkills.add(skillName);
    else hiddenSkills.delete(skillName);
  }

  private ensureWritableHiddenSkills(scope: SkillfulScope): Set<string> {
    if (scope === "global") this.hiddenSkillsDefinedByScope.global = true;
    return this.hiddenByScope[scope];
  }

  private ensureFullProjectOverride(): { hiddenSkills: Set<string>; toggleSlots: Partial<Record<SkillToggleSlot, string>> } {
    if (!this.hiddenSkillsDefinedByScope.project) {
      this.hiddenByScope.project = new Set(this.hiddenByScope.global);
      this.hiddenSkillsDefinedByScope.project = true;
    }
    if (!this.toggleSlotsDefinedByScope.project) {
      this.toggleSlotsByScope.project = { ...this.toggleSlotsByScope.global };
      this.toggleSlotsDefinedByScope.project = true;
    }
    return { hiddenSkills: this.hiddenByScope.project, toggleSlots: this.toggleSlotsByScope.project };
  }

  private skillValue(skillName: string, hidden: boolean): string {
    const slot = SKILL_TOGGLE_SLOTS.find((candidate) => this.currentToggleSlots()[candidate] === skillName) ?? "";
    const status = (hidden ? "off" : "on").padEnd(3, " ");
    const statusText = this.isProjectOverride(skillName) ? this.theme.fg("accent", status) : status;
    return `${statusText}   ${slot}`;
  }

  private currentToggleSlots(): Partial<Record<SkillToggleSlot, string>> {
    if (this.scope === "project" && !this.toggleSlotsDefinedByScope.project) return this.toggleSlotsByScope.global;
    return this.toggleSlotsByScope[this.scope];
  }

  private ensureWritableToggleSlots(scope: SkillfulScope): Partial<Record<SkillToggleSlot, string>> {
    if (scope === "project") return this.ensureFullProjectOverride().toggleSlots;
    this.toggleSlotsDefinedByScope.global = true;
    return this.toggleSlotsByScope.global;
  }

  private isProjectOverride(skillName: string): boolean {
    if (this.scope !== "project") return false;
    return this.isHidden("project", skillName) !== this.isHidden("global", skillName);
  }

  private toggleSelectedSkillSlot(slot: SkillToggleSlot): void {
    const skillName = this.selectedSkillName();
    if (!skillName) return;

    const toggleSlots = this.ensureWritableToggleSlots(this.scope);
    const affected = new Set<string>([skillName]);
    const previousSkill = toggleSlots[slot];
    if (previousSkill) affected.add(previousSkill);

    if (previousSkill === skillName) {
      delete toggleSlots[slot];
    } else {
      for (const candidate of SKILL_TOGGLE_SLOTS) {
        if (toggleSlots[candidate] === skillName) delete toggleSlots[candidate];
      }
      toggleSlots[slot] = skillName;
    }

    for (const affectedSkill of affected) {
      this.settingsList.updateValue(affectedSkill, this.skillValue(affectedSkill, this.isHidden(this.scope, affectedSkill)));
    }
    this.persistToggleSlots(this.scope);
    this.tui.requestRender();
  }

  private selectedSkillName(): string | undefined {
    const list = this.settingsList as unknown as SettingsListSelectionView;
    if (list.submenuComponent) return undefined;
    const items = list.filteredItems ?? list.items ?? [];
    const selectedIndex = list.selectedIndex ?? 0;
    return items[selectedIndex]?.id;
  }

  private persistScope(scope: SkillfulScope): void {
    const hiddenSnapshot = normalizeSkillNames(this.hiddenByScope[scope]);
    this.saveQueue = this.saveQueue
      .catch(() => undefined)
      .then(async () => {
        if (scope === "project") await this.writeProjectOverrideOrInheritance();
        else await writeHiddenSkills(scope, this.cwd, hiddenSnapshot);
        if (this.mode === "tui") await refreshHiddenSkillCache(this.cwd, this.projectTrusted);
      })
      .catch((error) => {
        this.notify(`Failed to save ${scope} skill visibility: ${error instanceof Error ? error.message : String(error)}`, "error");
      });
  }

  private persistToggleSlots(scope: SkillfulScope): void {
    const snapshot = { ...this.toggleSlotsByScope[scope] };
    this.saveQueue = this.saveQueue
      .catch(() => undefined)
      .then(async () => {
        if (scope === "project") await this.writeProjectOverrideOrInheritance();
        else await writeToggleSlots(scope, this.cwd, snapshot);
      })
      .catch((error) => {
        this.notify(`Failed to save ${scope} skill toggles: ${error instanceof Error ? error.message : String(error)}`, "error");
      });
  }

  private close(): void {
    this.saveQueue = this.saveQueue
      .catch(() => undefined)
      .then(() => this.onToggleSlotsChanged())
      .catch((error) => {
        this.notify(`Failed to refresh session skill toggles: ${error instanceof Error ? error.message : String(error)}`, "error");
      })
      .finally(() => this.done());
  }

  private async writeProjectOverrideOrInheritance(): Promise<void> {
    if (this.projectMatchesGlobal()) {
      this.hiddenSkillsDefinedByScope.project = false;
      this.toggleSlotsDefinedByScope.project = false;
      await writeProjectSkillfulOverride(this.cwd, undefined, undefined, this.projectTrusted);
      return;
    }

    this.hiddenSkillsDefinedByScope.project = true;
    this.toggleSlotsDefinedByScope.project = true;
    await writeProjectSkillfulOverride(
      this.cwd,
      this.hiddenByScope.project,
      this.toggleSlotsByScope.project,
      this.projectTrusted,
    );
  }

  private projectMatchesGlobal(): boolean {
    return setsEqual(this.hiddenByScope.project, this.hiddenByScope.global) && toggleSlotsEqual(this.toggleSlotsByScope.project, this.toggleSlotsByScope.global);
  }
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

function toggleSlotsEqual(
  a: Partial<Record<SkillToggleSlot, string>>,
  b: Partial<Record<SkillToggleSlot, string>>,
): boolean {
  for (const slot of SKILL_TOGGLE_SLOTS) {
    if (a[slot] !== b[slot]) return false;
  }
  return true;
}
