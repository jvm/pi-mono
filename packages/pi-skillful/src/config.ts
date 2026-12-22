import type { KeyId } from "@earendil-works/pi-tui";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export type SkillfulScope = "global" | "project";
export type SkillToggleSlot = "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
export const SUPPORTED_TOGGLE_MODIFIERS = [
  "alt",
  "ctrl",
  "ctrl+shift",
  "alt+shift",
  "ctrl+alt",
  "ctrl+alt+shift",
] as const;
export type SkillToggleModifier = (typeof SUPPORTED_TOGGLE_MODIFIERS)[number];

export interface SkillToggleConfig {
  toggleSlots: Partial<Record<SkillToggleSlot, string>>;
  toggleModifier: SkillToggleModifier;
}

export interface SkillfulSettings extends SkillToggleConfig {
  descriptionKey: KeyId;
  descriptionKeyDefined: boolean;
  hiddenSkills: string[];
  hiddenSkillsDefined: boolean;
  visibleSkills: string[];
  toggleSlotsDefined: boolean;
  toggleModifierDefined: boolean;
}

export interface EffectiveSkillfulSettings extends SkillfulSettings {
  hiddenSkillSet: Set<string>;
}

interface PiSettingsDocument {
  skillful?: Partial<SkillfulSettings>;
  [key: string]: unknown;
}

export const SKILLFUL_SETTINGS_KEY = "skillful";
export const SKILL_TOGGLE_SLOTS: SkillToggleSlot[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
export const DEFAULT_DESCRIPTION_KEY: KeyId = "space";
export const DEFAULT_TOGGLE_MODIFIER: SkillToggleModifier = "alt";

const SUPPORTED_TOGGLE_MODIFIERS_SET: ReadonlySet<string> = new Set(SUPPORTED_TOGGLE_MODIFIERS);

export function globalSettingsPath(): string {
  // Honor PI_CODING_AGENT_DIR and Pi's config directory name like Pi itself.
  return join(getAgentDir(), "settings.json");
}

export function projectSettingsPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, "settings.json");
}

export function settingsPath(scope: SkillfulScope, cwd: string): string {
  return scope === "global" ? globalSettingsPath() : projectSettingsPath(cwd);
}

export function normalizeSkillName(name: string): string {
  return name.trim().replace(/^skill:/, "");
}

export function normalizeSkillNames(names: Iterable<string>): string[] {
  return Array.from(
    new Set(
      Array.from(names)
        .map(normalizeSkillName)
        .filter((name) => name.length > 0)
        .sort(),
    ),
  );
}

export function normalizeToggleSlots(value: unknown): Partial<Record<SkillToggleSlot, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};

  const result: Partial<Record<SkillToggleSlot, string>> = {};
  const seenSkillNames = new Set<string>();
  const source = value as Record<string, unknown>;

  for (const slot of SKILL_TOGGLE_SLOTS) {
    const rawName = source[slot];
    if (typeof rawName !== "string") continue;

    const name = normalizeSkillName(rawName);
    if (!name || seenSkillNames.has(name)) continue;

    result[slot] = name;
    seenSkillNames.add(name);
  }

  return result;
}

const DESCRIPTION_KEY_MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
const DESCRIPTION_SPECIAL_KEYS = new Set(
  "escape esc enter return tab space backspace delete insert clear home end pageup pagedown up down left right".split(" "),
);
const DESCRIPTION_KEY_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789!@#$%^&*()-_=[]{}`~\\|;:'\",.<>/?";

export function normalizeDescriptionKey(value: unknown): KeyId {
  if (typeof value !== "string") return DEFAULT_DESCRIPTION_KEY;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return DEFAULT_DESCRIPTION_KEY;

  const parts = normalized.split("+");
  const base = parts.pop() || "";
  const validBase =
    (base.length === 1 && DESCRIPTION_KEY_CHARACTERS.includes(base)) ||
    DESCRIPTION_SPECIAL_KEYS.has(base) ||
    /^f(?:[1-9]|1[0-2])$/.test(base);
  const validModifiers =
    new Set(parts).size === parts.length && parts.every((part) => DESCRIPTION_KEY_MODIFIERS.has(part));
  return validBase && validModifiers ? (normalized as KeyId) : DEFAULT_DESCRIPTION_KEY;
}

