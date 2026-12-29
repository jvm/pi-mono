import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import test from "node:test";
import {
  createExtensionRuntime, ExtensionRunner, formatSkillsForPrompt, initTheme, InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { Container, getKeybindings, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";

const home = await mkdtemp(join(tmpdir(), "pi-skillful-visibility-test-"));
process.env.HOME = home;
process.env.PI_TELEMETRY = "0";
// Resolve the default agent directory under the temporary HOME.
delete process.env.PI_CODING_AGENT_DIR;
initTheme("dark");

const {
  default: skillVisibility,
  installStartupSkillListPatch,
} = await import("../.test-dist/src/extensions/skill-visibility.js");

const globalSettingsPath = join(home, ".pi", "agent", "settings.json");
const identityTheme = {
  bg: (_color, text) => text,
  bold: (text) => text,
  fg: (_color, text) => text,
};
const defaultKeybindings = {
  matches: (data, binding) =>
    binding === "tui.select.confirm" ? data === "\r" : binding === "tui.select.cancel" && ["\x03", "\x1b"].includes(data),
  getKeys: (binding) => (binding === "tui.select.confirm" ? ["enter"] : ["escape", "ctrl+c"]),
};

function skill(name, scope = "user") {
  const path = join(home, `${name}.md`);
  return {
    name,
    description: `${name} description`,
    filePath: path,
    baseDir: home,
    sourceInfo: { path, source: "auto", scope, origin: "top-level", baseDir: home },
  };
}

function commandForSkill(value) {
  return {
    name: `skill:${value.name}`,
    description: value.description,
    source: "skill",
    sourceInfo: value.sourceInfo,
  };
}

function registerVisibility(commands = []) {
  const handlers = new Map();
  const registeredCommands = new Map();
  const pi = {
    getCommands: () => commands,
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, options) => registeredCommands.set(name, options),
  };
  skillVisibility(pi);
  return { handlers, registeredCommands };
}

async function writeSettings(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

test("session start preserves configured global hidden skills", async () => {
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["user-skill"] } });
  const { handlers } = registerVisibility();

  await handlers.get("session_start")(
    { reason: "startup" },
    { cwd: home, isProjectTrusted: () => false, ui: { theme: identityTheme } },
  );

  const settings = JSON.parse(await readFile(globalSettingsPath, "utf-8"));
  assert.deepEqual(settings.skillful.hiddenSkills, ["user-skill"]);
});

for (const mode of ["tui", "print"]) {
  test(`untrusted project visibility settings are ignored in ${mode} mode`, async () => {
    const cwd = await mkdtemp(join(home, `${mode}-untrusted-`));
    const globalSkill = skill(`global-${mode}`);
    const projectSkill = skill(`project-${mode}`, "project");
    const skills = [globalSkill, projectSkill];
    await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: [globalSkill.name] } });
    await writeSettings(join(cwd, ".pi", "settings.json"), {
      skillful: { hiddenSkills: [projectSkill.name] },
    });
    const { handlers } = registerVisibility(skills.map(commandForSkill));
    const ctx = {
      cwd,
      hasUI: mode === "tui",
      isProjectTrusted: () => false,
      mode,
      ui: { theme: identityTheme },
    };

    await handlers.get("session_start")({ reason: "startup" }, ctx);
    const event = { systemPrompt: "Unrelated prompt text", systemPromptOptions: { skills } };
    assert.equal(await handlers.get("before_agent_start")(event, ctx), undefined);
    const prompt = formatSkillsForPrompt(event.systemPromptOptions.skills);
    assert.ok(prompt.includes(`<name>${projectSkill.name}</name>`));
    assert.ok(!prompt.includes(`<name>${globalSkill.name}</name>`));
    assert.equal(event.systemPrompt, "Unrelated prompt text");
    assert.equal(skills[0].disableModelInvocation, undefined);
  });
}

test("trusted project visibility settings override global settings", async () => {
  const cwd = await mkdtemp(join(home, "trusted-"));
  const globalSkill = skill("global-trusted");
  const projectSkill = skill("project-trusted", "project");
  const skills = [globalSkill, projectSkill];
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: [globalSkill.name] } });
  await writeSettings(join(cwd, ".pi", "settings.json"), {
    skillful: { hiddenSkills: [projectSkill.name] },
  });
  const { handlers } = registerVisibility(skills.map(commandForSkill));
  const ctx = { cwd, isProjectTrusted: () => true, ui: { theme: identityTheme } };

  await handlers.get("session_start")({ reason: "startup" }, ctx);
  const event = { systemPromptOptions: { skills } };
  assert.equal(await handlers.get("before_agent_start")(event, ctx), undefined);
  const prompt = formatSkillsForPrompt(event.systemPromptOptions.skills);
  assert.ok(prompt.includes(`<name>${globalSkill.name}</name>`));
  assert.ok(!prompt.includes(`<name>${projectSkill.name}</name>`));
});

