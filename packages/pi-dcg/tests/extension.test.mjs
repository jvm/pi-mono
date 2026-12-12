import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";

process.env.CI = "1";

const { default: piDcg } = await import("../extensions/index.ts");
const { DcgProcessError } = await import("../src/dcg-client.ts");

function makeConfig(overrides = {}) {
  return {
    binary: "dcg",
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    onError: "allow",
    guardUserBash: true,
    ...overrides,
  };
}

function makePi() {
  const handlers = new Map();
  const commands = new Map();
  return {
    handlers,
    commands,
    getAllTools: () => [],
    on(event, handler) {
      const eventHandlers = handlers.get(event) ?? [];
      eventHandlers.push(handler);
      handlers.set(event, eventHandlers);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
  };
}

function makeContext({ hasUI = false, confirm = false } = {}) {
  const notifications = [];
  const statuses = [];
  return {
    cwd: "/work/project",
    hasUI,
    mode: hasUI ? "tui" : "print",
    signal: undefined,
    notifications,
    statuses,
    ui: {
      theme: { fg: (_color, text) => text },
      notify: (message, type) => notifications.push({ message, type }),
      setStatus: (key, value) => statuses.push({ key, value }),
      confirm: async () => confirm,
    },
  };
}

function makeClient({ decision = { decision: "allow" }, version = "0.6.8", error } = {}) {
  return {
    checks: [],
    probes: [],
    async check(command, cwd, signal) {
      this.checks.push({ command, cwd, signal });
      if (error) throw error;
      return decision;
    },
    async probe(cwd) {
      this.probes.push(cwd);
      if (error) throw error;
      return { version };
    },
  };
}

function bashEvent(command = "git status") {
  return { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: { command } };
}

async function emitToolCall(pi, event, context) {
  for (const handler of pi.handlers.get("tool_call") ?? []) {
    const result = await handler(event, context);
    if (result?.block) return result;
  }
  return undefined;
}

test("guards agent bash in Pi's cwd and ignores non-bash tools", async () => {
  const pi = makePi();
  const client = makeClient();
  const context = makeContext();
  piDcg(pi, { client, config: makeConfig() });

  const handler = pi.handlers.get("tool_call")[0];
  assert.equal(await handler({ type: "tool_call", toolCallId: "read-1", toolName: "read", input: { path: "x" } }, context), undefined);
  assert.equal(await handler(bashEvent(), context), undefined);
  assert.equal(client.checks[0].command, "git status");
  assert.equal(client.checks[0].cwd, "/work/project");
  assert.equal(client.checks[0].signal.aborted, false);
});

test("checks earlier command mutations and blocks later unchecked mutations", async () => {
  const earlierPi = makePi();
  const earlierClient = makeClient();
  earlierPi.on("tool_call", (event) => {
    event.input.command = "git reset --hard HEAD~1";
  });
  piDcg(earlierPi, { client: earlierClient, config: makeConfig() });

  await emitToolCall(earlierPi, bashEvent(), makeContext());
  assert.equal(earlierClient.checks[0].command, "git reset --hard HEAD~1");

  const laterPi = makePi();
  piDcg(laterPi, { client: makeClient(), config: makeConfig() });
  laterPi.on("tool_call", (event) => {
    event.input.command = "git reset --hard HEAD~1";
  });
  const event = bashEvent();

  await assert.rejects(
    emitToolCall(laterPi, event, makeContext()),
    /blocked a bash command mutation after its safety check/,
  );
  assert.equal(event.input.command, "git status");

  const replacementPi = makePi();
  piDcg(replacementPi, { client: makeClient(), config: makeConfig() });
  replacementPi.on("tool_call", (replacementEvent) => {
    replacementEvent.input = { command: "git reset --hard HEAD~1" };
  });

  await assert.rejects(
    emitToolCall(replacementPi, bashEvent(), makeContext()),
    /blocked a bash arguments replacement after its safety check/,
  );

  const duplicatePi = makePi();
  const firstClient = makeClient();
  const secondClient = makeClient();
  piDcg(duplicatePi, { client: firstClient, config: makeConfig() });
  piDcg(duplicatePi, { client: secondClient, config: makeConfig() });
  await emitToolCall(duplicatePi, bashEvent(), makeContext());
  assert.equal(firstClient.checks.length, 1);
  assert.equal(secondClient.checks.length, 1);
});

test("hard dcg denial always blocks with structured guidance", async () => {
  const pi = makePi();
  const client = makeClient({
    decision: {
      decision: "deny",
      hook: {
        permissionDecision: "deny",
        permissionDecisionReason: "Reason: destructive reset",
        ruleId: "core.git:reset-hard",
        severity: "critical",
        allowOnceCode: "123456",
      },
    },
  });
  const context = makeContext({ hasUI: true, confirm: true });
  piDcg(pi, { client, config: makeConfig() });

  const result = await pi.handlers.get("tool_call")[0](bashEvent("git reset --hard"), context);
  assert.equal(result.block, true);
  assert.match(result.reason, /Blocked by dcg/);
  assert.match(result.reason, /core\.git:reset-hard/);
  assert.doesNotMatch(result.reason, /allow-once/);
  assert.match(context.notifications.at(-1).message, /manually: dcg allow-once 123456/);
});

test("advisory UI failures cannot turn a denial into an allow", async () => {
  const pi = makePi();
  const client = makeClient({
    decision: {
      decision: "deny",
      hook: { permissionDecision: "deny", permissionDecisionReason: "Reason: destructive" },
    },
  });
  const context = makeContext({ hasUI: true });
  context.ui.setStatus = () => {
    throw new Error("status unavailable");
  };
  piDcg(pi, { client, config: makeConfig() });

  const result = await pi.handlers.get("tool_call")[0](bashEvent("git reset --hard"), context);
  assert.equal(result.block, true);
  assert.match(result.reason, /Blocked by dcg/);
});

test("long warnings use an abortable, scrollable TUI review and full RPC confirmation", async () => {
  const pi = makePi();
  piDcg(pi, { client: makeClient({ decision: { decision: "ask", hook: { permissionDecision: "ask", permissionDecisionReason: "review" } } }), config: makeConfig() });
  const check = pi.handlers.get("tool_call")[0];
  const command = "prefix " + "界".repeat(4200) + " suffix";
  const ctx = makeContext({ hasUI: true });
  ctx.ui.confirm = async () => assert.fail("long TUI warnings must not use a clipped confirmation");
  for (const decision of ["approve", "deny", "abort"]) {
    const turn = new AbortController();
    ctx.signal = turn.signal;
    const shown = Promise.withResolvers();
    const replies = [];
    ctx.ui.custom = factory => new Promise(resolve => {
      shown.resolve(factory({ terminal: { rows: 16 }, requestRender() {} }, ctx.ui.theme,
        getKeybindings(), value => { replies.push(value); resolve(value); }));
    });
    const pending = check(bashEvent(command), ctx);
    const viewer = await shown.promise;
    const render = () => {
      const lines = viewer.render(60);
      assert.ok(lines.length <= 16 && lines.every(line => visibleWidth(line) <= 60));
      return lines.join("\n");
    };
    assert.match(render(), /prefix/);
    viewer.handleInput("y");
    assert.deepEqual(replies, []);
    if (decision === "approve") {
      const pages = [];
      for (let i = 0; i < 50; i++) {
        pages.push(render());
        if (pages.at(-1).includes("Y approve")) break;
        viewer.handleInput("\x1b[6~");
      }
      assert.match(pages.join("\n"), /suffix/);
      assert.match(pages.at(-1), /Y approve/);
      viewer.handleInput("y");
      assert.equal(await pending, undefined);
    } else {
      if (decision === "abort") turn.abort();
      else viewer.handleInput("\x1b");
      assert.equal((await pending).block, true);
      assert.deepEqual(replies, [false]);
    }
    viewer.dispose();
  }
  ctx.mode = "rpc";
  ctx.signal = undefined;
  ctx.ui.confirm = async (_, message) => { assert.ok(message.includes(command)); return true; };
  assert.equal(await check(bashEvent(command), ctx), undefined);
});

test("asks only for dcg warning decisions", async () => {
  const warning = {
    decision: "ask",
    hook: {
      permissionDecision: "ask",
      permissionDecisionReason: "DCG warn: review",
      ruleId: "custom:warning",
    },
  };

  const approvedPi = makePi();
  piDcg(approvedPi, { client: makeClient({ decision: warning }), config: makeConfig() });
  const context = makeContext({ hasUI: true });
  let prompt;
  context.ui.confirm = async (_, message) => { prompt = message; return true; };
  const check = approvedPi.handlers.get("tool_call")[0];
  await check(bashEvent("one\n\x1b[31mtwo"), context);
  assert.match(prompt, /Directory: "\/work\/project"/);
  assert.ok(prompt.includes('"one\\n\\u001b[31mtwo"'));
  prompt = undefined;
  assert.equal((await check(bashEvent("x".repeat(4001)), context)).block, true);
  assert.equal(prompt, undefined);
  assert.equal(
    await approvedPi.handlers.get("tool_call")[0](bashEvent("risky"), makeContext({ hasUI: true, confirm: true })),
    undefined,
  );

  const rejectedPi = makePi();
  piDcg(rejectedPi, { client: makeClient({ decision: warning }), config: makeConfig() });
  const rejected = await rejectedPi.handlers.get("tool_call")[0](bashEvent("risky"), makeContext({ hasUI: true, confirm: false }));
  assert.equal(rejected.block, true);
  assert.match(rejected.reason, /not approved/);

  const headlessPi = makePi();
  piDcg(headlessPi, { client: makeClient({ decision: warning }), config: makeConfig() });
  const headless = await headlessPi.handlers.get("tool_call")[0](bashEvent("risky"), makeContext());
  assert.equal(headless.block, true);
  assert.match(headless.reason, /No interactive UI/);
});

test("guards user bash with a synthetic failed result", async () => {
  const pi = makePi();
  const client = makeClient({
    decision: {
      decision: "deny",
      hook: { permissionDecision: "deny", permissionDecisionReason: "Reason: destructive" },
    },
  });
  piDcg(pi, { client, config: makeConfig() });

  const result = await pi.handlers.get("user_bash")[0]({
    type: "user_bash",
    command: "git reset --hard",
    cwd: "/other/project",
    excludeFromContext: false,
  }, makeContext());
  assert.equal(result.result.exitCode, 1);
  assert.match(result.result.output, /Blocked by dcg/);
  assert.equal(client.checks[0].cwd, "/other/project");
});

test("can disable user bash coverage", () => {
  const pi = makePi();
  piDcg(pi, { client: makeClient(), config: makeConfig({ guardUserBash: false }) });
  assert.equal(pi.handlers.has("user_bash"), false);
});

test("fails open visibly by default and can fail closed", async () => {
  const error = new Error("dcg unavailable");

  const openPi = makePi();
  piDcg(openPi, { client: makeClient({ error }), config: makeConfig({ onError: "allow" }) });
  const openContext = makeContext({ hasUI: true });
  assert.equal(await openPi.handlers.get("tool_call")[0](bashEvent(), openContext), undefined);
  assert.match(openContext.notifications[0].message, /allowed \(fail-open\)/);
  assert.equal(openContext.statuses.at(-1).value, "\u{f099e} fail-open");

  const closedPi = makePi();
  piDcg(closedPi, { client: makeClient({ error }), config: makeConfig({ onError: "block" }) });
  const closedContext = makeContext({ hasUI: true });
  const closed = await closedPi.handlers.get("tool_call")[0](bashEvent(), closedContext);
  assert.equal(closed.block, true);
  assert.match(closed.reason, /PI_DCG_ON_ERROR=block/);
  assert.equal(closedContext.statuses.at(-1).value, "\u{f099e} blocking");
});

test("a cancelled check blocks even in fail-open mode", async () => {
  const pi = makePi();
  const error = new DcgProcessError("dcg check was cancelled", "aborted");
  piDcg(pi, { client: makeClient({ error }), config: makeConfig({ onError: "allow" }) });

  const result = await pi.handlers.get("tool_call")[0](bashEvent(), makeContext());
  assert.equal(result.block, true);
  assert.match(result.reason, /cancelled/);
});

test("directory resolution cannot replace the original cancelled signal", async () => {
  const pi = makePi();
  const client = makeClient({});
  piDcg(pi, { client, config: makeConfig() });
  const ctx = makeContext();
  ctx.cwd = process.cwd();
  const turn = new AbortController();
  ctx.signal = turn.signal;
  const pending = pi.handlers.get("tool_call")[0]({ toolName: "exec_command", input: { cmd: "test" } }, ctx);
  turn.abort();
  ctx.signal = undefined;
  assert.equal((await pending).block, true);
  assert.equal(client.checks.length, 0);
});

test("already aborted calls do not start a policy process", async () => {
  const pi = makePi();
  const client = makeClient();
  const context = makeContext();
  context.signal = AbortSignal.abort();
  piDcg(pi, { client, config: makeConfig() });
  const result = await pi.handlers.get("tool_call")[0](bashEvent(), context);
  assert.equal(result.block, true);
  assert.equal(client.checks.length, 0);
});

test("confirmation captures the signal even when the live context signal changes", async () => {
  const pi = makePi();
  const controller = new AbortController();
  const context = makeContext({ hasUI: true });
  context.signal = controller.signal;
  context.ui.confirm = async (_title, _message, { signal }) => {
    assert.equal(signal.aborted, false);
    controller.abort();
    context.signal = undefined; // Pi's getter can change when the turn ends.
    return true;
  };
  piDcg(pi, {
    client: makeClient({ decision: { decision: "ask", hook: { permissionDecision: "ask" } } }),
    config: makeConfig(),
  });
  const result = await pi.handlers.get("tool_call")[0](bashEvent(), context);
  assert.equal(result.block, true);
  assert.match(result.reason, /cancelled/);
});

test("probes on UI session start, exposes diagnostics, and clears status", async () => {
  const pi = makePi();
  const client = makeClient();
  const context = makeContext({ hasUI: true });
  piDcg(pi, { client, config: makeConfig() });

  await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, context);
  assert.deepEqual(client.probes, ["/work/project"]);
  assert.deepEqual(context.statuses.map(status => status.value), ["\u{f0d9a}", "\u{f0565}"]);

  await pi.commands.get("dcg").handler("", context);
  assert.match(context.notifications.at(-1).message, /Version: 0\.6\.8/);
  assert.match(context.notifications.at(-1).message, /Coverage: agent bash\/exec_command and user !\/!! commands \(RPC bash excluded\)/);

  await pi.handlers.get("session_shutdown")[0]({ type: "session_shutdown", reason: "quit" }, context);
  assert.equal(context.statuses.at(-1).value, undefined);
});

test("warns when the installed dcg is older than the recommended floor", async () => {
  const pi = makePi();
  const context = makeContext({ hasUI: true });
  piDcg(pi, { client: makeClient({ version: "0.6.7" }), config: makeConfig() });

  await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, context);
  assert.match(context.notifications[0].message, /0\.6\.8 or newer is recommended/);
});
