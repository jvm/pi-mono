import { AgentSession, VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Agent, AgentMessage } from "@earendil-works/pi-agent-core";
import type { Provider, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { record } from "./protocol.js";

export const supportedHost = VERSION === "1.12.0";

// Keep the Pi 1.12 workaround here. ExtensionContext exposes the active
// signal but not the owning session or a post-enqueue event. Capture only
// the receiver of our own synchronous public API call. The descriptor is
// restored before yielding, including on an exception. Never scan sessions.
export function activeSession(pi: ExtensionAPI, ctx: ExtensionContext): AgentSession | undefined {
  if (!supportedHost || !ctx.signal || ctx.signal.aborted) return;
  const proto = AgentSession.prototype;
  const key = "getActiveToolNames";
  const original = Object.getOwnPropertyDescriptor(proto, key);
  if (!original?.writable || typeof original.value !== "function") return;
  let session: AgentSession | undefined;
  function capture(this: AgentSession) {
    session = this;
    return original!.value.call(this);
  }
  try {
    Object.defineProperty(proto, key, { ...original, value: capture });
    pi.getActiveTools();
  } catch { return; }
  finally {
    if (proto[key] === capture) Object.defineProperty(proto, key, original);
  }
  if (session?.sessionManager !== ctx.sessionManager || session.agent.signal !== ctx.signal ||
      typeof session.agent.peekQueuedMessages !== "function") return;
  return session;
}

/**
 * An extension can redact user input after admission, at message delivery
 * or at either request projection boundary. Do not send early past such a
 * hook unless its owner explicitly attests to the entire set of applicable
 * handlers for this turn. No messages, credentials or paths cross the bus.
 */
const boundaries = ["message_start", "message_end", "context", "context_with_system",
  "before_provider_request", "before_provider_headers"];

export function allowsEarlyInput(pi: ExtensionAPI, session: AgentSession): boolean {
  try {
    const owners = session.resourceLoader.getExtensions().extensions;
    const unknown = new Set(owners.filter(ext => boundaries.some(key => ext.handlers.get(key)?.length)));
    if (!unknown.size) return true;
    pi.events.emit("pi-openai-transport:input-safety:v1", {
      sessionId: session.sessionManager.getSessionId(),
      reply(command: unknown, hooks: unknown) {
        if (typeof command !== "string" || !record(hooks)) return;
        const matches = owners.filter(ext => ext.commands.has(command));
        if (matches.length !== 1) return;
        const owner = matches[0];
        if (boundaries.every(key => (hooks[key] ?? 0) === (owner.handlers.get(key)?.length ?? 0))) {
          unknown.delete(owner);
        }
      },
    });
    return unknown.size === 0;
  } catch { return false; }
}

export interface Queue {
  peek(): AgentMessage[];
  delivered(message: AgentMessage): void;
  received(messages: AgentMessage[]): boolean;
  stop(): void;
}

export function observeSteering(agent: Agent, signal: AbortSignal, changed: () => void): Queue | undefined {
  if (signal.aborted || agent.signal !== signal || typeof agent.steer !== "function" ||
      Object.hasOwn(agent, "steer") || !Object.isExtensible(agent)) return;
  const original = agent.steer;
  const queued = new WeakSet<AgentMessage>();
  const delivered = new WeakSet<AgentMessage>();
  let active = true;
  function observe(this: Agent, message: AgentMessage) {
    original.call(this, message);
    if (this !== agent || !active || agent.signal !== signal || signal.aborted) return;
    queued.add(message);
    // Let synchronous queue clearing, expansion and batch enqueueing settle.
    queueMicrotask(() => { if (active && !signal.aborted) changed(); });
  }
  Object.defineProperty(agent, "steer", { configurable: true, writable: true, value: observe });
  function stop() {
    active = false;
    signal.removeEventListener("abort", stop);
    if (agent.steer === observe) Reflect.deleteProperty(agent, "steer");
  }
  signal.addEventListener("abort", stop, { once: true });
  return {
    peek() {
      if (!active || agent.signal !== signal || signal.aborted) return [];
      const batch = agent.peekQueuedMessages();
      // peekQueuedMessages also returns follow-ups when no steer is waiting.
      return batch.every(message => queued.has(message)) ? batch : [];
    },
    delivered(message) { if (queued.has(message)) delivered.add(message); },
    received(messages) { return active && messages.every(message => delivered.has(message)); },
    stop,
  };
}

// ModelRuntime can be shared by parallel SDK sessions. Decorate the existing
// resolved provider, never re-register it (which would replace user settings,
// OAuth or other provider extensions). Match by signal, not a string id.
type Stream = Provider["streamSimple"];
type Handle = (next: Stream, ...args: Parameters<Stream>) => ReturnType<Stream>;
// Pi's loader can instantiate this module separately per session. Share
// the dispatch table only on the short-lived wrapper, not on globalThis.
const observer = Symbol.for("pi-openai-transport:provider-observer:v1");
interface Dispatch {
  original: Stream;
  wrapped: Stream;
  handlers: Map<AbortSignal, Handle>;
}

export function observeProvider(provider: Provider, signal: AbortSignal, handle: Handle) {
  if (signal.aborted) return;
  let entry: Dispatch | undefined = Reflect.get(provider.streamSimple, observer);
  if (!entry) {
    const descriptor = Object.getOwnPropertyDescriptor(provider, "streamSimple");
    if (!descriptor?.writable || typeof descriptor.value !== "function") return;
    const original = provider.streamSimple;
    const handlers = new Map<AbortSignal, Handle>();
    const wrapped: Stream = function (this: Provider, model, context, options?: SimpleStreamOptions) {
      const handler = options?.signal && handlers.get(options.signal);
      if (handler && !options?.signal?.aborted) return handler(original.bind(this), model, context, options);
      return original.call(this, model, context, options);
    };
    entry = { original, wrapped, handlers };
    Object.defineProperty(wrapped, observer, { value: entry });
    provider.streamSimple = wrapped;
  }
  if (provider.streamSimple !== entry.wrapped || entry.handlers.has(signal)) return;
  entry.handlers.set(signal, handle);
  const stop = () => {
    signal.removeEventListener("abort", stop);
    if (!entry.handlers.delete(signal) || entry.handlers.size) return;
    if (provider.streamSimple === entry.wrapped) provider.streamSimple = entry.original;
  };
  signal.addEventListener("abort", stop, { once: true });
  return stop;
}