test("visibility preserves package skills, earlier restrictions, and explicit prompt overrides", async () => {
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["hidden", "bundled"] } });
  const hidden = skill("hidden");
  const bundled = { ...skill("bundled"), sourceInfo: { ...skill("bundled").sourceInfo, origin: "package" } };
  const restricted = { ...skill("restricted"), disableModelInvocation: true };
  const { handlers } = registerVisibility();
  const event = {
    systemPrompt: "Explicit policy.",
    systemPromptOptions: {
      skills: [hidden, bundled, restricted], forceSystemPrompt: "Explicit policy.",
      sections: { unrelated: "Leave this alone." },
    },
  };
  assert.equal(await handlers.get("before_agent_start")(event, { cwd: home, isProjectTrusted: () => false }), undefined);
  assert.equal(event.systemPromptOptions.skills[0].disableModelInvocation, true);
  assert.equal(event.systemPromptOptions.skills[1], bundled);
  assert.equal(event.systemPromptOptions.skills[2], restricted);
  assert.equal(hidden.disableModelInvocation, undefined);
  assert.equal(event.systemPromptOptions.forceSystemPrompt, "Explicit policy.");
  assert.deepEqual(event.systemPromptOptions.sections, { unrelated: "Leave this alone." });
});

for (const mode of ["tui", "rpc"]) {
  test(`untrusted projects expose only global settings in the menu in ${mode} mode`, async () => {
    const cwd = await mkdtemp(join(home, `menu-untrusted-${mode}-`));
    const loadedSkill = skill(`menu-skill-${mode}`);
    loadedSkill.description = "demo\u001b[31m\u202etext";
    const projectPath = join(cwd, ".pi", "settings.json");
    const projectSettings = { skillful: { hiddenSkills: [loadedSkill.name] } };
    await writeSettings(globalSettingsPath, { skillful: {} });
    await writeSettings(projectPath, projectSettings);
    const { registeredCommands } = registerVisibility([commandForSkill(loadedSkill)]);
    let menu;
    const tui = { requestRender: () => undefined };
    const ctx = {
      cwd,
      hasUI: true,
      isProjectTrusted: () => false,
      mode,
      ui: {
        custom: async (factory) => {
          menu = factory(tui, identityTheme, defaultKeybindings, () => undefined);
          return true;
        },
        notify: () => undefined,
      },
    };

    await registeredCommands.get("skillful").handler("", ctx);
    assert.ok(menu.render(120).join("\n").includes("Global"));
    assert.doesNotMatch(menu.render(120).join("\n"), /\u001b\[31m|\u202e/);
    menu.handleInput(" ");
    const detail = menu.render(120).join("\n");
    assert.match(detail, /demo.*text/);
    assert.doesNotMatch(detail, /\u001b\[31m|\u202e/);
    menu.handleInput(" ");
    assert.match(menu.render(120).join("\n"), /Enter on\/off .* Space details .* Esc\/Ctrl\+C close/);
    assert.ok(menu.render(120).join("\n").includes("[Global]"));
    assert.ok(!menu.render(120).join("\n").includes("Project"));

    menu.handleInput("\t");
    assert.ok(!menu.render(120).join("\n").includes("Project"));
    assert.deepEqual(JSON.parse(await readFile(projectPath, "utf-8")), projectSettings);
  });
}

test("closing the RPC menu saves slots without installing a terminal editor", { timeout: 5000 }, async () => {
  const loaded = skill("rpc-slot");
  await writeSettings(globalSettingsPath, { skillful: {} });
  const { registeredCommands } = registerVisibility([commandForSkill(loaded)]);
  const notices = [];
  await registeredCommands.get("skillful").handler("", {
    cwd: home, hasUI: true, mode: "rpc", isProjectTrusted: () => false,
    ui: {
      notify: (message) => notices.push(message),
      custom: (factory) => new Promise((resolve) => {
        const menu = factory({ requestRender() {} }, identityTheme, getKeybindings(), resolve);
        menu.handleInput("1");
        menu.handleInput("\x1b");
      }),
    },
  });
  assert.deepEqual(notices, []);
  assert.equal(JSON.parse(await readFile(globalSettingsPath, "utf8")).skillful.toggleSlots[1], loaded.name);
});

test("RPC clients without custom component support receive a warning", async () => {
  const loadedSkill = skill("unsupported-rpc-menu");
  const { registeredCommands } = registerVisibility([commandForSkill(loadedSkill)]);
  const notifications = [];
  const ctx = {
    cwd: home,
    hasUI: true,
    isProjectTrusted: () => false,
    mode: "rpc",
    ui: {
      custom: async () => undefined,
      notify: (message, type) => notifications.push({ message, type }),
    },
  };

  await registeredCommands.get("skillful").handler("", ctx);

  assert.deepEqual(notifications, [{ message: "/skillful requires custom UI support", type: "warning" }]);
});

test("plain-text RPC menus mark the active project and global scopes without ANSI", async () => {
  const cwd = await mkdtemp(join(home, "menu-scopes-"));
  const { registeredCommands } = registerVisibility([commandForSkill(skill("menu-scopes-skill"))]);
  let menu;
  const tui = { requestRender: () => undefined };
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    mode: "rpc",
    ui: {
      custom: async (factory) => {
        menu = factory(tui, identityTheme, defaultKeybindings, () => undefined);
        return true;
      },
      notify: () => undefined,
    },
  };

  await registeredCommands.get("skillful").handler("", ctx);
  assert.ok(menu.render(120).join("\n").includes("[Project]"));
  assert.ok(!menu.render(120).join("\n").includes("[Global]"));

  menu.handleInput("\t");
  assert.ok(menu.render(120).join("\n").includes("[Global]"));
  assert.ok(!menu.render(120).join("\n").includes("[Project]"));
});

test("legacy control aliases do not advertise conflicting description keys", async () => {
  const cwd = await mkdtemp(join(home, "menu-key-conflict-"));
  await writeSettings(globalSettingsPath, { skillful: { descriptionKey: "ctrl+i" } });
  const { registeredCommands } = registerVisibility([commandForSkill(skill("key-conflict"))]);
  let menu;
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => false,
    mode: "tui",
    ui: {
      custom: async (factory) => {
        menu = factory({ requestRender: () => undefined }, identityTheme, getKeybindings(), () => undefined);
        return true;
      },
      notify: () => undefined,
    },
  };

  await registeredCommands.get("skillful").handler("", ctx);
  assert.doesNotMatch(menu.render(180).join("\n"), /Ctrl\+I details/);
  menu.handleInput("\t");
  assert.match(menu.render(180).join("\n"), /Type to search/);

  await writeSettings(globalSettingsPath, { skillful: { descriptionKey: "backspace" } });
  await registeredCommands.get("skillful").handler("", ctx);
  menu.handleInput("z");
  assert.match(menu.render(180).join("\n"), /No matching settings/);
  menu.handleInput("\x7f");
  assert.match(menu.render(180).join("\n"), /key-conflict/);
  assert.doesNotMatch(menu.render(180).join("\n"), /Backspace details/);
});

