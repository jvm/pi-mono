import assert from "node:assert/strict";
import test from "node:test";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";

process.env.CI = "1";
delete process.env.PI_MONO_FOOTER;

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
    isProjectTrusted: () => true,
    isIdle: () => true,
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
  assert.match(context.notifications.at(-1).message, /\/dcg blocked/);
  assert.doesNotMatch(context.notifications.at(-1).message, /123456|allow-once/);
});

test("native denial can steer once, without replaying the command or interpreting slash text", async () => {
  const pi = makePi();
  const messages = [];
  pi.sendUserMessage = (...args) => messages.push(args);
  const client = makeClient({ decision: { decision: "ask", hook: { permissionDecision: "ask" } } });
  piDcg(pi, { client, config: makeConfig() });
  const ctx = makeContext({ hasUI: true });
  const slash = args => pi.commands.get("dcg").handler(args, ctx);
  let note;
  ctx.ui.input = async () => note;
  const result = await emitToolCall(pi, bashEvent("printf secret"), ctx);
  assert.match(result.reason, /User denied.*Do not retry.*equivalent/);
  assert.match(ctx.notifications.at(-1).message, /\/dcg redirect/);
  await slash("redirect");
  assert.deepEqual(messages, []);
  note = "/dcg blocked";
  await slash("redirect");
  await slash("redirect");
  assert.deepEqual(messages, [["Instead of the last denied command: /dcg blocked",
    { deliverAs: "steer", expandPromptTemplates: false }]]);
  await pi.handlers.get("user_bash")[0]({ command: "printf private", cwd: ctx.cwd }, ctx);
  await slash("redirect");
  assert.equal(messages.length, 1, "user shell denials never opt into steering");
});

test("review is local, bounded and cannot change policy on cancel, loss of trust or shutdown", async () => {
  const pi = makePi();
  const client = makeClient({ decision: { decision: "deny", hook: {
    permissionDecision: "deny", ruleId: "core.git:test",
  } } });
  const prepared = [];
  let writes = 0;
  piDcg(pi, { client, config: makeConfig(), recovery: {
    async prepare(action, block) {
      prepared.push([action, block.command]);
      return { notice: "Change policy?", apply: () => writes++ };
    },
  } });
  const ctx = makeContext({ hasUI: true });
  const slash = (args = "blocked") => pi.commands.get("dcg").handler(args, ctx);
  const keys = [];
  ctx.ui.custom = async () => keys.shift();
  for (let i = 0; i < 12; i++) await emitToolCall(pi, bashEvent(`printf ${i}`), ctx);
  await slash("blocked --yes");
  ctx.mode = "rpc";
  await slash();
  ctx.mode = "tui";
  ctx.isProjectTrusted = () => false;
  keys.push("p");
  await slash();
  ctx.isProjectTrusted = () => true;
  ctx.isIdle = () => false;
  keys.push("p");
  await slash();
  ctx.isIdle = () => true;
  keys.push("o");
  await slash();
  assert.deepEqual(prepared, []);
  keys.push(...Array(11).fill("m"), "p", false);
  await slash();
  assert.deepEqual(prepared, [["policy", "printf 10"]]);
  ctx.ui.custom = async () => {
    if (prepared.length === 1) return "p";
    await pi.handlers.get("session_shutdown")[0]({}, ctx);
    return "s";
  };
  await slash();
  assert.equal(prepared.length, 2);
  assert.equal(writes, 0);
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
    for (const width of [16, 20, 24, 28, 32, 36]) {
      const narrow = viewer.render(width);
      assert.ok(narrow.length <= 16 && narrow.every(line => visibleWidth(line) <= width));
      assert.match(narrow.at(-1), /Y .*N /);
    }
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

test("Moshi counts the complete escaped user command, directory and reason against its card limit", async () => {
  const pi = makePi();
  const client = makeClient({ decision: {
    decision: "ask", hook: { permissionDecision: "ask", permissionDecisionReason: "Review" },
  } });
  piDcg(pi, { client, config: makeConfig() });
  const ctx = makeContext({ hasUI: true });
  const titles = [];
  let overlays = 0;
  ctx.ui.confirm = async title => { titles.push(title); return false; };
  ctx.ui.custom = async () => { overlays++; return false; };
  const check = pi.handlers.get("user_bash")[0];
  const prefix = 'printf "🟠"\n';
  const title = `DCG\nRun ${JSON.stringify(prefix)} in "/work/project"?\nReason: Review`;
  const command = prefix + "x".repeat(256 - Array.from(title).length);
  for (const cwd of [ctx.cwd, ctx.cwd + "x", "/tmp/a  b"]) {
    const outcome = await check({ type: "user_bash", cwd, command }, ctx);
    assert.equal(outcome.result.exitCode, 1);
  }
  assert.deepEqual(titles, [`DCG\nRun ${JSON.stringify(command)} in "/work/project"?\nReason: Review`]);
  assert.equal(overlays, 2);
});

test("asks only for dcg warning decisions", async () => {
  const warning = {
    decision: "ask",
    hook: {
      permissionDecision: "ask",
      permissionDecisionReason: "Reason: [bold]review[/bold]\nthis operation",
      ruleId: "custom:warning",
      remediation: { explanation: "Check \x1b[31m<path>\x1b[0m", safeAlternative: "Preview it" },
    },
  };

  const approvedPi = makePi();
  piDcg(approvedPi, { client: makeClient({ decision: warning }), config: makeConfig() });
  const context = makeContext({ hasUI: true });
  context.mode = "rpc";
  let prompt;
  context.ui.confirm = async (_, message) => { prompt = message; return true; };
  const check = approvedPi.handlers.get("tool_call")[0];
  await check(bashEvent("one\n\x1b[31mtwo"), context);
  assert.match(prompt, /Directory: "\/work\/project"/);
  assert.ok(prompt.includes('"one\\n\\u001b[31mtwo"'));
  assert.match(prompt, /Reason: review\nthis operation/);
  assert.match(prompt, /Details: Check <path>/);
  assert.match(prompt, /Safer alternative: Preview it/);
  assert.doesNotMatch(prompt, /\x1b|\[bold\]/);
  context.mode = "tui";
  prompt = undefined;
  const unavailable = await check(bashEvent("risky"), context);
  assert.equal(unavailable.block, true);
  assert.match(unavailable.reason, /dialog failed/);
  assert.equal(prompt, undefined);

  context.mode = "rpc";
  context.ui.confirm = async () => false;
  const rejected = await check(bashEvent("risky"), context);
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

test("text health always explains the failure policy", async t => {
  process.env.PI_MONO_FOOTER = "text";
  t.after(() => { delete process.env.PI_MONO_FOOTER; });
  for (const [onError, label] of [["allow", "fail-open"], ["block", "blocking"]]) {
    const pi = makePi();
    const ctx = makeContext({ hasUI: true });
    piDcg(pi, { client: makeClient({ error: new Error("offline") }), config: makeConfig({ onError }) });
    const result = await pi.handlers.get("tool_call")[0](bashEvent(), ctx);
    assert.equal(!!result?.block, onError === "block");
    assert.equal(ctx.statuses.at(-1).value, `DCG: unavailable ${label}`);
  }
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
