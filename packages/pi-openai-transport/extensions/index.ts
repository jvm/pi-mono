import { lazyStream, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { activeSession, allowsEarlyInput, observeProvider, observeSteering, supportedHost, type Queue } from "../src/host.js";
import { reportInstallTelemetry } from "../src/install-telemetry.js";
import { record, route } from "../src/protocol.js";
import { proxySettings, SocketError, type Dial } from "../src/socket.js";
import { Transport } from "../src/transport.js";

export default function openaiTransport(pi: ExtensionAPI): void {
  reportInstallTelemetry();
  registerTransport(pi);
}

export function registerTransport(pi: ExtensionAPI, dial?: Dial): Transport {
  const transport = new Transport(dial);
  let session: AgentSession | undefined;
  let queue: Queue | undefined;
  let stopProvider: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let cleanup: (() => void) | undefined;
  let preparing = false;
  let enabled = true;
  let steering = true;
  let warmup: "auto" | "manual" | "off" = "auto";
  let serverWarmup = true;
  let multiplex = true;
  let generation = 0;

  function interrupt(ctx: ExtensionContext, signal: AbortSignal) {
    if (session?.agent.signal !== signal || signal.aborted) return;
    transport.status = "delivery uncertain";
    void session.abort();
    if (ctx.hasUI) ctx.ui.notify("OpenAI delivery uncertain. Check the last response and queue before resuming.", "warning");
  }

  function invalidate(_event: unknown, ctx: ExtensionContext) {
    generation++;
    // Dropping a linked successor and letting Pi start a fresh turn would
    // silently resubmit input that the server already owns.
    if (transport.pending && ctx.signal) interrupt(ctx, ctx.signal);
    transport.close();
  }

  pi.registerFlag("openai-transport", {
    type: "string", description: "OpenAI transport: auto (default), socket (no live steering), or off",
  });
  pi.registerFlag("openai-transport-warmup", {
    type: "string", description: "Prepare OpenAI TLS connections: auto (default), manual, or off",
  });
  pi.registerFlag("openai-transport-server-warmup", {
    type: "string", description: "Prepare lost OpenAI context during tool execution: auto (default) or off",
  });
  pi.registerFlag("openai-transport-multiplex", {
    type: "string", description: "Share compatible concurrent OpenAI API-key requests: auto (default) or off",
  });

  function finish() {
    preparing = false;
    stopProvider?.();
    stopProvider = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    queue?.stop();
    queue = undefined;
    session = undefined;
    transport.endRun();
  }

  function reset() {
    generation++;
    finish();
    transport.reset();
    cleanup?.();
    cleanup = undefined;
  }

  function watchSession(id: string) {
    cleanup ??= registerSessionResourceCleanup(sessionId => {
      if (sessionId === undefined || sessionId === id) reset();
    });
  }

  async function warm(ctx: ExtensionContext, current: number) {
    const model = ctx.model;
    const provider = route(model);
    if (!supportedHost || !enabled || !model || !provider || !transport.available || !ctx.isIdle() ||
        pi.getSettings().transport === "sse" || ctx.modelRegistry.getRegisteredNativeProvider(provider) ||
        ctx.modelRegistry.getRegisteredProviderConfig(provider)?.streamSimple) return false;
    const id = ctx.sessionManager.getSessionId();
    watchSession(id);
    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (current !== generation || !auth.ok || !auth.apiKey || (auth.baseUrl ?? model.baseUrl) !== model.baseUrl ||
          proxySettings({ ...process.env, ...auth.env }) !== undefined || !ctx.isIdle() ||
          ctx.sessionManager.getSessionId() !== id || route(ctx.model) !== provider || ctx.model?.id !== model.id ||
          pi.getSettings().transport === "sse") return false;
      transport.warm(provider, model.id, id, auth.apiKey);
      return true;
    } catch { return false; }
  }

  function canSteer(ctx: ExtensionContext) {
    return !!session && !!queue && steering && !ctx.signal?.aborted &&
      session.agent.signal === ctx.signal && /^gpt-6(?:[.-]|$)/.test(ctx.model?.id ?? "") &&
      allowsEarlyInput(pi, session);
  }

  const stopQuery = pi.events.on("pi-openai-transport:steering-query:v1", value => {
    if (!preparing || !session || !record(value) || typeof value.reply !== "function" ||
        value.sessionId !== session.sessionManager.getSessionId() ||
        value.provider !== session.model?.provider || value.model !== session.model?.id) return;
    value.reply(transport.pending ? "successor" : "live");
  });

  function start(ctx: ExtensionContext) {
    const signal = ctx.signal;
    if (!enabled || !signal || signal.aborted || !route(ctx.model) || pi.getSettings().transport === "sse") return;
    session = activeSession(pi, ctx);
    if (!session || session.agent.transport === "sse") { session = undefined; return; }
    if (steering) queue = observeSteering(session.agent, signal, () => transport.pump());
    const off = session.subscribe(event => {
      if (event.type === "message_start" && event.message.role === "user") queue?.delivered(event.message);
    });
    const abort = () => { finish(); transport.close(); };
    signal.addEventListener("abort", abort, { once: true });
    unsubscribe = () => { signal.removeEventListener("abort", abort); off(); };
    watchSession(session.sessionManager.getSessionId());
  }

  pi.on("session_start", () => {
    reset();
    // Pi omits project settings when the project isn't trusted.
    const raw = (pi.getSettings() as { openaiTransport?: unknown }).openaiTransport;
    const settings = record(raw) ? raw : {};
    const mode = pi.getFlag("openai-transport") ?? settings.mode ?? "auto";
    const policy = pi.getFlag("openai-transport-warmup") ?? settings.warmup ?? "auto";
    warmup = policy === "auto" || policy === "manual" ? policy : "off";
    serverWarmup = warmup === "auto" && (pi.getFlag("openai-transport-server-warmup") ?? settings.serverWarmup ?? "auto") === "auto";
    multiplex = (pi.getFlag("openai-transport-multiplex") ?? settings.multiplex ?? "auto") === "auto";
    enabled = mode === "auto" || mode === "socket";
    steering = mode === "auto";
  });
  pi.on("agent_start", (_event, ctx) => { generation++; finish(); start(ctx); });
  pi.on("turn_start", (_event, ctx) => {
    if (!session) start(ctx);
    const { model, signal } = ctx;
    const selected = route(model);
    if (!session || !model || !selected || !signal || signal.aborted || !transport.available ||
        ctx.modelRegistry.getRegisteredNativeProvider(selected) ||
        ctx.modelRegistry.getRegisteredProviderConfig(selected)?.streamSimple) {
      if (transport.pending) invalidate(_event, ctx);
      return;
    }
    const provider = ctx.modelRegistry.getProvider(selected);
    if (!provider) { invalidate(_event, ctx); return; }
    const sessionId = ctx.sessionManager.getSessionId();
    stopProvider?.();
    stopProvider = observeProvider(provider, signal, (next, resolved, context, options) => {
      if (!session || options?.sessionId !== sessionId || options.signal !== signal || options.disableContinuation) {
        return next(resolved, context, options);
      }
      if (options.onPayload !== session.agent.onPayload) {
        return multiplex && selected === "openai" && route(resolved) === selected && resolved.id === model.id &&
          !ctx.modelRegistry.isUsingOAuth(model) ? transport.parallel(next, [resolved, context, options],
            () => session?.agent.signal === signal && !signal.aborted) :
          next(resolved, context, options);
      }
      if (resolved.id !== model.id || route(resolved) !== selected || options.fetch || options.transport === "sse") {
        if (transport.pending) {
          interrupt(ctx, signal);
          return lazyStream(resolved, async () => { throw new SocketError(); }, undefined, signal);
        }
        transport.close();
        return next(resolved, context, options);
      }
      const owner = session;
      const level = ctx.thinkingLevel;
      const tools = pi.getActiveTools();
      const currentTurn = () => session === owner && !signal.aborted && ctx.model?.id === model.id && route(ctx.model) === selected &&
        ctx.sessionManager.getSessionId() === sessionId && ctx.thinkingLevel === level &&
        ctx.modelRegistry.getProvider(selected) === provider && !options.signal?.aborted &&
        JSON.stringify(pi.getActiveTools()) === JSON.stringify(tools);
      const safe = () => currentTurn() && canSteer(ctx);
      const sameAccount = async () => {
        // A login, logout or refresh need not replace the provider object.
        const current = await owner.modelRuntime.getAuth(model, { signal });
        return !!current && current.auth.apiKey === options.apiKey &&
          (current.auth.baseUrl ?? model.baseUrl) === resolved.baseUrl &&
          isDeepStrictEqual(current.auth.headers ?? {}, options.headers ?? {}) &&
          isDeepStrictEqual(current.env ?? {}, options.env ?? {});
      };
      preparing = safe();
      return transport.stream(selected, next, [resolved, context, options], {
        signal, queue, safe, sameAccount, interrupt: () => interrupt(ctx, signal),
        steeringBlock: !steering ? "socket mode" : !preparing ? "extension check" : undefined,
      }, warmup === "auto", serverWarmup && process.env.PI_OFFLINE === undefined ? {
        sameAccount,
        safe: () => currentTurn() && !ctx.hasPendingMessages() && allowsEarlyInput(pi, owner) &&
          process.env.PI_OFFLINE === undefined && proxySettings({ ...process.env, ...options.env }) === undefined,
        account: usage => pi.appendUsage({ kind: "openai-transport-prewarm", provider: selected, model: model.id, usage }),
      } : undefined);
    });
    if (!stopProvider && transport.pending) invalidate(_event, ctx);
  });
  pi.on("tool_execution_start", () => transport.startTool());
  pi.on("tool_execution_end", () => transport.endTool());
  pi.on("turn_end", () => { preparing = false; transport.endTurn(); stopProvider?.(); stopProvider = undefined; });
  pi.on("agent_end", (event, ctx) => {
    if (transport.pending && ctx.hasPendingMessages()) invalidate(event, ctx);
    finish();
  });
  pi.on("session_shutdown", () => { stopQuery(); reset(); });
  pi.on("session_tree", reset);
  pi.on("session_compact", invalidate);
  pi.on("model_select", invalidate);
  pi.registerCommand("openai-transport", {
    description: "Show OpenAI transport settings and statistics, or preconnect manually with warm",
    handler: async (args, ctx) => {
      const action = args.trim();
      if (action && action !== "warm") {
        if (ctx.hasUI) ctx.ui.notify("Usage: /openai-transport [warm]", "warning");
        return;
      }
      if (action === "warm") {
        if (warmup === "off") {
          if (ctx.hasUI) ctx.ui.notify("OpenAI connection warmup is off.", "info");
          return;
        }
        const current = ++generation;
        const started = await warm(ctx, current);
        // Even ctx.hasUI is invalid after disposal during auth resolution.
        if (current !== generation) return;
        if (!started) {
          if (ctx.hasUI) ctx.ui.notify("Warmup unavailable. Use an idle, supported session with a direct connection.", "warning");
          return;
        }
      }
      const provider = route(ctx.model);
      const inactive = !supportedHost ? "off (requires Pi 1.12.0)" : !enabled ? "off" :
        pi.getSettings().transport === "sse" ? "off (Pi uses SSE)" :
        !provider ? "unsupported selection" :
        ctx.modelRegistry.getRegisteredNativeProvider(provider) ||
          ctx.modelRegistry.getRegisteredProviderConfig(provider)?.streamSimple ? "off (custom provider)" : undefined;
      const mode = inactive ?? (steering ? "auto" : "socket only");
      const policy = inactive ? "inactive" :
        warmup === "auto" && process.env.PI_OFFLINE !== undefined ? "manual (offline)" : warmup;
      const server = policy === "auto" && serverWarmup ? "auto" : "off";
      const lanes = policy !== "inactive" && multiplex && ctx.model?.provider === "openai" &&
        !ctx.modelRegistry.isUsingOAuth(ctx.model) ? "auto" : "off";
      if (ctx.hasUI) ctx.ui.notify(`OpenAI transport: ${mode}. Warmup: ${policy}. Last event: ${transport.status}.\n` +
        `Server warmup: ${server}. Multiplex: ${lanes}.\n${transport.report()}`, "info");
    },
  });
  return transport;
}