test("skill descriptions keep the menu height stable", async () => {
  const cwd = await mkdtemp(join(home, "menu-description-height-"));
  await writeSettings(globalSettingsPath, { skillful: { descriptionKey: "ctrl+o" } });
  await writeSettings(join(cwd, ".pi", "settings.json"), { skillful: { descriptionKey: "space" } });
  const shortSkill = skill("a-short-description");
  const longSkill = skill("b-long-description");
  shortSkill.description = "Short description.";
  longSkill.description = `${"Long description text ".repeat(40)}FULL DESCRIPTION END`;
  const { registeredCommands } = registerVisibility([shortSkill, longSkill].map(commandForSkill));
  let menu;
  const tui = { terminal: { rows: 10 }, requestRender: () => undefined };
  const detailBindings = {
    "tui.select.confirm": "\r",
    "tui.select.cancel": "q",
    "tui.select.up": "k",
    "tui.select.down": "j",
    "tui.select.pageUp": "p",
    "tui.select.pageDown": "n",
  };
  const detailKeybindings = {
    matches: (data, binding) => detailBindings[binding] === data,
    getKeys: (binding) => {
      const key = detailBindings[binding];
      return key ? [key === "\r" ? "enter" : key === " " ? "space" : key] : [];
    },
  };
  const ctx = {
    cwd,
    hasUI: true,
    isProjectTrusted: () => true,
    mode: "tui",
    ui: {
      custom: async (factory) => {
        menu = factory(tui, identityTheme, detailKeybindings, () => undefined);
        return true;
      },
      notify: () => undefined,
    },
  };

  await registeredCommands.get("skillful").handler("", ctx);
  assert.match(menu.render(180).join("\n"), /Space details/);
  menu.handleInput("\t");
  assert.match(menu.render(180).join("\n"), /Ctrl\+O details/);
  menu.handleInput("\x0f");
  assert.match(menu.render(40)[1], /a-short-description/);
  menu.handleInput("\x0f");
  menu.handleInput("\t");
  assert.match(menu.render(180).join("\n"), /Space details/);
  const shortRender = menu.render(40);
  menu.handleInput("\x1b[B");
  const longRender = menu.render(40);

  assert.match(shortRender.join("\n"), /Short description/);
  assert.match(longRender.join("\n"), /Long description text/);
  assert.equal(longRender.length, shortRender.length);
  assert.doesNotMatch(longRender.join("\n"), /FULL DESCRIPTION END|Enter\/Space to change/);
  assert.match(menu.render(180).join("\n"), /Type to search .* Enter on\/off .* Space details .* Q close/);

  menu.handleInput("b");
  detailBindings["tui.select.confirm"] = " ";
  const conflictHelp = menu.render(180).join("\n");
  assert.match(conflictHelp, /Space on\/off .* Q close/);
  assert.doesNotMatch(conflictHelp, /details/);
  menu.handleInput(" ");
  const filteredRender = menu.render(40);
  assert.match(filteredRender.join("\n"), /b-long-description.*off/);
  detailBindings["tui.select.confirm"] = "\r";
  assert.match(menu.render(180).join("\n"), /Enter on\/off .* Space details/);

  menu.handleInput(" ");
  const detailRender = menu.render(40);
  assert.equal(detailRender.length, tui.terminal.rows - 2);
  assert.match(detailRender[1], /b-long-description/);
  assert.doesNotMatch(detailRender.join("\n"), /FULL\s+DESCRIPTION END/);
  assert.match(menu.render(180).join("\n"), /Space\/Q back · Enter on\/off · K\/J scroll/);

  menu.handleInput("\r");
  assert.match(menu.render(40)[1], /b-long-description/);
  menu.handleInput(" ");
  const returnedRender = menu.render(40);
  assert.match(returnedRender.join("\n"), /b-long-description.*on/);
  assert.equal(returnedRender.length, filteredRender.length);

  menu.handleInput(" ");
  for (let page = 0; page < 20; page += 1) menu.handleInput("n");
  assert.match(menu.render(40).join("\n"), /FULL\s+DESCRIPTION END/);
  menu.handleInput("q");
  assert.equal(menu.render(40).length, returnedRender.length);
});

