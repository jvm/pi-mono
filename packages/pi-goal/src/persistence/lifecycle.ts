import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalState } from "../types.js";
import { codexRequest } from "./backends/codex.js";
import { OpenAIWindow, StreamOutput } from "./backends/openai.js";
import { marker, restore, toolResults } from "./checkpoints.js";
import { labels, record, resolveBackend, withoutEffort, type Backend } from "./resolver.js";

export function registerPersistence(pi: ExtensionAPI, current: () => GoalState | null) {
  let turn: ExtensionContext | undefined;
  let window: OpenAIWindow | undefined;
  let awaitingOutput: StreamOutput | undefined;
  let key = "";
  let used = false;
  let exhausted = false;
  let fallback = "";
  let deadline: string | undefined;
  let activeRequest: Backend = "client";

  function release() {
    window = undefined;
    awaitingOutput = undefined;
    activeRequest = "client";
  }

  function reset() {
    release();
    turn = undefined;
    key = "";
    exhausted = false;
    used = false;
    fallback = "";
    deadline = undefined;
  }

  function select(ctx: ExtensionContext): Backend {
    const goal = current();
    if (!goal?.deadline) {
      key = "";
      release();
      return "client";
    }
    const backend = resolveBackend(ctx);
    const next = JSON.stringify([ctx.sessionManager.getSessionId(), goal.goalId, goal.deadline, backend]);
    if (key !== next) {
      release();
      key = next;
      deadline = goal.deadline;
      fallback = "";
      ({ used, exhausted, window } = restore(ctx.sessionManager.getBranch(), goal));
    }
    if (goal.status !== "active" || exhausted || (backend === "openai" && used && !window)) return "client";
    return fallback ? "client" : backend;
  }

  function status(ctx: ExtensionContext) {
    const goal = current();
    const backend = select(ctx);
    if (!goal?.deadline || goal.status !== "active") return;
    if (backend !== "client") return labels[backend];
    return `Client (${fallback || (used ? "OpenAI window ended or unavailable" : "no verified provider mode")})`;
  }

  function reachedCutoff() {
    return exhausted || (window?.cutoff !== undefined && !window.pendingRenewal && window.cutoff <= Date.now());
  }

  function expired(ctx: ExtensionContext) {
    const goal = current();
    if (!goal?.deadline) return false;
    select(ctx);
    return reachedCutoff();
  }

  function close(expired = false) {
    if (window) pi.appendEntry(marker, { goalId: current()?.goalId, deadline, kind: expired ? "expired" : "closed" });
    exhausted ||= expired;
    release();
  }

  function downgrade(ctx: ExtensionContext, reason: string) {
    close();
    fallback = reason;
    ctx.ui.notify(`Persistent goal: Client (${reason}). Wall deadline unchanged.`, "warning");
  }

  pi.on("turn_start", (_event, ctx) => { turn = ctx; });

  // Synchronous, optional query. No prompt, response, credential or goal data.
  const unsubscribe = pi.events?.on("pi-goal:persistence-query:v1", query => {
    if (!turn || !record(query) || typeof query.reply !== "function" ||
      query.sessionId !== turn.sessionManager.getSessionId() || query.model !== turn.model?.id ||
      query.provider !== turn.model?.provider) return;
    if (turn.signal?.aborted || turn.hasPendingMessages()) return;
    const backend = select(turn);
    if (backend !== "client" && deadline && Date.parse(deadline) > Date.now() && !reachedCutoff()) query.reply(backend);
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    const goal = current();
    if (!turn || !goal?.deadline || goal.status !== "active" || Date.parse(goal.deadline) <= Date.now() ||
      turn.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId() ||
      ctx.signal?.aborted || ctx.hasPendingMessages() || !record(payload) || payload.model !== ctx.model?.id ||
      !Array.isArray(payload.input) || !payload.input.every(record)) return;
    const backend = select(ctx);
    if (reachedCutoff()) return;
    if (window && backend !== "openai") close();
    if (backend === "client") return;
    const input = payload.input;
    if (payload.previous_response_id != null || payload.conversation != null || payload.truncation != null ||
      payload.context_management != null || payload.store === true || payload.service_tier === "fast" ||
      payload.service_tier === "priority" || (record(payload.reasoning) && payload.reasoning.experimental != null) ||
      withoutEffort(input).some(i => i.type === "configuration_update" || i.type === "reasoning_deadline")) {
      return downgrade(ctx, "incompatible request settings");
    }
    if (backend === "codex") {
      activeRequest = backend;
      return codexRequest(payload, input, goal.deadline);
    }
    if (awaitingOutput) return downgrade(ctx, "previous response incomplete");
    if (!window) {
      pi.appendEntry(marker, { goalId: goal.goalId, deadline, kind: "start" });
      used = true;
      window = new OpenAIWindow();
      ctx.ui.notify("Persistent goal: OpenAI reasoning enabled. Token costs may increase.", "info");
    }
    const request = window.request(payload, input, window.length ? toolResults(ctx.sessionManager.getBranch()) : undefined);
    if (!request) return downgrade(ctx, "cannot safely replay provider history");
    if (window.pendingRenewal) pi.appendEntry(marker, { goalId: goal.goalId, deadline, kind: "sent" });
    awaitingOutput = new StreamOutput();
    activeRequest = backend;
    return request;
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!window || !awaitingOutput || event.provider !== "openai" || event.api !== "openai-responses" ||
      event.model !== "gpt-6.3-astra" || !record(event.data)) return;
    const { type, response } = event.data;
    if (type === "response.output_item.done") {
      awaitingOutput.add(event.data.output_index, event.data.item);
      return;
    }
    if (!record(response)) return;
    if (type === "response.incomplete" && record(response.incomplete_details) &&
      response.incomplete_details.reason === "reasoning_deadline_exceeded") return close(true);
    if (type !== "response.completed") return;
    const output = awaitingOutput.finish(response.output);
    awaitingOutput = undefined;
    if (Array.isArray(output) && output.some(i => record(i) && i.type === "reasoning_deadline" &&
      typeof i.deadline === "string" && Date.parse(i.deadline) <= Date.now())) return close(true);
    if (response.status === "completed" && window.capture(output)) {
      pi.appendEntry(marker, { goalId: current()?.goalId, deadline, kind: "step", index: window.length, items: window.latest });
    } else if (Array.isArray(output) && output.some(i =>
      record(i) && (i.type === "function_call" || i.type === "custom_tool_call"))) {
      downgrade(ctx, "incomplete or incompatible provider history");
    } else {
      close();
      if (current()?.status === "active") {
        ctx.ui.notify("OpenAI reasoning window closed. Any further goal turns use Client persistence until renewal.", "info");
      }
    }
  });

  return {
    status,
    renew(ctx: ExtensionContext, goalId: string, nextDeadline: string) {
      if (!window || awaitingOutput || resolveBackend(ctx) !== "openai" || !window.renew()) return;
      pi.appendEntry(marker, { goalId, deadline: nextDeadline, kind: "renew", previousDeadline: deadline });
      deadline = nextDeadline;
      key = JSON.stringify([ctx.sessionManager.getSessionId(), goalId, deadline, "openai"]);
    },
    failure(ctx: ExtensionContext, status: number | undefined, message: string) {
      if (activeRequest === "client") return;
      if (activeRequest === "openai" && /reasoning_deadline_exceeded/.test(message)) return close(true);
      if (status === 400 && /unsupported tool type: clock|unsupported.*reasoning\.experimental|unsupported.*effort.*disabled/i.test(message)) {
        downgrade(ctx, "provider rejected persistent mode");
      }
    },
    expired,
    reset,
    shutdown() { reset(); unsubscribe?.(); },
    endTurn() { turn = undefined; activeRequest = "client"; },
    endRun() {
      turn = undefined;
      activeRequest = "client";
      // After an abort or transport failure only the last *completed*
      // checkpoint may be used. An attempted first activation is spent.
      if (awaitingOutput) reset();
    },
  };
}
