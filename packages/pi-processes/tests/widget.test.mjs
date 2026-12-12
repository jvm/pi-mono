import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { Text, TuiAltScreen, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import piProcesses from "../extensions/index.ts";
import { ProcessRuntime } from "../src/runtime.ts";
import { ProcessWidget, WIDGET_KEY } from "../src/process-widget.ts";
import { commandPreview } from "../src/display-text.ts";
import { changes as changeSignal, fixture, textOf, until } from "./process-fixture.mjs";

const dataOf = result => result.structuredContent ?? result.details ?? JSON.parse(textOf(result));
// Wait for the redraw/lifecycle event, not a polling window; `until` rejects a
// missing event before this test timeout.
const bounded = { timeout: 30_000 };
function terminal() {
  return {
    columns: 100, rows: 30, kittyProtocolActive: false, output: "",
    start(input, resize) { this.input = input; this.resize = resize; },
    stop() {}, async drainInput() {}, write(text) { this.output += text; },
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {},
    clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
}

for (const [mode, Engine] of [["regular", TuiMainScreen], ["fullscreen", TuiAltScreen]]) {
  test(`real Pi ${mode} widget shows only background work, updates idle, and clears on exit/reload`, bounded, async t => {
    const term = terminal();
    const tui = new Engine(term);
    const widgets = new Map();
    const neighbor = new Text("Unrelated widget", 0, 0);
    widgets.set("neighbor", neighbor);
    tui.addChild(neighbor);
    let redraws = 0;
    const redrawn = changeSignal();
    const requestRender = tui.requestRender.bind(tui);
    tui.requestRender = (...args) => { redraws++; requestRender(...args); redrawn.notify(); };
    const updates = [];
    const h = await fixture(t, {
      uiMode: "tui", after: [piProcesses], uiContext: {
        setWidget(key, content, options) {
          updates.push({ key, content, options });
          const old = widgets.get(key);
          if (old) { old.dispose?.(); tui.removeChild(old); widgets.delete(key); }
          if (content) {
            const widget = content(tui);
            widgets.set(key, widget);
            tui.addChild(widget);
          }
          tui.requestRender();
        },
      },
    });
    tui.start();
    try {
      await h.run("bash", { command: "printf foreground", mode: "foreground" });
      assert.ok(!widgets.has(WIDGET_KEY), "foreground calls must not flash a background widget");
      const service = dataOf(await h.run("bash", { command: "sleep 30", mode: "service", title: "Preview docs" }));
      assert.equal(updates.length, 0, "running services do not claim a row");
      const first = dataOf(await h.run("bash", { command: "sleep 30", mode: "background", title: "Integration tests" }));
      const second = dataOf(await h.run("bash", {
        command: "printf 'unread-output\\n'; read -r answer", tty: true, mode: "background", title: "Type checking",
      }));
      const widget = widgets.get(WIDGET_KEY);
      assert.ok(widget, "the extension must wire runtime events to setWidget");
      const lines = () => widget.render(120).join("\n");
      assert.match(lines(), /^● Integration tests \d+s · Type checking \d+s$/);
      assert.match(widget.render(40).join("\n"), /^● Integration tests \d+s · \+1$/);
      assert.equal(updates[0].options.placement, "aboveEditor");
      for (const palette of ["dark", "light", "system"]) {
        initTheme(palette, false);
        tui.invalidate();
        for (const width of [1, 3, 12, 40, 120]) {
          term.columns = width;
          term.resize();
          for (const line of widget.render(width)) {
            assert.ok(visibleWidth(line) <= width, `${mode} widget exceeds width ${width}`);
            assert.equal(line.replace(/\x1b\[0m/g, ""), stripVTControlCharacters(line),
              "only Pi's truncation resets, not stored palette/control escapes");
          }
          tui.renderNow();
        }
      }
      const before = redraws;
      // The idle clock's own tick is the signal; no model call or poll drives it.
      await until(redrawn.subscribe, () => redraws > before && /[1-9]\d*s/.test(lines()));
      assert.ok(redraws > before, "elapsed time refreshes while Pi is idle");
      assert.match(lines(), /[1-9]\d*s/);
      const polled = dataOf(await h.run("write_stdin", { session_id: second.session_id, yield_time_ms: 0 }));
      assert.match(second.output + polled.output, /unread-output/, "rendering must not consume tool output");
      await h.run("process_kill", { session_id: first.session_id });
      assert.match(lines(), /^● Type checking \d+s$/);
      await h.run("process_kill", { session_id: second.session_id });
      assert.ok(!widgets.has(WIDGET_KEY));
      await h.run("process_kill", { session_id: service.session_id });
      assert.ok(!widgets.has(WIDGET_KEY), "an intentional stop must not flash an alert");
      assert.equal(widgets.get("neighbor"), neighbor);
      const quiet = redraws;
      await delay(1100);
      assert.equal(redraws, quiet, "the last exit stops the widget clock");

      await h.run("bash", { command: "sleep 0.3", mode: "background" });
      assert.ok(widgets.has(WIDGET_KEY));
      await until(redrawn.subscribe, () => !widgets.has(WIDGET_KEY)); // no polling or extra model turn
      await h.run("bash", { command: "sleep 30", mode: "background" });
      await h.session.reload();
      assert.ok(!widgets.has(WIDGET_KEY));
      assert.equal(widgets.get("neighbor"), neighbor);
      assert.deepEqual(h.errors, []);
      assert.ok(term.output.length > 0);
    } finally {
      await h.close();
      tui.stop();
    }
  });
}

test("a service failure temporarily borrows the row and restores the current jobs", bounded, async t => {
  let widget;
  const updates = changeSignal();
  const h = await fixture(t, { uiMode: "tui", after: [piProcesses], uiContext: {
    setWidget(_key, content) {
      widget?.dispose();
      widget = content?.({ requestRender: updates.notify });
      updates.notify();
    },
  } });
  const job = dataOf(await h.run("bash", { command: "sleep 30", mode: "background", title: "Tests" }));
  const row = () => widget?.render(80).join("\n");
  await h.run("bash", { command: "printf hidden; exit 9", mode: "service", title: "Preview docs" });
  await until(updates.subscribe, () => row() === "× Preview docs exited · /processes");
  assert.equal(widget.render(40).length, 1);
  await h.run("process_list", {});
  assert.match(row(), /Preview docs exited/);
  await until(updates.subscribe, () => /^● Tests \d+s$/.test(row()));
  await h.run("process_kill", { session_id: job.session_id });
  assert.equal(widget, undefined);
  await h.run("bash", { command: "exit 2", mode: "service", title: "Another service" });
  await until(updates.subscribe, () => !!widget);
  await h.session.reload();
  assert.equal(widget, undefined);
  assert.deepEqual(h.notifications, []);
  assert.deepEqual(h.errors, []);
});

test("a pending service alert expires safely after direct SDK disposal", bounded, async t => {
  const h = await fixture(t, { uiMode: "tui", after: [piProcesses], uiContext: {
    setWidget(_key, content) { content?.({ requestRender() {} }); },
  } });
  const expiry = Promise.withResolvers();
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
    if (ms !== 5000) return schedule(callback, ms, ...args);
    expiry.resolve(callback);
    return schedule(() => {}, 0);
  });
  await h.run("bash", { command: "exit 9", mode: "service", title: "Preview docs" });
  const expire = await expiry.promise;
  h.session.dispose();
  assert.doesNotThrow(expire);
});

test("PTY background remains visible after rejecting input; approval still controls every write", bounded, async t => {
  let widget;
  let approve = false;
  const h = await fixture(t, { uiMode: "tui", after: [piProcesses], confirm: async () => approve, uiContext: {
    setWidget(_key, content) {
      widget?.dispose();
      widget = content?.({ requestRender() {} });
    },
  } });
  const job = dataOf(await h.run("bash", {
    command: "read -r answer; printf 'received:%s' \"$answer\"", tty: true, mode: "background", title: "Prompt",
  }));
  assert.ok(widget);
  assert.equal((await h.run("write_stdin", { session_id: job.session_id, chars: "rejected\n" })).isError, true);
  assert.match(widget.render(100).join("\n"), /^● Prompt \d+s$/);
  approve = true;
  const accepted = await h.run("write_stdin", { session_id: job.session_id, chars: "approved\n", yield_time_ms: 1000 });
  assert.equal(accepted.isError, false);
  // The yield window may end before the shell answers; wait for exit and read
  // the retained, non-consuming log instead of one bounded poll.
  const [exit] = dataOf(await h.run("process_wait", { session_ids: [job.session_id], timeout_ms: 15_000 })).processes;
  assert.equal(exit.status, "exited");
  assert.match(dataOf(await h.run("process_output", { session_id: job.session_id })).output, /received:approved/);
  assert.ok(!widget);
  assert.equal(h.confirmations.length, 2);
});

for (const uiMode of ["print", "json", "rpc"]) {
  test(`${uiMode} does not create or update terminal widgets`, async t => {
    let calls = 0;
    const h = await fixture(t, { uiMode, after: [piProcesses], uiContext: {
      setWidget() { calls++; },
    } });
    const job = dataOf(await h.run("bash", { command: "sleep 30", mode: "background" }));
    await h.run("bash", { command: "exit 1", mode: "service" });
    await h.run("process_kill", { session_id: job.session_id });
    await h.session.reload();
    assert.equal(calls, 0);
  });
}

test("runtime background snapshots are metadata-only, detached-only, and exit-driven", bounded, async t => {
  const cwd = process.cwd();
  let changes = 0;
  const rt = new ProcessRuntime(undefined, undefined, () => changes++);
  t.after(() => rt.close());
  const foreground = rt.start("sleep 0.2", cwd, false, 5000, false, 1000, 1024);
  await delay(30);
  assert.deepEqual(rt.background(), []);
  await foreground;
  const job = await rt.start("printf retained; sleep 0.2", cwd, false, 5000, false, 0, 1024);
  assert.equal(rt.background().length, 1);
  assert.deepEqual(Object.keys(rt.background()[0]).sort(), ["command_preview", "session_id", "started_at", "tty"]);
  const before = changes;
  await until(listener => rt.subscribe(listener), () => !rt.background().length);
  assert.ok(changes > before);
  assert.equal(job.output + (await rt.poll(job.session_id, 0, 1024)).output, "retained");
  await rt.start("sleep 30", cwd, false, 100, false, 0, 1024);
  await until(listener => rt.subscribe(listener), () => !rt.background().length);
  const abort = new AbortController();
  const initial = rt.start("sleep 30", cwd, false, 5000, false, 5000, 1024, abort.signal);
  abort.abort();
  await assert.rejects(initial, /cancel/);
  assert.deepEqual(rt.background(), []);
});

test("display callback failures never change process results", async t => {
  const rt = new ProcessRuntime(undefined, undefined, () => { throw new Error("UI unavailable"); });
  t.after(() => rt.close());
  const job = await rt.start("printf ok", process.cwd(), false, 5000, false, 1000, 1024);
  assert.equal(job.output, "ok");
});

test("widget teardown failure does not prevent session-owned process cleanup", async t => {
  let widget;
  const h = await fixture(t, { uiMode: "tui", after: [piProcesses], uiContext: {
    setWidget(_key, content) {
      if (!content) throw new Error("terminal already closed");
      widget = content({ requestRender() {} });
    },
  } });
  const job = dataOf(await h.run("bash", { command: "sleep 30", mode: "background" }));
  assert.ok(widget);
  await h.session.reload();
  assert.equal((await h.run("write_stdin", { session_id: job.session_id, yield_time_ms: 0 })).isError, true);
  assert.deepEqual(dataOf(await h.run("process_list", {})).processes, []);
  assert.deepEqual(h.errors, []);
});

test("five jobs use one row and preserve the overflow count when space runs out", t => {
  const jobs = ["Integration tests", "Type checking", "Build", "Lint", "Unit tests"]
    .map((command_preview, i) => ({ command_preview, started_at: i ? 8000 : 0 }));
  const widget = new ProcessWidget(() => jobs, () => {}, () => 12000);
  t.after(() => widget.dispose());
  assert.deepEqual(widget.render(80), ["● Integration tests 12s · Type checking 4s · +3"]);
  assert.deepEqual(widget.render(40), ["● Integration tests 12s · +4"]);
  assert.match(stripVTControlCharacters(widget.render(21)[0]), /… 12s · \+4$/);
  assert.deepEqual(widget.render(9), ["5 running"]);
});

test("command previews escape controls/bidi and fit narrow Unicode terminals", () => {
  const preview = commandPreview("printf \x1b[31m\x07\n界 🦊 é\u202e");
  assert.doesNotMatch(preview, /[\x00-\x1f\x7f-\x9f\u202e]/);
  assert.match(preview, /\\u001b/);
  assert.match(preview, /\\u202e/);
  assert.ok(commandPreview("x".repeat(65_536)).length <= 257);
  const jobs = [{ session_id: "12345678-rest", command_preview: preview, tty: false, started_at: 0 }];
  const widget = new ProcessWidget(() => jobs, () => {}, () => 2500);
  try {
    assert.match(widget.render(200).join("\n"), /2s/);
    assert.deepEqual(widget.render(0), []);
    for (const width of [1, 2, 10, 25, 60]) {
      assert.ok(widget.render(width).every(line => visibleWidth(line) <= width));
    }
  } finally { widget.dispose(); }
});
