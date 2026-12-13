import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { initTheme, InteractiveMode } from "@earendil-works/pi-coding-agent";
import { theme } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { COMMAND, SECOND_COMMAND, deferred, fixture, hookResponse, onBash, textOf } from "./session-fixture.mjs";
import piProcesses from "../../pi-processes/extensions/index.ts";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { Container, getKeybindings, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";

const SPACED_COMMAND = "printf 'a  b'"; // Moshi would collapse the quoted spaces.

/** Isolate private Pi TUI calls here; production DCG uses only public APIs. */
function selectorHarness(t, Engine = TuiMainScreen) {
  initTheme("dark", false);
  const selectors = [];
  const arrivals = [];
  const terminal = {
    columns: 76, rows: 18, kittyProtocolActive: false, output: "",
    start(input) { this.input = input; }, stop() {}, async drainInput() {},
    write(text) { this.output += text; }, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {},
  };
  const tui = new Engine(terminal);
  const owner = Object.assign(Object.create(InteractiveMode.prototype), {
    editor: { getText: () => "", render: () => [], invalidate() {} },
    extensionDialogs: [], editorContainer: new Container(), extensionOverlays: new Map(),
    nextBlockingOverlayId: 0, keybindings: getKeybindings(),
    programStatus: { setBlocked() {} }, ui: tui,
  });
  tui.addChild(owner.editorContainer);
  owner.showTopExtensionDialog();
  const setFocus = tui.setFocus.bind(tui);
  tui.setFocus = component => {
    setFocus(component);
    if (!component || component === owner.editor || selectors.includes(component)) return;
    selectors.push(component);
    arrivals[selectors.length - 1]?.resolve(component);
  };
  tui.start();
  t.after(() => tui.stop());
  return {
    owner, selectors, terminal, tui,
    visible: () => tui.getFocusedComponent() === owner.editor ? undefined : tui.getFocusedComponent(),
    confirm: (title, message, options) => owner.showExtensionConfirm(title, message, options),
    uiContext: { theme, custom: owner.showExtensionCustom.bind(owner) },
    opened(index) {
      if (selectors[index]) return Promise.resolve(selectors[index]);
      arrivals[index] ??= deferred();
      return arrivals[index].promise;
    },
  };
}

test("R denies and sends guidance in the blocked result, without a new turn", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, {
    mode: "on", uiMode: "tui", decision: "ask",
    uiContext: { ...ui.uiContext, input: async () => "Show a preview instead." },
  });
  const pending = h.run("bash", { command: SPACED_COMMAND });
  const panel = await ui.opened(0);
  assert.match(stripVTControlCharacters(panel.render(56).join("\n")), /R redirect/);
  ui.terminal.input("r");
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(textOf(result), /User denied.*Do not retry/);
  assert.match(textOf(result), /User redirect: Show a preview instead\./);
  assert.equal(h.session.messages.filter(m => m.role === "user").length, 1);
  assert.equal(h.executed.length, 0);
});

for (const [action, key, save] of [["once", "o", "g"], ["policy", "p", "s"]]) {
  test(`/dcg blocked: ${action} needs a separate last-page key and never runs the command`, { timeout: 5000 }, async t => {
    const ui = selectorHarness(t);
    Object.assign(ui.terminal, { columns: 36, rows: 8 });
    const applied = [];
    const prepared = [];
    const h = await fixture(t, {
      mode: "on", uiMode: "tui", uiContext: ui.uiContext,
      process: () => hookResponse("deny", {
        ruleId: "example:test", allowOnceCode: "123456", allowOnceFullHash: "a".repeat(64),
        remediation: { safeAlternative: "Use preview." },
      }),
      recovery: { async prepare(kind, block) {
        prepared.push([kind, block.command]);
        return { notice: "Scope\n".repeat(7) + "Review to the end.", apply: () => applied.push(kind) };
      } },
    });
    const result = await h.direct();
    assert.match(textOf(result), /Safer alternative: Use preview/);
    assert.equal(ui.selectors.length, 0);
    assert.equal(h.confirmations.length, 0);
    const pending = h.session.prompt("/dcg blocked");
    const panel = await ui.opened(0);
    const view = panel => {
      const rows = panel.render(36);
      assert.ok(rows.length <= 8 && rows.every(line => visibleWidth(line) <= 36));
      return stripVTControlCharacters(rows.join("\n"));
    };
    const first = view(panel);
    assert.match(first, /Blocked 1\/1/);
    assert.match(first, /O once P ask/);
    assert.doesNotMatch(first, /123456|aaaaaaa/);
    ui.terminal.input("\r");
    assert.deepEqual(prepared, []);
    ui.terminal.input(key);
    const confirm = await ui.opened(1);
    assert.deepEqual(prepared, [[action, COMMAND]]);
    assert.match(view(confirm), /Space next/);
    ui.terminal.input(save);
    assert.equal(ui.visible(), confirm);
    let last;
    for (let i = 0; i < 10; i++) {
      ui.terminal.input(" ");
      last = view(confirm);
      if (last.includes("Review to the end.")) break;
    }
    assert.match(last, action === "once" ? /G grant/ : /S save/);
    ui.terminal.input(key);
    ui.terminal.input("\r");
    assert.equal(ui.visible(), confirm);
    ui.terminal.input(save);
    await pending;
    assert.deepEqual(applied, [action]);
    assert.equal(h.checks.length, 1);
    assert.equal(h.executed.length, 0);
    await h.session.prompt("/dcg blocked");
    assert.match(h.notifications.at(-1).message, /No recent/);
  });
}

