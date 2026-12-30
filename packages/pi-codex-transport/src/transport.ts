import { lazyStream, type AssistantMessageEvent, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { Exchange, errorCode, type Controls, type Successor } from "./exchange.js";
import {
  createFrame, delta, digest, eligible, handshake, matchTurn, MAX_FRAME, record, routes,
  type Baseline, type Item, type RequestBody, type Route,
} from "./protocol.js";
import { connect, Preconnect, proxySettings, Socket, SocketError, type Dial } from "./socket.js";

type Stream = Provider["streamSimple"];
type Options = SimpleStreamOptions & { signal: AbortSignal; sessionId: string };
const encoder = new TextEncoder();
type Fallback = "request shape" | "upgrade headers" | "frame size" | "proxy policy" | "connection failed";

class Counters {
  opened = 0;
  warmed = 0;
  reused = 0;
  incremental = 0;
  bytesAvoided = 0;
  replays = 0;
  fallbacks = 0;
  lastFallback?: Fallback;
}

// Automatic compaction permits previous_response_id. Once a checkpoint
// actually appears, baseline() rejects it and the new window starts full.
function allowsDelta(body: RequestBody) {
  const policy = body.context_management;
  return policy == null || (Array.isArray(policy) && policy.length === 1 &&
    record(policy[0]) && policy[0].type === "compaction" && Number.isSafeInteger(policy[0].compact_threshold));
}

function timeout(value: number | undefined, fallback: number) {
  return value === 0 ? 2_147_483_647 : value && value > 0 ? Math.min(value, 2_147_483_647) : fallback;
}

function uncertain() {
  // Throwing from fetch would let the SDK retry an already submitted request.
  return new Response(new ReadableStream({ start(c) { c.error(new SocketError()); } }),
    { headers: { "content-type": "text/event-stream" } });
}

/** Present exactly one response as an SSE body to the existing Pi provider.
 * The SDK still owns parsing, grammar tools, signatures, pricing, stop
 * reasons, error reporting, and all provider lifecycle callbacks. */
async function streamResponse(events: AsyncGenerator<Item>, socket: Socket, finish: (ok: boolean) => void) {
  // The first WebSocket event can be a protocol rejection with an HTTP
  // status. Learn it before the provider invokes after_provider_response.
  // The SSE envelope itself stays 200 so the SDK cannot retry a write.
  let first: IteratorResult<Item>;
  try { first = await events.next(); }
  catch { finish(false); return uncertain(); }
  let started = false;
  let ended = false;
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = started ? await events.next() : first;
        started = true;
        if (ended) return;
        if (done) throw new SocketError();
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
        if (["response.completed", "response.done", "response.incomplete", "response.failed", "error"].includes(String(value.type))) {
          ended = true;
          finish(true);
          controller.close();
        }
      } catch {
        if (ended) return;
        ended = true;
        finish(false);
        controller.error(new SocketError());
      }
    },
    cancel() {
      if (!ended) finish(false);
      ended = true;
    },
  }), { headers: socket.headers });
}

// Pi 1.12 treats every incomplete reason except max_output_tokens as
// failure. Adapt only a verified steer, after the provider has parsed the
// real terminal event. Stream observers see the original status and usage.
async function* normalize(source: AsyncIterable<AssistantMessageEvent>, current: () => Exchange | undefined,
  signal: AbortSignal, fail: () => boolean): AsyncGenerator<AssistantMessageEvent> {
  for await (const event of source) {
    if (event.type === "error") {
      const message = event.error;
      const exchange = current();
      if (exchange?.steered && message.responseId === exchange.steered && !signal.aborted &&
          message.rawStopReason === "incomplete.steered" && !message.content.some(block => block.type === "toolCall")) {
        message.stopReason = "stop";
        delete message.errorMessage;
        yield { type: "done", message, reason: "stop" };
        continue;
      }
      if (fail()) {
        message.stopReason = "aborted";
        message.errorMessage = new SocketError().message;
        yield { type: "error", reason: "aborted", error: message };
        continue;
      }
    }
    yield event;
  }
}

/** Per extension instance, never keyed globally by a prompt-cache id. */
export class Transport {
  private prepared?: Preconnect;
  private socket?: Socket;
  private saved?: Baseline;
  private successor?: Successor;
  private exchange?: Exchange;
  private cooldown = 0;
  private stats = new Counters();
  status = "idle";

  constructor(private dial: Dial = connect) {}

  get available() { return Date.now() >= this.cooldown; }
  get pending() { return !!this.successor; }
  pump() { void this.exchange?.pump(); }

