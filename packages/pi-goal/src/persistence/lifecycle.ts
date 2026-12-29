import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalState } from "../types.js";
import { codexRequest } from "./backends/codex.js";
import { OpenAIWindow } from "./backends/openai.js";
import { labels, record, resolveBackend, withoutEffort, type Backend } from "./resolver.js";

const marker = "pi-goal-openai-window";

export function registerPersistence(pi: ExtensionAPI, current: () => GoalState | null) {
  let turn: ExtensionContext | undefined;
  let window: OpenAIWindow | undefined;
  let awaitingOutput = false;
  let key = "";
  let used = false;
  let exhausted = false;
  let fallback = "";
  let route = "";
  let activeRequest: Backend = "client";

  function release() {
    window = undefined;
    awaitingOutput = false;
    activeRequest = "client";
  }

  function reset() {
    release();
    turn = undefined;
    key = "";
    exhausted = false;
    used = false;
    fallback = "";
  }

  function select(ctx: ExtensionContext): Backend {
    const goal = current();
    if (!goal?.deadline || goal.status !== "active") {
      release();
      return "client";
    }
    const next = JSON.stringify([ctx.sessionManager.getSessionId(), goal.goalId, goal.deadline]);
    if (key !== next) {
      release();
      key = next;
      fallback = "";
      exhausted = false;
      used = ctx.sessionManager.getBranch().some(e => e.type === "custom" && e.customType === marker &&
        record(e.data) && e.data.goalId === goal.goalId && e.data.deadline === goal.deadline);
    }
    const backend = resolveBackend(ctx);
    const nextRoute = `${ctx.model?.provider}/${backend}`;
    if (nextRoute !== route) {
      release();
      route = nextRoute;
      fallback = "";
    }
    if (backend === "openai" && used && !window) return "client";
    return fallback ? "client" : backend;
  }

  function status(ctx: ExtensionContext) {
    const goal = current();
    if (!goal?.deadline || goal.status !== "active") {
      release();
      return;
    }
    const backend = select(ctx);
    if (backend !== "client") return labels[backend];
    return `Client (${fallback || (used ? "OpenAI window ended or unavailable" : "no verified provider mode")})`;
  }

  function downgrade(ctx: ExtensionContext, reason: string) {
    release();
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
    if (backend !== "client") query.reply(backend);
  });

  pi.on("before_provider_request", ({ payload }, ctx) => {
    const goal = current();
    if (!turn || !goal?.deadline || goal.status !== "active" || Date.parse(goal.deadline) <= Date.now() ||
      turn.sessionManager.getSessionId() !== ctx.sessionManager.getSessionId() ||
      ctx.signal?.aborted || ctx.hasPendingMessages() || !record(payload) || payload.model !== ctx.model?.id ||
      !Array.isArray(payload.input) || !payload.input.every(record)) return;
    const backend = select(ctx);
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
      // Persist only the fact that a window was attempted. Never serialize
      // provider output or silently allocate a second window on branch reload.
      pi.appendEntry(marker, { goalId: goal.goalId, deadline: goal.deadline });
      used = true;
      window = new OpenAIWindow();
      ctx.ui.notify("Persistent goal: OpenAI reasoning enabled. Token costs may increase.", "info");
    }
    const request = window.request(payload, input);
    if (!request) return downgrade(ctx, "cannot safely replay provider history");
    awaitingOutput = true;
    activeRequest = backend;
    return request;
  });

  pi.on("provider_stream_event", (event, ctx) => {
    if (!window || !awaitingOutput || event.provider !== "openai" || event.api !== "openai-responses" ||
      event.model !== "gpt-6.3-astra" || !record(event.data)) return;
    const { type, response } = event.data;
    if (!record(response)) return;
    if (type === "response.incomplete" && record(response.incomplete_details) &&
      response.incomplete_details.reason === "reasoning_deadline_exceeded") exhausted = true;
    if (type !== "response.completed") return;
    awaitingOutput = false;
    if (Array.isArray(response.output) && response.output.some(i => record(i) && i.type === "reasoning_deadline" &&
      typeof i.deadline === "string" && Date.parse(i.deadline) <= Date.now())) exhausted = true;
    if (response.status !== "completed" || !window.capture(response.output)) {
      if (Array.isArray(response.output) && response.output.some(i =>
        record(i) && (i.type === "function_call" || i.type === "custom_tool_call"))) {
        downgrade(ctx, "incomplete or incompatible provider history");
      } else {
        release();
        if (current()?.status === "active" && !exhausted) {
          ctx.ui.notify("OpenAI reasoning window closed. Any further goal turns use Client persistence until renewal.", "info");
        }
      }
    }
  });

  return {
    status,
    renew(ctx: ExtensionContext, goalId: string, deadline: string) {
      if (!window || awaitingOutput || !window.renew()) return;
      pi.appendEntry(marker, { goalId, deadline });
      key = JSON.stringify([ctx.sessionManager.getSessionId(), goalId, deadline]);
    },
    failure(ctx: ExtensionContext, status: number | undefined, message: string) {
      if (activeRequest === "client") return;
      if (activeRequest === "openai" && /reasoning_deadline_exceeded/.test(message)) exhausted = true;
      if (status === 400 && /unsupported tool type: clock|unsupported.*reasoning\.experimental|unsupported.*effort.*disabled/i.test(message)) {
        downgrade(ctx, "provider rejected persistent mode");
      }
    },
    expired: () => exhausted || (!!window?.cutoff && window.cutoff <= Date.now()),
    reset,
    shutdown() { reset(); unsubscribe?.(); },
    endTurn() { turn = undefined; activeRequest = "client"; },
    endRun() { turn = undefined; release(); },
  };
}