test("startup patch retains support for the legacy resource component", async () => {
  const cwd = await mkdtemp(join(home, "startup-colors-"));
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["hidden"] } });

  const { handlers } = registerVisibility();
  const theme = {
    fg: (color, text) => `<${color}>${text}</${color}>`,
  };
  await handlers.get("session_start")(
    { reason: "startup" },
    { cwd, mode: "tui", isProjectTrusted: () => false, ui: { theme } },
  );

  const prototype = {
    [Symbol.for("pi-skillful.startupPatchV3")]: true,
    showLoadedResources() {
      const { skills } = this.session.resourceLoader.getSkills();
      const names = skills.map(({ name }) => name).sort().join(", ");
      this.loadedResourcesContainer.children.push({
        getCollapsedText: () => `[Skills]\n  ${names}`,
        setText(text) {
          this.text = text;
        },
      });
    },
  };
  installStartupSkillListPatch(prototype);

  const instance = Object.assign(Object.create(prototype), {
    loadedResourcesContainer: { children: [] },
    session: {
      resourceLoader: {
        getSkills: () => ({ skills: [skill("visible"), skill("hidden")], diagnostics: [] }),
      },
    },
    sessionManager: { getCwd: () => cwd },
  });
  instance.showLoadedResources();

  const rendered = instance.loadedResourcesContainer.children[0];
  assert.equal(
    rendered.text,
    "<mdHeading>[Skills]</mdHeading>\n  <error>hidden</error>, <dim>visible</dim>",
  );
  assert.equal(rendered.getCollapsedText(), rendered.text);
});

