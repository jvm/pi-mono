import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createExtensionRuntime, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";

const home = await mkdtemp(join(tmpdir(), "pi-skillful-toggles-test-"));
process.env.HOME = home;
// Resolve the default agent directory under the temporary HOME.
delete process.env.PI_CODING_AGENT_DIR;

const {
  default: sessionSkillToggles,
  refreshSessionSkillToggles,
} = await import("../.test-dist/src/extensions/session-skill-toggles.js");

const globalSettingsPath = join(home, ".pi", "agent", "settings.json");
const editorTheme = { borderColor: (text) => text, selectList: {} };
const theme = { fg: (_color, text) => text };
const keybindings = { matches: () => false };

function skillCommand(name, scope = "user") {
  const path = join(home, `${name}.md`);
  return {
    name: `skill:${name}`,
    description: `${name} description`,
    source: "skill",
    sourceInfo: { path, source: "auto", scope, origin: "top-level", baseDir: home },
  };
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

async function writeGlobal(skillful) {
  await writeJson(globalSettingsPath, { skillful });
}

function createEditor({ focusable = false, customHooks = false } = {}) {
  const delegated = [];
  const shortcutInputs = [];
  let text = "";
  const editor = {
    delegated,
    shortcutInputs,
    handleInput(data) {
      if (this.onExtensionShortcut?.(data)) {
        shortcutInputs.push(data);
        return;
      }
      delegated.push(data);
    },
    invalidate: () => undefined,
    getText: () => text,
    render(width) {
      return ["─".repeat(width), `${this.focused ? CURSOR_MARKER : ""}cursor`];
    },
    setText(value) {
      text = value;
    },
  };
  if (focusable) editor.focused = false;
  if (customHooks) editor.actionHandlers = new Map();
  return editor;
}

function createHarness({ commands = [], previousEditor } = {}) {
  const handlers = new Map();
  const notifications = [];
  const setEditorCalls = [];
  let shortcutRegistrations = 0;
  let currentFactory = previousEditor ? () => previousEditor : undefined;
  const tui = { renders: 0, requestRender() { this.renders++; } };
  const ui = {
    getEditorComponent: () => currentFactory,
    notify: (message, type) => notifications.push({ message, type }),
    setEditorComponent: (factory) => {
      currentFactory = factory;
      setEditorCalls.push(factory);
    },
    theme,
  };
  const pi = {
    getCommands: () => commands,
    on: (event, handler) => handlers.set(event, handler),
    registerShortcut: () => shortcutRegistrations++,
  };
  sessionSkillToggles(pi);

  return {
    handlers,
    notifications,
    pi,
    setEditorCalls,
    shortcutRegistrations: () => shortcutRegistrations,
    tui,
    ui,
    createInstalledEditor() {
      assert.ok(currentFactory, "expected installed editor factory");
      return currentFactory(tui, editorTheme, keybindings);
    },
  };
}

async function start(harness, cwd, projectTrusted) {
  const ctx = {
    cwd,
    isProjectTrusted: () => projectTrusted,
    mode: "tui",
    ui: harness.ui,
  };
  await harness.handlers.get("session_start")({ reason: "startup" }, ctx);
  return ctx;
}

async function shutdown(harness, ctx) {
  await harness.handlers.get("session_shutdown")({ reason: "quit" }, ctx);
}

test("empty settings register and reserve no shortcuts", async () => {
  const cwd = await mkdtemp(join(home, "empty-"));
  await writeGlobal({});
  const previousEditor = createEditor();
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor });
  const ctx = await start(harness, cwd, false);

  assert.equal(harness.shortcutRegistrations(), 0);
  assert.equal(harness.setEditorCalls.length, 0);

  await shutdown(harness, ctx);
});

