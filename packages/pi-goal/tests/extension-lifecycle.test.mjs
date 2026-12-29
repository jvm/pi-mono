import test from "node:test";
import assert from "node:assert/strict";

process.env.CI = "1";
delete process.env.PI_MONO_FOOTER;

const { default: piGoal } = await import("../extensions/index.ts");

function makePi() {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const renderers = new Map();
  const entries = [];
  const messages = [];
  return {
    handlers,
    commands,
    tools,
    renderers,
    entries,
    messages,
    on: (event, handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerCommand: (name, options) => commands.set(name, options),
    registerTool: (tool) => tools.set(tool.name, tool),
    registerMessageRenderer: (type, renderer) => renderers.set(type, renderer),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, id: `e${entries.length}`, timestamp: data?.at ?? new Date().toISOString(), data }),
    sendMessage: (message, options) => messages.push({ message, options }),
  };
}

function makeCtx(branch = []) {
  return {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => branch, getSessionId: () => "fixture", getLeafId: () => branch.at(-1)?.id ?? null },
    ui: {
      notifications: [],
      statuses: new Map(),
      widgets: new Map(),
      notify(message, type = "info") { this.notifications.push({ message, type }); },
      setStatus(key, value) { this.statuses.set(key, value); },
      setWidget(key, value) { this.widgets.set(key, value); },
    },
  };
}

async function openaiGoal() {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx(pi.entries);
  ctx.model = { id: "gpt-6.3-astra", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
  ctx.modelRegistry = { getProviderAuthStatus: () => ({ configured: true, source: "stored" }), isUsingOAuth: () => false };
  const command = args => pi.commands.get("goal").handler(args, ctx);
  const emit = (event, data = {}) => pi.handlers.get(event)[0](data, ctx);
  const request = async (input = [], options = {}) => {
    await emit("turn_start");
    return emit("before_provider_request", { payload: { model: ctx.model.id, input, ...options } });
  };
  await command("--persistent --time 15m test");
  assert.ok((await request()).reasoning.experimental);
  assert.match(ctx.ui.widgets.get("pi-goal").join(" "), /OpenAI/);
  const stream = data => emit("provider_stream_event", { ...ctx.model, model: ctx.model.id, data });
  return { pi, ctx, command, emit, request, stream };
}

test("stream-only replay uses contiguous completed references, not arrival order or private payloads", async () => {
  const timing = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 60000).toISOString() };
  const call = { type: "function_call", id: "fc_a", call_id: "call_a" };
  for (const indexes of [[1, 0], [0, 1, 1], [0, 2], [0, 1, 1024]]) {
    const { pi, emit, stream } = await openaiGoal();
    await stream({ type: "response.output_item.added", output_index: 0, item: call });
    for (const index of indexes) {
      await stream({ type: "response.output_item.done", output_index: index,
        item: index === 0 ? timing : { ...call, arguments: "private-fixture" } });
    }
    assert.equal(pi.entries.at(-1).data.kind, "start");
    await stream({ type: "response.completed", response: { status: "completed", output: [] } });
    const entry = pi.entries.at(-1).data;
    if (indexes[0] === 1) assert.deepEqual(entry.items, [timing, call]);
    else assert.equal(entry.kind, "closed");
    await emit("session_shutdown");
  }
});

test("missing output anchors never restart an OpenAI window on pause, reload or compaction", async () => {
  const { pi, command, emit, request, stream } = await openaiGoal();
  await stream({ type: "response.completed", response: { status: "completed", output: [
    { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 86400000).toISOString() },
    { type: "reasoning", id: "rs_1", encrypted_content: "private-fixture" },
    { type: "function_call", call_id: "call_1" },
  ] } });
  assert.doesNotMatch(JSON.stringify(pi.entries), /private-fixture/);
  await command("pause");
  await command("resume");
  for (const boundary of ["session_start", "session_tree", "session_compact"]) {
    await emit(boundary);
    assert.equal(await request(), undefined);
  }
  await command("status");
  assert.match(pi.messages.at(-1).message.content, /Client .*window/);
  await command("renew 10m");
  assert.ok((await request()).reasoning.experimental);
  await stream({ type: "response.incomplete", response: { incomplete_details: { reason: "reasoning_deadline_exceeded" } } });
  await emit("turn_end");
  await command("status");
  assert.equal(pi.messages.at(-1).message.details.goal.status, "paused");
  await emit("session_start");
  await command("resume");
  await command("status");
  assert.equal(pi.messages.at(-1).message.details.goal.status, "paused", "reload cannot clear provider expiry");
  await command("renew 5m");
  await command("resume");
  assert.ok((await request()).reasoning.experimental);
  await emit("session_shutdown");
});