function startupRenderer(cwd) {
  const skills = [skill("visible"), skill("hidden")];
  const getSkills = () => ({ skills, diagnostics: [] });
  let expanded = false;
  const instance = {
    loadedResourcesContainer: new Container(),
    sessionManager: { getCwd: () => cwd },
    session: {
      promptTemplates: [],
      resourceLoader: {
        getSkills,
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getExtensions: () => ({ extensions: [], errors: [], warnings: [] }),
        getSystemPromptSource: () => undefined,
        getAppendSystemPromptSources: () => [],
        getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md") }] }),
      },
      extensionRunner: {
        getCommandDiagnostics: () => [],
        getShortcutDiagnostics: () => [],
      },
    },
    getStartupExpansionState: () => expanded,
    shouldShowStartupDetails: () => false,
    buildScopeGroups: () => [],
    formatScopeGroups: () => "  native expanded skill paths",
    formatDisplayPath: (path) => path,
    formatContextPath: () => "AGENTS.md",
    getBuiltInCommandConflictDiagnostics: () => [],
  };
  const showResources = () => {
    // Exercise the installed Pi renderer and the extension's factory wiring,
    // not a mock of the private component contract.
    InteractiveMode.prototype.showLoadedResources.call(instance, { force: true });
    assert.equal(instance.session.resourceLoader.getSkills, getSkills);
  };
  const render = () => instance.loadedResourcesContainer.render(200).join("\n");
  const skillsSection = () => instance.loadedResourcesContainer.children.find(
    (child) => stripVTControlCharacters(child.render(200).join("\n")).includes("[Skills]"),
  );
  return { instance, showResources, render, skillsSection, setExpanded: (value) => { expanded = value; } };
}

test("startup redraw survives disposed background runners and TUI replacement", async () => {
  const { default: skillful } = await import("../.test-dist/extensions/index.js");
  const cwd = await mkdtemp(join(home, "startup-disposal-"));
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["hidden"] } });
  const { instance, showResources, render } = startupRenderer(cwd);
  const start = async (mode, theme, reason = "startup") => {
    const handlers = new Map();
    skillful({
      on(name, handler) {
        if (!handlers.has(name)) handlers.set(name, []);
        handlers.get(name).push(handler);
      },
      getCommands: () => [],
      registerCommand() {},
    });
    const runner = new ExtensionRunner([{ handlers }], createExtensionRuntime(), cwd, instance.sessionManager, {});
    runner.setUIContext({ theme, notify() {} }, mode);
    const errors = [];
    runner.onError((error) => errors.push(error));
    await runner.emit({ type: "session_start", reason });
    assert.deepEqual(errors, []);
    return runner;
  };
  const { theme } = await import(new URL("./modes/interactive/theme/theme.js",
    import.meta.resolve("@earendil-works/pi-coding-agent")));
  initTheme("dark", false);
  const main = await start("tui", theme);
  showResources();
  const redraw = () => {
    instance.loadedResourcesContainer.invalidate();
    const text = render();
    assert.ok(text.includes(theme.fg("error", "hidden")));
    assert.ok(text.includes(theme.fg("dim", "visible")));
  };
  redraw();
  // A background session can read different settings in the same directory.
  // Its prompt must use those settings without recoloring the existing TUI.
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["visible"] } });
  for (const mode of ["print", "rpc", "json"]) {
    const child = await start(mode, identityTheme);
    const { systemPromptOptions } = await child.emitBeforeAgentStart({ prompt: "test" }, {
      skills: [skill("visible"), skill("hidden")],
    });
    assert.equal(systemPromptOptions.skills[0].disableModelInvocation, true);
    assert.equal(systemPromptOptions.skills[1].disableModelInvocation, undefined);
    child.invalidate();
    redraw();
  }
  initTheme("light", false);
  redraw();
  main.invalidate();
  redraw();
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["hidden"] } });
  const replacement = await start("tui", theme, "reload");
  showResources();
  redraw();
  replacement.invalidate();
});