for (const Engine of [TuiMainScreen, TuiAltScreen]) {
  test(`${Engine.name}: a verbose ask fits a phone screen with details on demand`, { timeout: 5000 }, async t => {
    const ui = selectorHarness(t, Engine);
    const { terminal, tui } = ui;
    Object.assign(terminal, { columns: 36, rows: 8 });
    const h = await fixture(t, {
      mode: "on", uiMode: "tui", uiContext: ui.uiContext,
      process: () => hookResponse("ask", {
        permissionDecisionReason: "APPROVAL REQUIRED by dcg\n\nTip: dcg explain -- ...\n\n" +
          "**Reason:** [bold red]Check[/] the \x1b[31m\"target\"\x1b[0m.\nReview first.\n\nExplanation: redundant\n\nRule: example",
        severity: "high", ruleId: "example:review", confidence: 0.95,
        remediation: {
          explanation: "<b>Inspect</b> <path> first.\n" + "Extra context. ".repeat(80),
          safeAlternative: "Preview changes",
          allowOnceCommand: "dcg allow-once hidden",
        },
      }),
    });
    const pending = h.direct();
    const overlay = await ui.opened(0);
    const view = () => {
      tui.renderNow(true);
      const lines = overlay.render(terminal.columns);
      assert.ok(lines.length <= terminal.rows);
      assert.ok(lines.every(line => visibleWidth(line) <= terminal.columns));
      return stripVTControlCharacters(lines.join("\n"));
    };
    const first = view();
    assert.match(first, /DCG · high/);
    assert.ok(first.includes(COMMAND));
    assert.match(first, /Check the "target"\./);
    assert.match(first, /Review first\./);
    assert.match(first, /Y approve.*N deny.*D R redirect/);
    assert.doesNotMatch(first, /Extra context|\\n|\\u001b|bold|Reason:|redundant|allow-once|hidden/);
    assert.match(stripVTControlCharacters(terminal.output), /Y approve.*N deny.*D R redirect/);
    terminal.input("d");
    const details = view();
    assert.match(details, /example:review/);
    assert.match(details, /Inspect <path> first/);
    assert.match(details, /D back.*N deny/);
    assert.doesNotMatch(details, /<\/?b>|allow-once|hidden/);
    terminal.input("y");
    assert.equal(ui.visible(), overlay, "details cannot approve a hidden command");
    terminal.input("\x1b[6~");
    assert.notEqual(view(), details);
    terminal.input("\x1b[5~");
    assert.equal(view(), details);
    terminal.input("d");
    assert.equal(view(), first);
    terminal.input("y");
    await pending;
    assert.deepEqual(h.executed.map(call => call.command), [COMMAND]);
    assert.equal(ui.visible(), undefined);
  });
}