test("earlier hosted cutoff interrupts sleep; only explicit renewal updates a recovered tool loop", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const { pi, ctx, command, emit, request, stream } = await openaiGoal();
  const cutoff = { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 500).toISOString() };
  const call = { type: "function_call", id: "fc_a", call_id: "call_a" };
  const result = { type: "function_call_output", call_id: call.call_id, output: "done" };
  const complete = output => stream({ type: "response.completed", response: { status: "completed", output } });
  await complete([cutoff, call]);
  const wait = pi.tools.get("goal_sleep").execute("x", { duration_ms: 5000 }, undefined, undefined, ctx);
  t.mock.timers.tick(500);
  assert.equal((await wait).details.reason, "deadline");
  pi.entries.push({ type: "message", message: { role: "toolResult", toolCallId: "call_a|fc_a" } });
  await emit("session_start");
  await command("status");
  assert.equal(pi.messages.at(-1).message.details.goal.status, "paused");
  await command("renew 1h");
  await emit("session_start");
  await command("resume");
  const input = [call, result];
  const next = await request(input);
  assert.deepEqual(next.input.map(i => i.type), ["reasoning_deadline", "function_call", "function_call_output", "configuration_update"]);
  const updated = { ...cutoff, reason: "updated", deadline: new Date(Date.now() + 86400000).toISOString() };
  const again = { ...call, id: "fc_b", call_id: "call_b" };
  await complete([updated, again]);
  pi.entries.push({ type: "message", message: { role: "toolResult", toolCallId: "call_b|fc_b" } });
  await command("pause");
  await emit("session_start");
  await command("resume");
  const replay = await request([...input, again, { ...result, call_id: "call_b" }]);
  assert.deepEqual(replay.input.slice(0, 5), [...next.input, updated]);
  assert.equal(replay.input.filter(i => i.type === "configuration_update").length, 1);
  await complete([{ type: "message", id: "msg_done", role: "assistant", phase: "final_answer" }]);
  await emit("session_start");
  assert.equal(await request(input), undefined, "a final answer permanently closes that window");
  await emit("session_shutdown");
});

test("a synthetic result cannot stand in for an unsaved tool result", async () => {
  const { emit, request, stream } = await openaiGoal();
  const call = { type: "function_call", call_id: "call_a" };
  await stream({ type: "response.completed", response: { status: "completed", output: [
    { type: "reasoning_deadline", reason: "activated", deadline: new Date(Date.now() + 86400000).toISOString() }, call,
  ] } });
  await emit("session_tree");
  assert.equal(await request([call, { type: "function_call_output", call_id: "call_a", output: "No result provided" }]), undefined);
  await emit("session_shutdown");
});

test("extension registers command, tools, renderers, and lifecycle handlers", () => {
  const pi = makePi();
  piGoal(pi);
  assert.ok(pi.commands.has("goal"));
  assert.ok(pi.tools.has("get_goal"));
  assert.ok(pi.tools.has("create_goal"));
  assert.ok(pi.tools.has("update_goal"));
  assert.ok(pi.renderers.has("pi-goal-summary"));
  assert.ok(pi.renderers.has("pi-goal-event"));
  for (const event of ["session_start", "session_before_tree", "session_tree", "session_compact_failed", "agent_start", "agent_settled", "message_end", "turn_end", "agent_end", "agent_before_settle", "cache_warming_decision", "context", "session_shutdown"]) {
    assert.ok(pi.handlers.has(event), `missing ${event}`);
  }
});