  warm(provider: Route, model: string, session: string, apiKey: string, automatic = false) {
    if (!this.available || this.pending || this.exchange || this.socket?.reusable ||
        (this.prepared && this.prepared.state !== "closed")) return;
    this.close();
    this.prepared = new Preconnect(provider, model, session, apiKey, automatic);
  }

  report() {
    const s = this.stats;
    const state = !this.available ? "cooldown" : this.exchange || this.pending ? "active" :
      this.socket?.reusable ? "ready" : this.prepared?.state ?? "closed";
    return `WebSocket: ${state}. Opened: ${s.opened} (${s.warmed} prewarmed). Reused: ${s.reused}.\n` +
      `Incremental requests: ${s.incremental}. JSON bytes avoided: ${s.bytesAvoided}. Full replays: ${s.replays}.\n` +
      `HTTP fallbacks: ${s.fallbacks}${s.lastFallback ? ` (last: ${s.lastFallback})` : ""}.`;
  }

  reset() {
    this.close();
    this.stats = new Counters();
    this.cooldown = 0;
    this.status = "idle";
  }

  close() {
    this.prepared?.close();
    this.prepared = undefined;
    this.socket?.close();
    this.socket = undefined;
    this.exchange = undefined;
    this.saved = undefined;
    this.successor = undefined;
  }

  endRun() {
    if (this.successor || this.exchange || this.prepared?.automatic) this.close();
  }

  stream(provider: Route, next: Stream, [model, context, options]: Parameters<Stream>,
    controls: Omit<Controls, "timeout" | "status">, autoWarmup = false) {
    if (!options?.sessionId || !options.signal || options.fetch || options.disableContinuation ||
        options.transport === "sse" || !this.available || this.exchange) return next(model, context, options);
    const request = { ...options, signal: options.signal, sessionId: options.sessionId };
    // The host has resolved this actual turn's account and endpoint. Overlap
    // DNS/TCP/TLS with provider loading, request hooks and serialization.
    // No extra auth lookup, idle connection loop or speculative model call.
    if (autoWarmup && process.env.PI_OFFLINE === undefined && !request.signal.aborted && request.apiKey &&
        !this.socket?.reusable && proxySettings({ ...process.env, ...request.env }) === undefined) {
      try { this.warm(provider, model.id, request.sessionId, request.apiKey, true); }
      catch { /* The ordinary WebSocket dial is still available. */ }
    }
    let payload: RequestBody | undefined;
    let exchange: Exchange | undefined;
    let used = false;
    let fallback: Fallback | undefined;
    const stats = this.stats;
    const continuing = this.pending;
    const send: typeof fetch = async (url, init) => {
      if (String(url) !== routes[provider].http || init?.method !== "POST" ||
          request.signal.aborted || init.signal?.aborted || used) return uncertain();
      const sse = (reason: Fallback) => {
        if (this.successor) { this.close(); return uncertain(); }
        if (!fallback) stats.fallbacks++;
        fallback = stats.lastFallback = reason;
        this.close();
        this.status = "HTTP fallback";
        return globalThis.fetch(url, { ...init, redirect: "error" });
      };
      if (fallback || !payload) return sse(fallback ?? "request shape");
      const identity = handshake(provider, model.id, request.sessionId, init.headers);
      if (!identity) return sse("upgrade headers");
      const full = createFrame(provider, payload);
      if (Buffer.byteLength(full) > MAX_FRAME - 1024) return sse("frame size");
      const signal = init.signal ? AbortSignal.any([request.signal, init.signal]) : request.signal;
      const proxy = proxySettings({ ...process.env, ...request.env });
      if (proxy === false) return sse("proxy policy");
      const key = digest([identity.key, proxy]);
      if (this.socket && this.socket.key !== key) {
        const committed = this.successor;
        this.close();
        if (committed) return uncertain();
      }
      if (this.socket && !this.successor && (!this.socket.reusable || request.cacheRetention === "none")) this.close();
      const reused = !!this.socket;
      if (!this.socket) {
        try {
          const limit = timeout(request.websocketConnectTimeoutMs, 15_000);
          if (proxy) this.prepared?.close();
          const prepared = !proxy ? this.prepared?.take(provider, model.id, request.sessionId, identity.headers) : undefined;
          this.prepared = undefined;
          this.socket = new Socket(key, provider, identity.headers, this.dial, limit, proxy, prepared);
          await this.socket.open(signal, limit);
          stats.opened++;
          if (prepared) stats.warmed++;
        } catch {
          this.close();
          if (signal.aborted) return uncertain();
          this.cooldown = Date.now() + 60_000;
          return sse("connection failed");
        }
      }
      if (signal.aborted || !this.socket) { this.close(); return uncertain(); }
      used = true;
      const socket = this.socket;
      if (reused) stats.reused++;
      socket.use();
      const abort = () => { if (this.socket === socket) this.close(); };
      request.signal.addEventListener("abort", abort, { once: true });
      const finish = (ok: boolean) => {
        request.signal.removeEventListener("abort", abort);
        if (this.socket !== socket || !exchange) return;
        this.exchange = undefined;
        if (!ok || exchange.reason || request.signal.aborted) {
          this.status = exchange.reason ? "provider rejected request" : "delivery uncertain";
          this.close();
          return;
        }
        this.saved = exchange.saved;
        this.successor = exchange.successor;
        if (!this.successor && (request.cacheRetention === "none" || !socket.writable)) this.close();
        else socket.park();
      };
      exchange = this.exchange = new Exchange(socket, payload, {
        ...controls, timeout: timeout(request.timeoutMs, 300_000), status: value => { this.status = value; },
      });
      return streamResponse(this.run(socket, provider, payload, full, request, exchange, controls), socket, finish);
    };
    return lazyStream(model, async () => {
      const source = next(model, context, {
        ...options, transport: "sse", fetch: send,
        onResponse: (response, selected) => options.onResponse?.(exchange?.status
          ? { ...response, status: exchange.status } : response, selected),
        onPayload: async (raw, selected) => {
          const replacement = await options.onPayload?.(raw, selected);
          const body = replacement === undefined ? raw : replacement;
          // Codex zstd-compresses after this callback. Snapshot its final JSON,
          // not the pre-hook request or compressed bytes. Leave the actual HTTP
          // request untouched for a pre-send fallback.
          if (eligible(body, model.id)) payload = JSON.parse(JSON.stringify(body));
          return body;
        },
      });
      return normalize(source, () => exchange, request.signal, () => {
        this.close();
        if (request.signal.aborted || (!used && !continuing) ||
            (exchange?.reason && !exchange.submitted && !continuing)) return false;
        // A non-retryable error alone isn't enough: Pi starts a new run to
        // drain its queue even after an error. Abort the *session run* and
        // leave those messages with Pi for the user to recover or withdraw.
        this.status = "delivery uncertain";
        controls.interrupt();
        return true;
      });
    }, undefined, request.signal);
  }