test("short reviews automatically expose the complete title to Moshi through Pi confirm events", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const prompts = [];
  const h = await fixture(t, {
    mode: "on", uiMode: "tui", confirm: ui.confirm, uiContext: ui.uiContext,
    after: [pi => {
      pi.on("ui_prompt_start", event => { prompts.push(event); });
      pi.on("ui_prompt_end", event => { prompts.push(event); });
    }],
    process: () => hookResponse("ask", {
      severity: "high", permissionDecisionReason: "**Reason:** [bold]Check the target.[/]",
      remediation: { explanation: "Optional detail. ".repeat(30), allowOnceCommand: "dcg allow-once hidden" },
    }),
  });
  for (const [index, command] of [COMMAND, SECOND_COMMAND].entries()) {
    const pending = h.run("bash", { command });
    const selector = await ui.opened(index);
    const title = `DCG · high\nRun "${command}" in ${JSON.stringify(h.ctx.cwd)}?\nReason: Check the target.`;
    assert.equal(prompts.at(-1).type, "ui_prompt_start");
    assert.equal(prompts.at(-1).kind, "confirm");
    assert.equal(prompts.at(-1).title, title);
    assert.equal(h.confirmations[index].opts.signal, h.checks[index].request.signal);
    const view = stripVTControlCharacters(selector.render(76).join("\n"));
    assert.match(view, /→ Yes\s+No/);
    assert.ok(view.includes(command));
    assert.doesNotMatch(view, /Optional detail|allow-once|bold/);
    ui.terminal.input(index === 0 ? "\r" : "\x1b");
    assert.equal(!!(await pending).isError, index !== 0);
    assert.equal(prompts.at(-1).type, "ui_prompt_end");
    assert.equal(prompts.at(-1).title, title);
    assert.equal(ui.visible(), undefined);
  }
  assert.equal(prompts.length, 4);
  assert.deepEqual(h.executed.map(call => call.command), [COMMAND]);
});

test("long or formatting-sensitive reviews use the compact panel instead of posting a lossy approval", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const prompts = [];
  const h = await fixture(t, {
    mode: "on", uiMode: "tui", uiContext: ui.uiContext,
    after: [pi => pi.on("ui_prompt_start", event => { prompts.push(event); })],
    process: ({ command }) => hookResponse("ask", {
      permissionDecisionReason: command === COMMAND ? "Reason: " + "warning ".repeat(50) : "Check",
    }),
  });
  const commands = [COMMAND, "printf " + "x".repeat(256), SPACED_COMMAND, "echo `pwd`", "echo a_b_c", "echo *.*", "echo '[x](y)'"];
  for (const [index, command] of commands.entries()) {
    const pending = h.run("bash", { command });
    const overlay = await ui.opened(index);
    assert.equal(prompts.at(-1).kind, "custom");
    assert.equal(prompts.at(-1).title, undefined);
    assert.match(stripVTControlCharacters(overlay.render(32).join("\n")), /N deny/);
    ui.terminal.input("n");
    assert.equal((await pending).isError, true);
  }
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.executed.length, 0);
});

test("compact review reflows on resize and works with a phone keyboard alone", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, { mode: "on", decision: "ask", uiMode: "tui", uiContext: ui.uiContext });
  const command = "printf '[bold]   界' " + "abc   ".repeat(30) + "tail\n\x1b[31m\u202e";
  const pending = h.run("bash", { command });
  const overlay = await ui.opened(0);
  const view = (columns, rows) => {
    Object.assign(ui.terminal, { columns, rows });
    ui.tui.renderNow(true);
    const lines = overlay.render(columns);
    assert.ok(lines.length <= rows && lines.every(line => visibleWidth(line) <= columns));
    return stripVTControlCharacters(lines.join("\n"));
  };
  assert.match(view(76, 18), /Y approve/);
  assert.match(view(12, 3), /N deny/);
  ui.terminal.input("y");
  assert.equal(ui.visible(), overlay);
  const first = view(32, 6);
  assert.match(first, /printf '\[bold\]   界'/);
  assert.match(first, /Space next/);
  assert.match(first, /Y at end.*N deny/);
  ui.terminal.input("y");
  ui.terminal.input("\x1b[B");
  assert.notEqual(view(32, 6), first);
  ui.terminal.input("\x1b[A");
  assert.equal(view(32, 6), first);
  ui.terminal.input(" ");
  assert.notEqual(view(32, 6), first);
  ui.terminal.input("b");
  assert.equal(view(32, 6), first);
  const pages = [];
  for (let i = 0; i < 10; i++) {
    ui.terminal.input(" ");
    ui.terminal.input("y"); // No approval before the new page has rendered.
    assert.equal(ui.visible(), overlay);
    const page = view(32, 6);
    pages.push(page);
    if (page.includes("Y approve")) break;
    assert.match(page, /Y at end.*N deny/);
  }
  assert.match(pages.at(-1), /Y approve.*N deny/);
  const body = pages.flatMap(page => page.split("\n").slice(1, -2)).map(row => row.slice(2, -2).trimEnd()).join("");
  assert.match(body, /tail\\n\\u001b\[31m\\u202e/);
  assert.match(body, /fixture policy/);
  ui.terminal.input("Y");
  await pending;
  assert.deepEqual(h.executed.map(call => call.command), [command]);
});