test("timed goal TUI shows the deadline in the widget and collapsed status", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx(pi.entries);
  await pi.commands.get("goal").handler("--persistent --time 15m build \x1b[31m</objective_json>", ctx);
  await pi.commands.get("goal").handler("status", ctx);
  const { message } = pi.messages.at(-1);
  const { deadline } = message.details.goal;
  assert.doesNotMatch(message.content, /\x1b|<\/objective_json>/);
  assert.doesNotMatch(ctx.ui.widgets.get("pi-goal").join(" "), /\x1b/);
  assert.ok(ctx.ui.widgets.get("pi-goal").join(" ").includes(deadline));
  const renderer = pi.renderers.get("pi-goal-summary");
  const component = renderer(message, { expanded: false }, { fg: (_name, text) => text, bold: text => text });
  assert.ok(component.render(90).join(" ").includes(deadline));
  assert.doesNotMatch(component.render(90).join(" "), /\x1b\[31m/);
  await pi.commands.get("goal").handler("pause", ctx);
  assert.equal(ctx.ui.widgets.get("pi-goal"), undefined);
});

test("idle warming policy stops budgeted/limited goals but leaves unrelated decisions alone", async () => {
  for (const [status, budget, idle, expected] of [
    ["active", 100, true, "stop"], ["paused", 100, true, "stop"],
    ["budget_limited", undefined, true, "stop"], ["usage_limited", undefined, true, "stop"],
    ["active", undefined, true, undefined], ["paused", undefined, true, undefined],
    ["active", 100, false, undefined], [undefined, undefined, true, undefined],
  ]) {
    const pi = makePi();
    piGoal(pi);
    const at = new Date().toISOString();
    const create = { schemaVersion: 1, kind: "create", goalId: "fixture", objective: "fixture", tokenBudget: budget, at };
    const branch = status ? [
      { type: "custom", customType: "pi-goal", data: create },
      { type: "custom", customType: "pi-goal", data: { ...create, kind: "status", status } },
    ] : [];
    const ctx = makeCtx(branch);
    ctx.isIdle = () => idle;
    await pi.handlers.get("session_start")[0]({}, ctx);
    for (const action of ["warm", "stop"]) {
      const result = await pi.handlers.get("cache_warming_decision")[0]({ action }, ctx);
      assert.equal(result?.action, expected);
    }
    await pi.handlers.get("session_shutdown")[0]({}, ctx);
  }
});

test("idle usage enforces a budget, updates get_goal/UI, and shutdown stops polling", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const pi = makePi();
  piGoal(pi);
  const at = new Date().toISOString();
  const branch = [{ type: "custom", customType: "pi-goal", id: "create", timestamp: at,
    data: { schemaVersion: 1, kind: "create", goalId: "fixture", objective: "fixture", tokenBudget: 100, at } }];
  const ctx = makeCtx(branch);
  ctx.sessionManager.getLeafId = () => branch.at(-1).id;
  await pi.handlers.get("session_start")[0]({}, ctx);
  branch.push({ type: "usage", id: "warming", timestamp: at, usage: { totalTokens: 500 } });
  t.mock.timers.tick(1000);
  const result = await pi.tools.get("get_goal").execute("", {}, undefined, undefined, ctx);
  assert.equal(result.details.goal.tokensUsed, 500);
  assert.equal(result.details.goal.remainingTokens, 0);
  assert.equal(result.details.goal.status, "budget_limited");
  assert.equal(ctx.ui.statuses.get("pi-goal"), "\u{f08c9} \u{f0199} 500/100");
  assert.equal(pi.messages.at(-1).options.triggerTurn, false);
  await pi.handlers.get("session_shutdown")[0]({}, ctx);
  const count = pi.entries.length;
  branch.push({ type: "usage", id: "after-shutdown", timestamp: at, usage: { totalTokens: 200 } });
  t.mock.timers.tick(2000);
  assert.equal(pi.entries.length, count);
});

test("get_goal and before-settle account newly finalized non-message usage", async () => {
  for (const boundary of ["get_goal", "agent_before_settle"]) {
    const pi = makePi();
    piGoal(pi);
    const ctx = makeCtx();
    await pi.commands.get("goal").handler("--budget 100 fixture", ctx);
    ctx.sessionManager.getBranch = () => [
      { type: "usage", id: "metered", timestamp: new Date().toISOString(), usage: { totalTokens: 500 } },
    ];
    if (boundary === "get_goal") await pi.tools.get(boundary).execute("", {}, undefined, undefined, ctx);
    else await pi.handlers.get(boundary)[0]({}, ctx);
    assert.equal(pi.entries.at(-1).data.status, "budget_limited");
    await pi.handlers.get("session_shutdown")[0]({}, ctx);
  }
});

