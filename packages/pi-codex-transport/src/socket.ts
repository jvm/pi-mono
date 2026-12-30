import { Agent as HttpsAgent } from "node:https";
import tls, { type TLSSocket } from "node:tls";
import WebSocket from "ws";
import { digest, MAX_FRAME, record, routes, type Item, type Route } from "./protocol.js";

export type Dial = (url: string, options: WebSocket.ClientOptions) => WebSocket;
export const connect: Dial = (url, options) => new WebSocket(url, options);
const MAX_BUFFER = 32 * 1024 * 1024;
const MAX_EVENTS = 8192;
const IDLE = 240_000;
// Like Pi's native Codex client, leave a margin before the server's
// one-hour connection limit. Never rotate in the middle of a response.
const MAX_AGE = 45 * 60_000;

// Do not open a direct connection around a configured proxy on older Node
// releases without proxyEnv. The HTTP adapter remains available.
export function proxySettings(env: NodeJS.ProcessEnv) {
  const address = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY;
  if (!address) return env.HTTP_PROXY || env.http_proxy ? false : undefined;
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (!(major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21))) return false;
  // Node silently ignores unsupported proxy protocols. Validate first,
  // and do not retain the rest of the environment in the socket agent.
  try {
    const url = new URL(address);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return { https_proxy: url.href, no_proxy: env.no_proxy || env.NO_PROXY };
  } catch { return false; }
}

export class SocketError extends Error {
  // Avoid matching Pi's automatic transport retry patterns. Once a frame
  // has been sent a missing acknowledgement is not proof of rejection.
  constructor() { super("OpenAI delivery uncertain. Check the last turn before resuming."); }
}

// Prepare DNS/TCP/TLS for a real turn or a manual warmup, never a speculative
// response.create or authenticated upgrade. Direct connections only.
export class Preconnect {
  private readonly socket: TLSSocket;
  private readonly key: string;
  private readonly timer: ReturnType<typeof setTimeout>;
  private ready = false;
  private discard = () => this.socket.destroy();

  constructor(provider: Route, model: string, session: string, apiKey: string, readonly automatic = false) {
    this.key = digest([provider, model, session, `Bearer ${apiKey}`]);
    const host = new URL(routes[provider].socket).hostname;
    this.socket = tls.connect({ host, servername: host, port: 443, rejectUnauthorized: true,
      ALPNProtocols: ["http/1.1"] });
    this.socket.unref();
    this.timer = setTimeout(this.discard, 30_000);
    this.timer.unref();
    this.socket.once("error", this.discard);
    this.socket.once("readable", this.discard);
    this.socket.once("close", () => clearTimeout(this.timer));
    this.socket.once("secureConnect", () => {
      if (this.socket.authorized) this.ready = true;
      else this.close();
    });
  }

  get state() {
    return this.socket.destroyed ? "closed" : this.ready ? "TLS ready" : "connecting";
  }

  close() {
    clearTimeout(this.timer);
    this.discard();
  }

  take(provider: Route, model: string, session: string, headers: Headers) {
    // An automatic connection was started for this very request. As in
    // ws's own tls.connect(), HTTPS can take the connecting TLSSocket and
    // finish the verified handshake under its normal timeout. Don't redial
    // just because request serialization finished first.
    if (this.socket.destroyed || (!this.ready && !this.automatic) || this.socket.readableLength || !this.socket.writable ||
        this.key !== digest([provider, model, session, headers.get("authorization")])) {
      this.close();
      return;
    }
    clearTimeout(this.timer);
    this.socket.off("readable", this.discard);
    this.socket.off("error", this.discard);
    this.socket.ref();
    return this.socket;
  }
}

/** One connection, one reader. A successor can arrive before Pi has even
 * persisted its parent. Bound both the intervening frames and each frame. */
export class Socket {
  private readonly started = Date.now();
  private readonly ws: WebSocket;
  private readonly agent?: HttpsAgent;
  private frames: Buffer[] = [];
  private bytes = 0;
  private wake?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private ended = false;
  private opened = false;
  readonly headers = new Headers({ "content-type": "text/event-stream" });