test("only assigned modifier-slot keys are consumed and collisions receive non-matches", async () => {
  const cwd = await mkdtemp(join(home, "assigned-"));
  await writeGlobal({ toggleSlots: { 1: "one" }, toggleModifier: "alt" });
  const inner = createEditor({ customHooks: true });
  inner.onExtensionShortcut = (data) => data === "\x1b2";
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: inner });
  const ctx = await start(harness, cwd, false);
  const editor = harness.createInstalledEditor();

  editor.handleInput("\x1b2");
  editor.handleInput("\x1b[49;5u");
  editor.handleInput("\x1b1");
  const notificationCount = harness.notifications.length;
  editor.handleInput("\x1b[49;3:2u");
  editor.handleInput("\x1b[49;3:3u");

  assert.deepEqual(inner.shortcutInputs, ["\x1b2"]);
  assert.deepEqual(inner.delegated, ["\x1b[49;5u"]);
  assert.equal(harness.notifications.length, notificationCount);
  assert.match(harness.notifications.at(-1).message, /one inactive for this session/);

  await shutdown(harness, ctx);
});

test("modifier changes take effect without reserving old keys", async () => {
  const cwd = await mkdtemp(join(home, "modifier-"));
  await writeGlobal({ toggleSlots: { 1: "one" }, toggleModifier: "alt" });
  const inner = createEditor();
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: inner });
  const ctx = await start(harness, cwd, false);
  const editor = harness.createInstalledEditor();

  await writeGlobal({ toggleSlots: { 1: "one" }, toggleModifier: "ctrl" });
  await refreshSessionSkillToggles(harness.pi, cwd, false, harness.ui);
  editor.handleInput("\x1b1");
  editor.handleInput("\x1b[49;5u");

  assert.deepEqual(inner.delegated, ["\x1b1"]);
  assert.match(harness.notifications.at(-1).message, /one inactive for this session/);

  await shutdown(harness, ctx);
});

test("wrapper propagates focus and custom-editor hooks", async () => {
  const cwd = await mkdtemp(join(home, "focusable-"));
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const inner = createEditor({ focusable: true, customHooks: true });
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: inner });
  const ctx = await start(harness, cwd, false);
  const editor = harness.createInstalledEditor();

  editor.focused = true;
  assert.equal(inner.focused, true);
  assert.ok(editor.render(40).join("\n").includes(CURSOR_MARKER));

  const escape = () => undefined;
  const borderColor = (text) => `new:${text}`;
  inner.borderColor = (text) => `old:${text}`;
  editor.onEscape = escape;
  editor.actionHandlers.set("app.clear", escape);
  editor.borderColor = borderColor;
  assert.equal(inner.onEscape, escape);
  assert.equal(inner.actionHandlers.get("app.clear"), escape);
  assert.equal(inner.borderColor, borderColor);

  editor.focused = false;
  assert.equal(inner.focused, false);

  await shutdown(harness, ctx);
});

test("wrapper safely supports non-focusable editors", async () => {
  const cwd = await mkdtemp(join(home, "non-focusable-"));
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const inner = createEditor();
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: inner });
  const ctx = await start(harness, cwd, false);
  const editor = harness.createInstalledEditor();

  assert.doesNotThrow(() => {
    editor.focused = true;
  });
  assert.equal(editor.focused, true);
  assert.equal(Object.hasOwn(inner, "focused"), false);

  await shutdown(harness, ctx);
});

test("project toggle settings apply only when project is trusted", async () => {
  const cwd = await mkdtemp(join(home, "trust-"));
  await writeGlobal({ toggleSlots: { 1: "global-skill" }, toggleModifier: "ctrl" });
  await writeJson(join(cwd, ".pi", "settings.json"), {
    skillful: { toggleSlots: { 2: "project-skill" }, toggleModifier: "alt" },
  });
  const commands = [skillCommand("global-skill"), skillCommand("project-skill", "project")];

  const untrustedInner = createEditor();
  const untrusted = createHarness({ commands, previousEditor: untrustedInner });
  const untrustedCtx = await start(untrusted, cwd, false);
  const untrustedEditor = untrusted.createInstalledEditor();
  untrustedEditor.handleInput("\x1b[49;5u");
  untrustedEditor.handleInput("\x1b2");
  assert.match(untrusted.notifications.at(-1).message, /global-skill inactive/);
  assert.deepEqual(untrustedInner.delegated, ["\x1b2"]);
  await shutdown(untrusted, untrustedCtx);

  const trustedInner = createEditor();
  const trusted = createHarness({ commands, previousEditor: trustedInner });
  const trustedCtx = await start(trusted, cwd, true);
  const trustedEditor = trusted.createInstalledEditor();
  trustedEditor.handleInput("\x1b2");
  trustedEditor.handleInput("\x1b[49;5u");
  assert.match(trusted.notifications.at(-1).message, /project-skill inactive/);
  assert.deepEqual(trustedInner.delegated, ["\x1b[49;5u"]);
  await shutdown(trusted, trustedCtx);
});