test("scheduled continuation rechecks newly persisted usage before sending a prompt", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx(pi.entries);
  await pi.commands.get("goal").handler("--budget 100 fixture", ctx);
  pi.entries.push({ type: "usage", id: "metered", timestamp: new Date().toISOString(), usage: { totalTokens: 500 } });
  t.mock.timers.tick(1);
  assert.equal(pi.entries.at(-1).data.status, "budget_limited");
  assert.ok(!pi.messages.some(({ message }) => message.customType === "pi-goal-context"));
  await pi.handlers.get("session_shutdown")[0]({}, ctx);
});

test("timed reminders do not reinsert oversized historical objectives", async () => {
  const pi = makePi();
  piGoal(pi);
  const create = { schemaVersion: 1, kind: "create", goalId: "g1", objective: "x".repeat(4001),
    meta: { deadline: new Date(Date.now() + 60000).toISOString() }, at: new Date().toISOString() };
  const ctx = makeCtx([{ type: "custom", customType: "pi-goal", id: "c1", timestamp: create.at, data: create }]);
  await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, ctx);
  const result = await pi.handlers.get("context")[0]({ type: "context", messages: [] }, ctx);
  assert.deepEqual(result.messages, []);
});

test("session_start reconstructs branch goal and context handler prunes stale contexts", async () => {
  const pi = makePi();
  piGoal(pi);
  const create = { schemaVersion: 1, kind: "create", goalId: "g1", objective: "ship", at: new Date().toISOString() };
  const branch = [{ type: "custom", customType: "pi-goal", id: "c1", timestamp: create.at, data: create }];
  const ctx = makeCtx(branch);
  await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, ctx);
  assert.equal(ctx.ui.statuses.get("pi-goal"), "\u{f08c9} \u{f040a}");

  const contextEvent = {
    type: "context",
    messages: [
      { role: "custom", customType: "pi-goal-context", details: { goalId: "g1", n: 1 } },
      { role: "user", content: "hi" },
      { role: "custom", customType: "pi-goal-context", details: { goalId: "g1", n: 2 } },
    ],
  };
  const result = await pi.handlers.get("context")[0](contextEvent, ctx);
  assert.deepEqual(result.messages.map((m) => m.role), ["user", "custom"]);
  assert.equal(result.messages[1].details.n, 2);
});

// Pi decides about auto-retry after message_end; pi-goal acts at settlement.
const failedSettle = { type: "agent_before_settle", outcome: "error", entries: [], context: { pendingMessages: [], canContinue: false } };
const rateLimited = { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "Too many requests" } };

test("provider 429 transitions active goal to usage_limited once the run settles", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("ship", ctx);
  await pi.handlers.get("after_provider_response")[0]({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.handlers.get("message_end")[0](rateLimited, ctx);
  assert.equal(pi.entries.at(-1).data.status, undefined, "no pause while Pi may still retry");
  await pi.handlers.get("agent_before_settle")[0](failedSettle, ctx);
  assert.equal(pi.entries.at(-1).data.status, "usage_limited");
  assert.equal(ctx.ui.statuses.get("pi-goal"), "\u{f08c9} \u{f051f}");
});

test("provider 429 appends a notice without requesting another turn", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("ship", ctx);
  await pi.handlers.get("after_provider_response")[0]({ type: "after_provider_response", status: 429, headers: {} }, ctx);
  await pi.handlers.get("message_end")[0](rateLimited, ctx);
  await pi.handlers.get("agent_before_settle")[0](failedSettle, ctx);
  const sent = pi.messages.at(-1).message;
  assert.match(sent.content, /provider_limit/);
  assert.equal(sent.display, true);
  assert.equal(sent.details.kind, "provider_limit");
  assert.equal(pi.messages.at(-1).options.triggerTurn, false);
});

test("assistant usage-limit error transitions active goal to usage_limited", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("ship", ctx);
  await pi.handlers.get("message_end")[0]({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: '429 {"error":{"type":"GoUsageLimitError","message":"5-hour usage limit reached. Resets in 3hr 9min."}}' } }, ctx);
  await pi.handlers.get("agent_before_settle")[0](failedSettle, ctx);
  assert.equal(pi.entries.at(-1).data.status, "usage_limited");
  assert.match(ctx.ui.notifications.at(-1).message, /resets in 3hr 9min/);
});