  constructor(readonly key: string, provider: Route, headers: Headers, dial: Dial, timeout: number,
    proxyEnv?: NodeJS.ProcessEnv, prepared?: TLSSocket) {
    this.agent = proxyEnv && new HttpsAgent({ proxyEnv });
    try {
      this.ws = dial(routes[provider].socket, {
        headers: Object.fromEntries(headers), followRedirects: false, rejectUnauthorized: true,
        perMessageDeflate: false, maxPayload: MAX_FRAME, handshakeTimeout: timeout, agent: this.agent,
        ...(prepared && { createConnection: () => prepared }),
      });
    } catch {
      prepared?.destroy();
      this.agent?.destroy();
      throw new SocketError();
    }
    this.ws.on("upgrade", response => {
      for (const [name, value] of Object.entries(response.headers)) {
        if (typeof value === "string" && /^(?:x-(?:request-id|ratelimit-.+|codex-.+)|retry-after|openai-processing-ms)$/i.test(name)) {
          this.headers.set(name, value);
        }
      }
    });
    this.ws.once("open", () => { this.opened = true; this.wake?.(); });
    this.ws.on("message", (data, binary) => {
      if (this.ended) return;
      if (binary || !Buffer.isBuffer(data) || data.length > MAX_FRAME ||
          this.bytes + data.length > MAX_BUFFER || this.frames.length >= MAX_EVENTS) return this.close();
      this.frames.push(data);
      this.bytes += data.length;
      if (this.bytes >= MAX_FRAME || this.frames.length >= MAX_EVENTS / 2) this.ws.pause();
      this.wake?.();
    });
    this.ws.on("error", () => this.close());
    this.ws.once("close", () => {
      // A server can close immediately after a complete response. Let the
      // reader drain frames already received, but never send on it again.
      this.ended = true;
      this.wake?.();
      this.agent?.destroy();
    });
  }

  get writable() { return this.opened && !this.ended && this.ws.readyState === WebSocket.OPEN; }
  get buffered() { return this.frames.length > 0; }
  get reusable() { return this.writable && !this.buffered && Date.now() - this.started < MAX_AGE; }

  async open(signal: AbortSignal, timeout: number) {
    if (!this.ended && !this.opened) await this.wait(signal, timeout);
    if (!this.writable || signal.aborted) throw new SocketError();
  }

  private wait(signal: AbortSignal, timeout: number): Promise<void> {
    if (this.wake || signal.aborted) throw new SocketError();
    return new Promise<void>(resolve => {
      const stop = () => this.close();
      const timer = setTimeout(stop, timeout);
      this.wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        this.wake = undefined;
        resolve();
      };
      signal.addEventListener("abort", stop, { once: true });
    });
  }

  send(text: string) {
    if (!this.writable || this.ws.bufferedAmount > MAX_FRAME || Buffer.byteLength(text) > MAX_FRAME) {
      throw new SocketError();
    }
    this.ws.send(text, error => { if (error) this.close(); });
  }

  async read(signal: AbortSignal, timeout: number): Promise<Item> {
    if (!this.ended && !this.frames.length) await this.wait(signal, timeout);
    const frame = this.frames.shift();
    if (!frame || signal.aborted) throw new SocketError();
    this.bytes -= frame.length;
    if (!this.ended && this.ws.isPaused && this.bytes < MAX_FRAME / 2 && this.frames.length < MAX_EVENTS / 4) {
      this.ws.resume();
    }
    try {
      const data: unknown = JSON.parse(frame.toString("utf8"));
      if (record(data) && typeof data.type === "string" && data.stream_id == null) return data;
    } catch { /* Never include provider frames in exceptions. */ }
    throw new SocketError();
  }

  park() {
    this.use();
    this.timer = setTimeout(() => this.close(), IDLE);
    this.timer.unref();
  }

  use() { clearTimeout(this.timer); }

  close() {
    this.use();
    this.frames = [];
    this.bytes = 0;
    this.wake?.();
    if (this.ended) return;
    this.ended = true;
    this.ws.terminate();
    this.agent?.destroy();
  }
}