export function normalizeToggleModifier(value: unknown): SkillToggleModifier {
  if (typeof value !== "string") return DEFAULT_TOGGLE_MODIFIER;
  const normalized = value.trim().toLowerCase();
  return SUPPORTED_TOGGLE_MODIFIERS_SET.has(normalized) ? (normalized as SkillToggleModifier) : DEFAULT_TOGGLE_MODIFIER;
}

async function readSettingsDocument(path: string): Promise<PiSettingsDocument> {
  try {
    const raw = await readFile(path, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as PiSettingsDocument) : {};
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

export async function readSkillfulSettings(path: string): Promise<SkillfulSettings> {
  const settings = await readSettingsDocument(path);
  return settingsFromRecord(settings[SKILLFUL_SETTINGS_KEY]);
}

export async function readScopedSkillfulSettings(
  cwd: string,
  projectTrusted: boolean,
): Promise<Record<SkillfulScope, SkillfulSettings>> {
  const [global, project] = await Promise.all([
    readSkillfulSettings(globalSettingsPath()),
    projectTrusted ? readSkillfulSettings(projectSettingsPath(cwd)) : Promise.resolve(settingsFromRecord(undefined)),
  ]);
  return { global, project };
}

export async function readEffectiveHiddenSkills(cwd: string, projectTrusted: boolean): Promise<Set<string>> {
  const scoped = await readScopedSkillfulSettings(cwd, projectTrusted);
  return effectiveHiddenSkillSet(scoped);
}

export async function readEffectiveSkillfulSettings(
  cwd: string,
  projectTrusted: boolean,
): Promise<EffectiveSkillfulSettings> {
  const scoped = await readScopedSkillfulSettings(cwd, projectTrusted);
  const hiddenSkills = normalizeSkillNames(effectiveHiddenSkillSet(scoped));
  const toggleSlots = scoped.project.toggleSlotsDefined ? scoped.project.toggleSlots : scoped.global.toggleSlots;
  const descriptionKey = scoped.project.descriptionKeyDefined ? scoped.project.descriptionKey : scoped.global.descriptionKey;
  return {
    descriptionKey,
    descriptionKeyDefined: scoped.global.descriptionKeyDefined || scoped.project.descriptionKeyDefined,
    hiddenSkills,
    hiddenSkillsDefined: scoped.global.hiddenSkillsDefined || scoped.project.hiddenSkillsDefined,
    visibleSkills: [],
    hiddenSkillSet: new Set(hiddenSkills),
    toggleSlots,
    toggleSlotsDefined: scoped.global.toggleSlotsDefined || scoped.project.toggleSlotsDefined,
    toggleModifier: scoped.project.toggleModifierDefined ? scoped.project.toggleModifier : scoped.global.toggleModifier,
    toggleModifierDefined: scoped.global.toggleModifierDefined || scoped.project.toggleModifierDefined,
  };
}

export async function writeHiddenSkills(
  scope: SkillfulScope,
  cwd: string,
  hiddenSkills: Iterable<string>,
  projectTrusted = false,
): Promise<SkillfulSettings> {
  return updateSkillfulSettings(scope, cwd, projectTrusted, (current) => {
    current.hiddenSkills = normalizeSkillNames(hiddenSkills);
  });
}

export async function writeSkillVisibility(
  scope: SkillfulScope,
  cwd: string,
  hiddenSkills: Iterable<string>,
  visibleSkills: Iterable<string> = [],
  projectTrusted = false,
): Promise<SkillfulSettings> {
  return updateSkillfulSettings(scope, cwd, projectTrusted, (current) => {
    const visible = normalizeSkillNames(visibleSkills);
    current.hiddenSkills = normalizeSkillNames(hiddenSkills);
    if (visible.length === 0) delete current.visibleSkills;
    else current.visibleSkills = visible;
  });
}

export async function writeToggleSlots(
  scope: SkillfulScope,
  cwd: string,
  toggleSlots: Partial<Record<SkillToggleSlot, string>>,
  projectTrusted = false,
): Promise<SkillfulSettings> {
  return updateSkillfulSettings(scope, cwd, projectTrusted, (current) => {
    current.toggleSlots = normalizeToggleSlots(toggleSlots);
  });
}

export async function writeProjectSkillfulOverride(
  cwd: string,
  hiddenSkills: Iterable<string> | undefined,
  toggleSlots: Partial<Record<SkillToggleSlot, string>> | undefined,
  projectTrusted: boolean,
): Promise<SkillfulSettings> {
  return updateSkillfulSettings("project", cwd, projectTrusted, (current) => {
    delete current.visibleSkills;
    if (hiddenSkills === undefined) delete current.hiddenSkills;
    else current.hiddenSkills = normalizeSkillNames(hiddenSkills);
    if (toggleSlots === undefined) delete current.toggleSlots;
    else current.toggleSlots = normalizeToggleSlots(toggleSlots);
  });
}

async function updateSkillfulSettings(
  scope: SkillfulScope,
  cwd: string,
  projectTrusted: boolean,
  updater: (current: Record<string, unknown>) => void,
): Promise<SkillfulSettings> {
  if (scope === "project" && !projectTrusted) {
    throw new Error("Project skillful settings require a trusted project.");
  }

  const path = settingsPath(scope, cwd);
  const document = await readSettingsDocument(path);

  const existingSkillful =
    document[SKILLFUL_SETTINGS_KEY] && typeof document[SKILLFUL_SETTINGS_KEY] === "object" && !Array.isArray(document[SKILLFUL_SETTINGS_KEY])
      ? (document[SKILLFUL_SETTINGS_KEY] as Record<string, unknown>)
      : {};
  const nextSkillful = { ...existingSkillful };
  updater(nextSkillful);

  if (Object.keys(nextSkillful).length === 0) delete document[SKILLFUL_SETTINGS_KEY];
  else document[SKILLFUL_SETTINGS_KEY] = nextSkillful as Partial<SkillfulSettings>;

  const result = settingsFromRecord(nextSkillful);

  if (scope === "project" && Object.keys(document).length === 0) {
    await unlinkIfExists(path);
    return result;
  }

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(document, null, 2)}\n`, "utf-8");
  return result;
}

export async function updateHiddenSkills(
  scope: SkillfulScope,
  cwd: string,
  updater: (current: string[]) => string[],
  projectTrusted = false,
): Promise<SkillfulSettings> {
  if (scope === "project" && !projectTrusted) {
    throw new Error("Project skillful settings require a trusted project.");
  }

  const path = settingsPath(scope, cwd);
  const current = await readSkillfulSettings(path);
  return writeHiddenSkills(scope, cwd, updater(current.hiddenSkills), projectTrusted);
}

function settingsFromRecord(value: unknown): SkillfulSettings {
  const skillful = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

  return {
    descriptionKey: normalizeDescriptionKey(skillful.descriptionKey),
    descriptionKeyDefined: Object.hasOwn(skillful, "descriptionKey"),
    hiddenSkills: normalizeSkillNames(stringArray(skillful.hiddenSkills)),
    hiddenSkillsDefined: Object.hasOwn(skillful, "hiddenSkills"),
    visibleSkills: normalizeSkillNames(stringArray(skillful.visibleSkills)),
    toggleSlots: normalizeToggleSlots(skillful.toggleSlots),
    toggleSlotsDefined: Object.hasOwn(skillful, "toggleSlots"),
    toggleModifier: normalizeToggleModifier(skillful.toggleModifier),
    toggleModifierDefined: Object.hasOwn(skillful, "toggleModifier"),
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function effectiveHiddenSkillSet(scoped: Record<SkillfulScope, SkillfulSettings>): Set<string> {
  return new Set(scoped.project.hiddenSkillsDefined ? scoped.project.hiddenSkills : scoped.global.hiddenSkills);
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}