test("prompt toggles change only owned structured visibility and never clear an earlier restriction", async () => {
  await writeGlobal({
    hiddenSkills: ["hidden", "bundled"],
    toggleSlots: { 1: "hidden", 2: "bundled", 3: "restricted" },
  });
  const commands = [skillCommand("hidden"), skillCommand("bundled"), skillCommand("restricted")];
  commands[1].sourceInfo.origin = "package";
  const harness = createHarness({ commands, previousEditor: createEditor() });
  const ctx = await start(harness, home, false);
  const skills = commands.map((command, index) => ({
    name: command.name.slice("skill:".length), sourceInfo: command.sourceInfo, disableModelInvocation: index === 2,
  }));
  const apply = () => {
    const event = { systemPromptOptions: { skills, forceSystemPrompt: "Explicit policy." } };
    assert.equal(harness.handlers.get("before_agent_start")(event), undefined);
    assert.equal(event.systemPromptOptions.forceSystemPrompt, "Explicit policy.");
    return event.systemPromptOptions.skills;
  };
  try {
    assert.deepEqual(apply().map(skill => skill.disableModelInvocation), [true, false, true]);
    const editor = harness.createInstalledEditor();
    editor.handleInput("\x1b1");
    const notifications = harness.notifications.length;
    editor.handleInput("\x1b2");
    assert.equal(harness.notifications.length, notifications, "bundled skills have no toggle slot");
    assert.deepEqual(apply().map(skill => skill.disableModelInvocation), [false, false, true]);
    assert.equal(skills[0].disableModelInvocation, false, "resource-loader skills remain unchanged");
  } finally {
    await shutdown(harness, ctx);
  }
});