test("real Pi startup renderer preserves colors through themes, expansion, and reload", async () => {
  const cwd = await mkdtemp(join(home, "real-startup-"));
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["hidden"] } });
  let { handlers } = registerVisibility();
  let palette = "first";
  let actualTheme;
  const ctx = {
    cwd,
    mode: "tui",
    isProjectTrusted: () => false,
    ui: {
      get theme() {
        if (actualTheme) return actualTheme;
        const name = palette;
        return { fg: (color, text) => `<${name}:${color}>${text}</${name}:${color}>` };
      },
    },
  };
  await handlers.get("session_start")({ reason: "startup" }, ctx);
  const { instance, showResources, render, skillsSection, setExpanded } = startupRenderer(cwd);

  showResources();
  assert.ok(render().includes("<first:error>hidden</first:error>"));
  assert.ok(render().includes("<first:dim>visible</first:dim>"));
  assert.ok(stripVTControlCharacters(render()).includes("[Context]"));
  assert.ok(stripVTControlCharacters(render()).includes("AGENTS.md"));

  palette = "second";
  instance.loadedResourcesContainer.invalidate();
  assert.ok(render().includes("<second:error>hidden</second:error>"));
  assert.ok(!render().includes("<first:"));
  for (const line of instance.loadedResourcesContainer.render(40)) {
    assert.ok(visibleWidth(line) <= 40);
  }

  skillsSection().setExpanded(true);
  assert.ok(render().includes("native expanded skill paths"));
  assert.ok(!render().includes("<second:error>"));
  skillsSection().setExpanded(false);
  assert.ok(render().includes("<second:error>hidden</second:error>"));

  // A reload clears and rebuilds the populated container. It must not stack
  // prototype wrappers or skip replacement children based on the old length.
  const patched = InteractiveMode.prototype.showLoadedResources;
  ({ handlers } = registerVisibility());
  assert.equal(InteractiveMode.prototype.showLoadedResources, patched);
  await writeSettings(globalSettingsPath, { skillful: { hiddenSkills: ["visible"] } });
  await handlers.get("session_start")({ reason: "reload" }, ctx);
  showResources();
  assert.ok(render().includes("<second:error>visible</second:error>"));
  assert.ok(render().includes("<second:dim>hidden</second:dim>"));

  setExpanded(true);
  showResources();
  assert.ok(render().includes("native expanded skill paths"));
  assert.ok(!render().includes("<second:error>"));
  skillsSection().setExpanded(false);
  assert.ok(render().includes("<second:error>visible</second:error>"));

  // Test-only private theme binding: production reads ctx.ui.theme.
  const themeModule = await import(new URL("./modes/interactive/theme/theme.js",
    import.meta.resolve("@earendil-works/pi-coding-agent")));
  for (const Engine of [TuiMainScreen, TuiAltScreen]) {
    const terminal = {
      columns: 80, rows: 30, kittyProtocolActive: false, output: "",
      start(_input, resize) { this.resize = resize; }, stop() {}, async drainInput() {},
      write(text) { this.output += text; }, moveBy() {}, hideCursor() {}, showCursor() {},
      clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {},
      setProgress() {}, setProgramStatus() {},
    };
    const tui = new Engine(terminal);
    tui.addChild(instance.loadedResourcesContainer);
    tui.start();
    try {
      for (const name of ["dark", "light", "system"]) {
        initTheme(name, false);
        actualTheme = themeModule.theme;
        for (let reload = 0; reload < 2; reload++) {
          ({ handlers } = registerVisibility());
          await handlers.get("session_start")({ reason: "reload" }, ctx);
          setExpanded(false);
          showResources();
          for (const width of [24, 80, 120, 40]) {
            terminal.columns = width;
            terminal.resize();
            tui.invalidate();
            for (const line of instance.loadedResourcesContainer.render(width)) {
              assert.ok(visibleWidth(line) <= width);
            }
            tui.renderNow();
          }
          const text = render();
          assert.equal((stripVTControlCharacters(text).match(/\[Skills\]/g) ?? []).length, 1);
          assert.ok(text.includes(actualTheme.fg("error", "visible")));
          skillsSection().setExpanded(true);
          assert.ok(render().includes("native expanded skill paths"));
          skillsSection().setExpanded(false);
        }
      }
      assert.ok(terminal.output.length > 0);
    } finally { tui.stop(); }
  }
  InteractiveMode.prototype.showLoadedResources.call(instance, { force: false });
  assert.equal(instance.loadedResourcesContainer.children.length, 0);
});

test.after(async () => {
  await rm(home, { recursive: true, force: true });
});