  private async *run(socket: Socket, provider: Route, body: RequestBody, full: string, options: Options,
    exchange: Exchange, controls: Omit<Controls, "timeout" | "status">): AsyncGenerator<Item> {
    const { signal } = options;
    const limit = timeout(options.timeoutMs, 300_000);
    const { saved, successor, stats } = this;
    this.saved = undefined;
    this.successor = undefined;
    if (signal.aborted || socket !== this.socket) throw new SocketError();
    let parent: string | undefined;
    let first: Item | undefined;
    let incremental: string | undefined;
    if (successor) {
      if (!saved || !controls.queue?.received(successor.messages)) throw new SocketError();
      const results = matchTurn(body, saved, successor.input, successor.required);
      if (!results) throw new SocketError();
      parent = saved.id;
      if (successor.created) {
        this.status = "automatic successor";
        first = successor.created;
      } else {
        this.status = "tool continuation";
        incremental = createFrame(provider, body, { id: parent, input: results });
      }
    } else {
      const suffix = saved && options.transport !== "websocket" && options.cacheRetention !== "none" &&
        allowsDelta(body) ? delta(body, saved) : undefined;
      const previous = suffix && saved ? { id: saved.id, input: suffix } : undefined;
      parent = previous?.id;
      this.status = previous ? "WebSocket delta" : "WebSocket";
      if (previous) incremental = createFrame(provider, body, previous);
    }
    if (!first) socket.send(incremental ?? full);
    first ??= await socket.read(signal, limit);
    // An explicit rejection before response.created is authoritative. Never
    // retry a committed steer, a silent disconnect or an ambiguous write.
    if (!successor && parent && first.type === "error" && errorCode(first) === "previous_response_not_found") {
      this.status = "WebSocket full replay";
      parent = undefined;
      incremental = undefined;
      socket.send(full);
      stats.replays++;
      first = await socket.read(signal, limit);
    }
    // Account only after Exchange verifies the parent link. A cache miss
    // followed by a full replay saved nothing, nor did an unsent successor.
    for await (const event of exchange.events(first, parent)) {
      if (incremental && event.type === "response.created") {
        stats.incremental++;
        stats.bytesAvoided += Math.max(0, Buffer.byteLength(full) - Buffer.byteLength(incremental));
      }
      yield event;
    }
  }
}