test("a background runner sharing the module cannot reset the parent editor or prompt", async () => {
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const commands = [skillCommand("one")];
  const parent = createHarness({ commands, previousEditor: createEditor() });
  parent.ui.theme = { fg: (color, text) => `\x1b[${color === "accent" ? 32 : 31}m${text}\x1b[0m` };
  const ctx = await start(parent, home, false);
  const editor = parent.createInstalledEditor();
  const disabled = (harness) => {
    const skills = [{ name: "one", sourceInfo: commands[0].sourceInfo }];
    const event = { systemPromptOptions: { skills } };
    harness.handlers.get("before_agent_start")(event);
    return !!event.systemPromptOptions.skills[0].disableModelInvocation;
  };
  try {
    editor.handleInput("\x1b1");
    const child = createHarness({ commands });
    const childCtx = { ...ctx, mode: "print", ui: child.ui };
    await child.handlers.get("session_start")({ reason: "startup" }, childCtx);
    assert.equal(disabled(child), false);
    assert.equal(disabled(parent), true);
    assert.match(editor.render(80)[0], /\x1b\[31m1 one/);
    await shutdown(child, childCtx);
    assert.equal(disabled(parent), true);
    editor.handleInput("\x1b1");
    assert.match(editor.render(80)[0], /\x1b\[32m1 one/);
    assert.match(parent.notifications.at(-1).message, /one active for this session/);
    assert.equal(child.notifications.length, 0);
  } finally { await shutdown(parent, ctx); }
});

test("background cleanup does not consume toggles preserved across /new", async () => {
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const commands = [skillCommand("one")];
  const main = createHarness({ commands, previousEditor: createEditor() });
  const ctx = await start(main, home, false);
  main.createInstalledEditor().handleInput("\x1b1");
  await main.handlers.get("session_shutdown")({ reason: "new" }, ctx);
  const child = createHarness({ commands });
  const childCtx = { ...ctx, mode: "print", ui: child.ui };
  await child.handlers.get("session_start")({ reason: "startup" }, childCtx);
  await shutdown(child, childCtx);
  const next = createHarness({ commands, previousEditor: createEditor() });
  const nextCtx = { ...ctx, ui: next.ui };
  await next.handlers.get("session_start")({ reason: "new" }, nextCtx);
  try {
    next.createInstalledEditor().handleInput("\x1b1");
    assert.match(next.notifications.at(-1).message, /one active for this session/);
  } finally { await shutdown(next, nextCtx); }
});

test("the toggle border can redraw after its runner is invalidated", async () => {
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: createEditor() });
  harness.ui.theme = { fg: (_color, text) => `\x1b[32m${text}\x1b[0m` };
  const runner = new ExtensionRunner([], createExtensionRuntime(), home, {}, {});
  runner.setUIContext(harness.ui, "tui");
  await harness.handlers.get("session_start")({ reason: "startup" }, runner.createContext());
  const editor = harness.createInstalledEditor();
  const before = editor.render(80)[0];
  assert.match(before, /\x1b\[32m1 one/);
  runner.invalidate();
  assert.equal(editor.render(80)[0], before);
});

test("existing toggle border reads the current theme and fits tiny/wide resize widths", async () => {
  await writeGlobal({ toggleSlots: { 1: "界-🦊" } });
  const inner = createEditor({ focusable: true });
  const harness = createHarness({ commands: [skillCommand("界-🦊")], previousEditor: inner });
  let color = 31;
  Object.defineProperty(harness.ui, "theme", {
    get: () => ({ fg: (_token, text) => `\x1b[${color}m${text}\x1b[0m` }),
  });
  const ctx = await start(harness, home, false);
  const editor = harness.createInstalledEditor();
  try {
    const before = editor.render(80)[0];
    color = 32;
    editor.invalidate();
    assert.notEqual(editor.render(80)[0], before);
    for (const width of [0, 1, 2, 4, 12, 40, 120, 3]) {
      assert.ok(visibleWidth(editor.render(width)[0]) <= width);
    }
  } finally { await shutdown(harness, ctx); }
});

test("wrapper preserves indicator lines, paste, padding, invalidation and disposal", async () => {
  await writeGlobal({ toggleSlots: { 1: "one" } });
  const inner = createEditor({ focusable: true, customHooks: true });
  const calls = [];
  const frame = Object.freeze(["─".repeat(40), "⠋ working", "compacting", "retrying", CURSOR_MARKER]);
  inner.render = () => frame;
  for (const name of ["insertTextAtCursor", "setPaddingX", "invalidate", "dispose"]) {
    inner[name] = (...args) => calls.push([name, ...args]);
  }
  const harness = createHarness({ commands: [skillCommand("one")], previousEditor: inner });
  const ctx = await start(harness, home, false);
  const editor = harness.createInstalledEditor();
  try {
    for (let i = 0; i < 2; i++) {
      const lines = editor.render(40);
      assert.notEqual(lines[0], frame[0]);
      assert.deepEqual(lines.slice(1), frame.slice(1));
    }
    const paste = () => {};
    editor.onPasteImage = paste;
    assert.equal(inner.onPasteImage, paste);
    editor.handleInput("\x1b[200~界 pasted\x1b[201~");
    assert.equal(inner.delegated.at(-1), "\x1b[200~界 pasted\x1b[201~");
    editor.insertTextAtCursor("界");
    editor.setPaddingX(2);
    editor.invalidate();
    editor.dispose();
    assert.deepEqual(calls, [["insertTextAtCursor", "界"], ["setPaddingX", 2], ["invalidate"], ["dispose"]]);
  } finally { await shutdown(harness, ctx); }
});

test.after(async () => {
  await rm(home, { recursive: true, force: true });
});