test("a later inline confirmation cannot hide behind an inactive review", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, { mode: "on", decision: "ask", uiMode: "tui", uiContext: ui.uiContext });
  const running = h.run("bash", { command: SPACED_COMMAND });
  const overlay = await ui.opened(0);
  const other = ui.confirm("Other extension", "Review separately");
  await ui.opened(1);
  assert.deepEqual(overlay.render(40), []);
  ui.terminal.input("\x1b");
  assert.equal(await other, false);
  assert.equal(ui.visible(), overlay);
  assert.match(stripVTControlCharacters(overlay.render(40).join("\n")), /Y approve.*N deny/);
  ui.terminal.input("n");
  assert.equal((await running).isError, true);
  assert.equal(h.executed.length, 0);
});

test("real Pi review: parallel compact and native approvals stay independently actionable", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, { decision: "ask", uiMode: "tui", confirm: ui.confirm, uiContext: ui.uiContext });
  const running = h.script(`text(await Promise.allSettled([tools.bash({command:${JSON.stringify(SPACED_COMMAND)}}), tools.bash({command:${JSON.stringify(SECOND_COMMAND)}})]));`);
  const first = await ui.opened(0);
  await tick();
  assert.equal(ui.selectors.length, 1, "the second confirmation must not replace the first");
  assert.equal(ui.visible(), first);
  assert.ok(stripVTControlCharacters(first.render(80).join("\n")).includes(SPACED_COMMAND));
  assert.equal(h.confirmations.length, 0, "the native prompt must wait for the compact review");
  ui.terminal.input("\n");
  await tick();
  assert.equal(ui.visible(), first, "Enter must not approve");
  ui.terminal.input("y");
  const second = await ui.opened(1);
  assert.equal(ui.visible(), second);
  assert.equal(h.confirmations.length, 1);
  assert.ok(stripVTControlCharacters(second.render(80).join("\n")).includes(SECOND_COMMAND));
  ui.terminal.input("\x1b");
  const result = await running;
  assert.deepEqual(h.executed.map(call => call.command), [SPACED_COMMAND]);
  assert.deepEqual(result.nestedCalls.calls.map(call => call.status), ["ok", "error"]);
  assert.equal(ui.visible(), undefined);
});

for (const [dialog, command] of [["compact", SPACED_COMMAND], ["native", COMMAND]]) {
  test(`real Pi review: turn abort dismisses a ${dialog} confirmation`, { timeout: 5000 }, async t => {
    const ui = selectorHarness(t);
    const h = await fixture(t, {
      mode: "on", decision: "ask", uiMode: "tui", confirm: ui.confirm, uiContext: ui.uiContext,
    });
    const running = h.run("bash", { command });
    await ui.opened(0);
    assert.equal(h.confirmations.length, dialog === "native" ? 1 : 0);
    await h.session.abort();
    await running;
    assert.equal(ui.owner.extensionOverlays.size, 0);
    assert.equal(ui.visible(), undefined);
    assert.equal(h.executed.length, 0);
  });
}

test("host characterization: another extension's concurrent dialog is not in DCG's queue", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, {
    uiMode: "tui", confirm: ui.confirm, uiContext: ui.uiContext,
    process: async ({ command }) => hookResponse(command === COMMAND ? "ask" : "allow"),
    before: [onBash(async (event, ctx) => {
      if (event.input.command !== SECOND_COMMAND) return;
      const approved = await ctx.ui.confirm("Other fixture approval", SECOND_COMMAND, { signal: ctx.signal });
      if (!approved) return { block: true, reason: "Other fixture approval denied" };
    })],
  });
  const running = h.script(`text(await Promise.allSettled([tools.bash({command:${JSON.stringify(COMMAND)}}), tools.bash({command:${JSON.stringify(SECOND_COMMAND)}})]));`);
  await ui.opened(1);
  assert.equal(ui.selectors.length, 2);
  assert.equal(ui.visible(), ui.selectors[1]);
  assert.equal(h.executed.length, 0, "displacing a dialog must not approve either call");
  await h.session.abort();
  await running;
  assert.equal(ui.visible(), undefined);
  assert.equal(h.executed.length, 0);
});

