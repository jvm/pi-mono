import { lazyStream, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { activeSession, allowsEarlyInput, observeProvider, observeSteering, type Queue } from "../src/host.js";
import { reportInstallTelemetry } from "../src/install-telemetry.js";
import { record, route } from "../src/protocol.js";
import { SocketError, type Dial } from "../src/socket.js";
import { Transport } from "../src/transport.js";

export default function codexTransport(pi: ExtensionAPI): void {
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

  function interrupt(ctx: ExtensionContext, signal: AbortSignal) {
    if (session?.agent.signal !== signal || signal.aborted) return;
    transport.status = "delivery uncertain";
    void session.abort();
    if (ctx.hasUI) ctx.ui.notify("OpenAI delivery uncertain. Check the last response and queue before resuming.", "warning");
  }

  function invalidate(_event: unknown, ctx: ExtensionContext) {
    // Dropping a linked successor and letting Pi start a fresh turn would
    // silently resubmit input that the server already owns.
    if (transport.pending && ctx.signal) interrupt(ctx, ctx.signal);
    transport.close();
  }

  pi.registerFlag("codex-transport", {
    type: "string", default: "auto", description: "OpenAI transport: auto, socket (no live steering), or off",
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
    finish();
    transport.close();
    cleanup?.();
    cleanup = undefined;
  }

  function canSteer(ctx: ExtensionContext) {
    return !!session && !!queue && steering && !ctx.signal?.aborted &&
      session.agent.signal === ctx.signal && /^gpt-6(?:[.-]|$)/.test(ctx.model?.id ?? "") &&
      allowsEarlyInput(pi, session);
  }

  const stopQuery = pi.events.on("pi-codex-transport:steering-query:v1", value => {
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
    if (!cleanup) {
      const id = session.sessionManager.getSessionId();
      cleanup = registerSessionResourceCleanup(sessionId => {
        if (sessionId === undefined || sessionId === id) reset();
      });
    }
  }

  pi.on("session_start", () => {
    reset();
    const mode = pi.getFlag("codex-transport") ?? "auto";
    enabled = mode === "auto" || mode === "socket";
    steering = mode === "auto";
  });
  pi.on("agent_start", (_event, ctx) => { finish(); start(ctx); });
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
      if (!session || options?.sessionId !== sessionId || options.signal !== signal ||
          options.disableContinuation || options.onPayload !== session.agent.onPayload) {
        return next(resolved, context, options);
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
      const safe = () => session === owner && canSteer(ctx) && ctx.model?.id === model.id && route(ctx.model) === selected &&
        ctx.sessionManager.getSessionId() === sessionId && ctx.thinkingLevel === level &&
        ctx.modelRegistry.getProvider(selected) === provider && !options.signal?.aborted &&
        JSON.stringify(pi.getActiveTools()) === JSON.stringify(tools);
      preparing = safe();
      return transport.stream(selected, next, [resolved, context, options], {
        signal, queue, safe, interrupt: () => interrupt(ctx, signal),
        async sameAccount() {
          // A login, logout or refresh need not replace the provider object.
          // Resolve through Pi only when there is actually text to steer.
          const current = await owner.modelRuntime.getAuth(model, { signal });
          return !!current && current.auth.apiKey === options.apiKey &&
            (current.auth.baseUrl ?? model.baseUrl) === resolved.baseUrl &&
            isDeepStrictEqual(current.auth.headers ?? {}, options.headers ?? {}) &&
            isDeepStrictEqual(current.env ?? {}, options.env ?? {});
        },
      });
    });
    if (!stopProvider && transport.pending) invalidate(_event, ctx);
  });
  pi.on("turn_end", () => { preparing = false; stopProvider?.(); stopProvider = undefined; });
  pi.on("agent_end", (event, ctx) => {
    if (transport.pending && ctx.hasPendingMessages()) invalidate(event, ctx);
    finish();
  });
  pi.on("session_shutdown", () => { stopQuery(); reset(); });
  pi.on("session_tree", reset);
  pi.on("session_compact", invalidate);
  pi.on("model_select", invalidate);
  pi.registerCommand("codex-transport", {
    description: "Show OpenAI WebSocket and live steering status",
    handler: async (_args, ctx) => {
      const mode = !enabled || pi.getSettings().transport === "sse" ? "off" :
        !route(ctx.model) ? "unsupported selection" : steering ? "auto" : "socket only";
      if (ctx.hasUI) ctx.ui.notify(`OpenAI transport: ${mode}. Last event: ${transport.status}.`, "info");
    },
  });
  return transport;
}