test("repeated failed runs pause active goal without claiming a usage limit", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("ship", ctx);
  for (let run = 0; run < 3; run++) {
    await pi.handlers.get("message_end")[0]({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "terminated" } }, ctx);
    await pi.handlers.get("agent_before_settle")[0](failedSettle, ctx);
  }
  assert.equal(pi.entries.at(-1).data.status, "paused");
});

test("session_shutdown persists active elapsed time and clears UI", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("ship", ctx);
  await pi.handlers.get("session_shutdown")[0]({ type: "session_shutdown", reason: "quit" }, ctx);
  assert.equal(pi.entries.at(-1).data.kind, "status");
  assert.equal(pi.entries.at(-1).data.status, "active");
  assert.equal(ctx.ui.statuses.get("pi-goal"), undefined);
  assert.equal(ctx.ui.widgets.get("pi-goal"), undefined);
});

test("budget exceeded transitions active goal to budget_limited and notifies the agent", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("--budget 100 ship feature", ctx);
  const beforeNotify = pi.messages.length;
  const branch = [
    { type: "message", id: "a1", timestamp: new Date().toISOString(), message: { role: "assistant", usage: { totalTokens: 250 } } },
  ];
  ctx.sessionManager.getBranch = () => branch;
  await pi.handlers.get("message_end")[0]({ type: "message_end", message: { role: "assistant", usage: { totalTokens: 250 } } }, ctx);
  assert.equal(pi.entries.at(-1).data.status, "budget_limited");
  assert.match(ctx.ui.notifications.at(-1).message, /budget reached/i);
  assert.equal(pi.messages.length, beforeNotify + 1, "agent should receive a wrap-up message on budget overflow");
  const sent = pi.messages.at(-1).message;
  assert.equal(sent.display, true);
  assert.match(sent.content, /budget_exceeded/);
  assert.match(sent.content, /100/);
  assert.match(sent.content, /250/);
  assert.match(sent.content, /update_goal/);
  assert.equal(sent.details.kind, "budget_exceeded");
  assert.equal(sent.details.tokensUsed, 250);
  assert.equal(sent.details.tokenBudget, 100);
  assert.equal(pi.messages.at(-1).options.triggerTurn, false, "exhausting a budget must not buy a notification turn");
  assert.equal(ctx.ui.statuses.get("pi-goal"), "\u{f08c9} \u{f0199} 250/100");
});

test("budget exceeded at turn_end and agent_end also notifies the agent", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("--budget 50 ship feature", ctx);
  const beforeNotify = pi.messages.length;
  const branch = [
    { type: "message", id: "a1", timestamp: new Date().toISOString(), message: { role: "assistant", usage: { totalTokens: 200 } } },
  ];
  ctx.sessionManager.getBranch = () => branch;
  await pi.handlers.get("turn_end")[0]({ type: "turn_end" }, ctx);
  assert.equal(pi.entries.at(-1).data.status, "budget_limited");
  assert.equal(pi.messages.length, beforeNotify + 1, "agent should receive exactly one wrap-up message");
  assert.match(pi.messages.at(-1).message.content, /budget_exceeded/);
  // Subsequent turn_end calls must not stack up additional wrap-up messages
  // because the goal is no longer active.
  await pi.handlers.get("turn_end")[0]({ type: "turn_end" }, ctx);
  assert.equal(pi.messages.length, beforeNotify + 1, "subsequent turn_end events must not re-notify the agent");
});

test("budget overflow notification is not sent when no assistant usage has been accounted", async () => {
  const pi = makePi();
  piGoal(pi);
  const ctx = makeCtx();
  await pi.commands.get("goal").handler("--budget 100 ship feature", ctx);
  const beforeNotify = pi.messages.length;
  // No assistant entries after the goal, so the budget cannot be exceeded
  // by any new accounting run.
  await pi.handlers.get("message_end")[0]({ type: "message_end", message: { role: "user", content: "ok" } }, ctx);
  assert.equal(pi.messages.length, beforeNotify, "agent should not be notified when the budget is not exceeded");
  assert.equal(pi.entries.find((e) => e.data.kind === "status" && e.data.status === "budget_limited"), undefined);
});