test("host characterization: DCG startup overlaps process PTY input approval", { timeout: 5000 }, async t => {
  const ui = selectorHarness(t);
  const h = await fixture(t, {
    omitShell: true, after: [piProcesses], uiMode: "tui", confirm: ui.confirm, uiContext: ui.uiContext,
    process: async ({ command }) => hookResponse(command.includes("startup-marker") ? "ask" : "allow"),
  });
  const launched = await h.run("bash", { command: "read -r answer; printf 'received:%s' \"$answer\"", tty: true, mode: "service" });
  const id = launched.details.session_id;
  const running = h.script(`text(await Promise.allSettled([
    tools.bash({command:"printf 'a  b' > startup-marker",mode:"foreground"}),
    tools.write_stdin({session_id:${JSON.stringify(id)},chars:"never\\\\n"})
  ]));`);
  await ui.opened(1);
  assert.equal(ui.selectors.length, 2);
  assert.equal(ui.visible(), ui.selectors[1]);
  // Both Pi's selector and the DCG overlay accept Esc. Closing the focused
  // prompt must restore the other, regardless of which one arrived first.
  ui.terminal.input("\x1b");
  await tick();
  assert.equal(ui.visible(), ui.selectors[0]);
  ui.terminal.input("\x1b");
  await assert.rejects(access(join(h.ctx.cwd, "startup-marker")));
  await h.session.abort();
  await running;
  const output = await h.run("process_output", { session_id: id });
  assert.doesNotMatch(output.details.output, /never|received/);
  assert.equal(output.details.status, "running");
  assert.equal(ui.visible(), undefined);
});

for (const excludeFromContext of [false, true]) {
  for (const kind of ["allow", "deny", "ask", "hook-error", "earlier-result", "disabled"]) {
    test(`real Pi user ${excludeFromContext ? "!!" : "!"}: ${kind}`, async t => {
      const executions = [];
      const operations = {
        async exec(command, cwd, { onData }) {
          executions.push({ command, cwd });
          onData(Buffer.from("fixture user output"));
          return { exitCode: 0 };
        },
      };
      const h = await fixture(t, {
        decision: kind === "deny" || kind === "earlier-result" ? "deny" : kind === "ask" ? "ask" : "allow",
        config: { guardUserBash: kind !== "disabled" },
        before: kind === "earlier-result" ? [pi => pi.on("user_bash", () => ({
          result: { output: "fixture handled", exitCode: 0, cancelled: false, truncated: false },
        }))] : [],
        after: [pi => pi.on("user_bash", () => {
          if (kind === "hook-error") throw new Error("fixture user hook error");
          return { operations };
        })],
      });
      initTheme("dark", false);
      const owner = {
        session: h.session,
        sessionManager: h.sessionManager,
        ui: { requestRender() {} },
        chatContainer: { addChild() {} },
        outputPad: 0,
        showError(message) { assert.fail(message); },
      };
      // This is the actual TUI entry point for !/!!, not session.executeBash(),
      // which intentionally also supports an unguarded RPC control-channel path.
      await InteractiveMode.prototype.handleBashCommand.call(owner, COMMAND, excludeFromContext);
      assert.equal(executions.length, kind === "allow" || kind === "disabled" ? 1 : 0);
      assert.equal(h.checks.length, kind === "earlier-result" || kind === "disabled" ? 0 : 1);
      assert.equal(h.errors.length, kind === "hook-error" ? 1 : 0);
      if (executions.length) {
        assert.equal(executions[0].command, COMMAND);
        assert.equal(executions[0].cwd, h.ctx.cwd);
      }
      if (kind !== "hook-error") {
        const result = h.session.messages.findLast(message => message.role === "bashExecution");
        assert.equal(result.excludeFromContext, excludeFromContext);
        assert.equal(result.exitCode, kind === "deny" || kind === "ask" ? 1 : 0);
      }
    });
  }
}
