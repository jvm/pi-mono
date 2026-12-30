import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Queue } from "./host.js";
import {
  baseline, isMetadata, MAX_FRAME, record, steerable, steerInput, type Baseline, type Item, type RequestBody,
} from "./protocol.js";
import { type Channel, SocketError } from "./socket.js";

type Submission = { messages: AgentMessage[]; input: Item[]; id?: string };
export interface Successor {
  messages: AgentMessage[];
  input: Item[];
  required: Item[];
  created?: Item;
}

export interface Controls {
  signal: AbortSignal;
  timeout: number;
  queue?: Queue;
  safe(): boolean;
  sameAccount(): Promise<boolean>;
  interrupt(): void;
  status(value: string): void;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 512;
}

export function errorCode(event: Item) {
  const error = record(event.error) ? event.error :
    record(event.response) && record(event.response.error) ? event.response.error : event;
  return typeof error.code === "string" && /^[a-z0-9_]{1,96}$/i.test(error.code) ? error.code : "provider_rejected";
}

// Provider errors can quote user content and entire requests. Keep machine
// codes useful to Pi's limit/overflow classifiers, never the quoted value.
function failure(event: Item, status?: number): Item {
  const code = errorCode(event);
  const raw = record(event.error) ? event.error.message : event.message;
  // Keep the few exact, public capability diagnostics that companions use
  // for recovery. Never forward a provider's message or interpolate it.
  const detail = status === 400 && typeof raw === "string" ? raw.slice(0, 2048) : "";
  const message = detail.includes("configuration_update") && detail.includes("not supported with compaction")
    ? "configuration_update is not supported with compaction" :
    /unsupported tool type: clock/i.test(detail) ? "Unsupported tool type: clock" :
    /unsupported.*reasoning\.experimental/i.test(detail) ? "Unsupported reasoning.experimental" :
    /unsupported.*effort.*disabled/i.test(detail) ? "Unsupported effort disabled" :
    code === "context_length_exceeded" ? "Context length exceeded" :
    code === "rate_limit_exceeded" ? "Rate limit exceeded (rate_limit_exceeded)" : `OpenAI request failed (${code})`;
  if (event.type === "response.failed") return { type: event.type, response: { status: "failed", error: { code, message } } };
  return { type: "error", code, message, error: { code, message } };
}

/** One server response, including the decision about who owns its successor.
 * The socket outlives this object. Pi must finish the parent and deliver the
 * real queued messages before the next response body can be consumed. */
export class Exchange {
  private id?: string;
  private terminal = false;
  private checking = false;
  private disabled: boolean;
  private submissions: Submission[] = [];
  private notices: Item[] = [];
  private noticeBytes = 0;
  private items = new Map<number, Item>();
  private bytes = 0;
  private calls = false;
  private replayable = true;
  saved?: Baseline;
  successor?: Successor;
  steered?: string;
  reason?: string;
  status?: number;

  constructor(private socket: Channel, private body: RequestBody, private controls: Controls) {
    this.disabled = !controls.queue || !steerable(body);
  }

  get submitted() { return this.submissions.length > 0; }
  get hasCalls() { return this.calls; }

  // Look past a bounded preamble for cache misses and protocol status.
  // Preserve the notices in order for Pi's provider_stream_event hooks.
  async opening(): Promise<Item> {
    const { signal, timeout } = this.controls;
    for (;;) {
      const event = await this.socket.read(signal, timeout);
      if (!isMetadata(event.type)) return event;
      this.noticeBytes += Buffer.byteLength(JSON.stringify(event));
      if (this.notices.length >= 32 || this.noticeBytes > 1024 * 1024) throw new SocketError();
      this.notices.push(event);
    }
  }

  async pump() {
    const { queue, signal } = this.controls;
    if (!queue || this.disabled || !this.id || this.terminal || this.checking || signal.aborted ||
        this.submissions.length >= 8 || this.submissions.some(s => !s.id)) return;
    this.checking = true;
    try {
      const sent = this.submissions.flatMap(s => s.messages);
      if (queue.peek().length <= sent.length || !this.controls.safe()) return;
      if (!await this.controls.sameAccount() || signal.aborted || this.terminal || !this.socket.writable) return;
      // Re-read the queue after auth resolution. It can be cleared or
      // replaced while Pi waits for a credential-store lock.
      const batch = queue.peek();
      if (batch.length <= sent.length || !sent.every((message, i) => message === batch[i])) return;
      const messages = batch.slice(sent.length);
      const input = steerInput(messages);
      if (!input || !this.controls.safe()) return;
      this.submissions.push({ messages, input });
      this.socket.send(JSON.stringify({ type: "response.steer", previous_response_id: this.id, input }));
      this.controls.status("steering sent");
    } catch {
      // A lookup failure leaves ordinary steering intact. Once a send has
      // been attempted, close instead of guessing whether it succeeded.
      if (this.submissions.some(s => !s.id)) this.socket.close();
    } finally { this.checking = false; }
  }

  private acknowledge(event: Item) {
    const steer = event.steer;
    if (!record(steer) || steer.previous_response_id !== this.id) throw new SocketError();
    const next = this.submissions.find(s => !s.id);
    if (event.type === "response.steer.accepted") {
      if (!next || !identifier(steer.id) || this.submissions.some(s => s.id === steer.id)) throw new SocketError();
      next.id = steer.id;
      this.controls.status("steering accepted");
      void this.pump();
    } else {
      const rejected = steer.id == null ? next : this.submissions.find(s => s.id === steer.id);
      if (!rejected || !isDeepStrictEqual(steer.input, rejected.input)) throw new SocketError();
      this.submissions.splice(this.submissions.indexOf(rejected), 1);
      this.disabled = true;
      this.controls.status("steering rejected; queued");
    }
  }

  private remember(event: Item) {
    const index = event.output_index;
    const item = event.item;
    if (!record(item)) throw new SocketError();
    if (item.type === "function_call" || item.type === "custom_tool_call") this.calls = true;
    if (event.type !== "response.output_item.done" || !this.replayable) return;
    this.bytes += Buffer.byteLength(JSON.stringify(item));
    if (this.bytes > MAX_FRAME || this.items.size >= 4096 || typeof index !== "number" ||
        !Number.isSafeInteger(index) || index < 0 || this.items.has(index)) {
      this.items.clear();
      this.replayable = false;
    } else this.items.set(index, item);
  }

  private async *settle(): AsyncGenerator<Item> {
    const deadline = Date.now() + Math.min(this.controls.timeout, 15_000);
    const pending = new Set<string>();
    let required: Item[] = [];
    while (this.submissions.length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new SocketError();
      const next = await this.socket.read(this.controls.signal, remaining);
      if (isMetadata(next.type)) {
        yield next;
        continue;
      }
      if (next.type === "response.steer.failed" || next.type === "response.steer.accepted") {
        this.acknowledge(next);
        if (next.type === "response.steer.accepted") yield next;
        continue;
      }
      if (this.submissions.some(s => !s.id)) throw new SocketError();
      if (next.type === "response.steer.pending") {
        const steer = next.steer;
        if (next.reason !== "waiting_for_required_input" || !record(steer) ||
            steer.previous_response_id !== this.id || !identifier(steer.id) ||
            !this.submissions.some(s => s.id === steer.id) || pending.has(steer.id) ||
            !Array.isArray(next.required_input) || !next.required_input.length || !next.required_input.every(record) ||
            (required.length && JSON.stringify(required) !== JSON.stringify(next.required_input))) throw new SocketError();
        pending.add(steer.id);
        required = next.required_input;
        yield next;
        if (pending.size < this.submissions.length) continue;
      } else if (next.type !== "response.created" || pending.size || this.calls ||
          !record(next.response) || !identifier(next.response.id) || next.response.id === this.id ||
          next.response.previous_response_id !== this.id) throw new SocketError();
      this.successor = {
        messages: this.submissions.flatMap(s => s.messages),
        input: this.submissions.flatMap(s => s.input),
        required, created: required.length ? undefined : next,
      };
      this.controls.status(required.length ? "waiting for Pi tool results" : "linked successor");
      return;
    }
  }

  async *events(first: Item, parent?: string): AsyncGenerator<Item> {
    let event = first;
    const { signal, timeout } = this.controls;
    const status = first.status;
    if ((first.type === "error" || first.type === "response.failed") && typeof status === "number" &&
        Number.isInteger(status) && status >= 400 && status < 600) this.status = status;
    yield* this.notices;
    this.notices = [];
    while (!signal.aborted) {
      const { type, response } = event;
      if (type === "error" || type === "response.failed") {
        this.terminal = true;
        this.socket.close();
        this.reason = errorCode(event);
        yield failure(event, this.status);
        return;
      }
      if (type === "response.created") {
        if (this.id || !record(response) || !identifier(response.id) ||
            (response.previous_response_id ?? undefined) !== parent || response.id === parent) throw new SocketError();
        this.id = response.id;
        await this.pump();
      } else if (type === "response.steer.accepted" || type === "response.steer.failed") {
        if (!this.id) throw new SocketError();
        this.acknowledge(event);
      } else if (type === "response.steer.pending") {
        throw new SocketError();
      } else if (type === "response.output_item.done" || type === "response.output_item.added") {
        if (!this.id) throw new SocketError();
        this.remember(event);
      } else if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
        this.terminal = true;
        if (!this.id || !record(response) || response.id !== this.id ||
            (response.previous_response_id != null && response.previous_response_id !== parent)) throw new SocketError();
        const interrupted = response.status === "incomplete" && record(response.incomplete_details) &&
          response.incomplete_details.reason === "steered";
        if (interrupted && (!this.submissions.length || this.calls)) throw new SocketError();
        if (interrupted) this.steered = this.id;
        else if (response.status === "incomplete" && record(response.incomplete_details) &&
            response.incomplete_details.reason !== "max_output_tokens") this.reason = "incomplete";
        const output = [...this.items.entries()].sort(([a], [b]) => a - b);
        if (this.replayable && output.every(([index], i) => index === i) &&
            (response.status === "completed" || interrupted)) {
          // Pi can backfill encrypted reasoning from the terminal output.
          // Never replace a signature already supplied by output_item.done.
          const terminal = Array.isArray(response.output) ? response.output : [];
          const items = output.map(([index, item]) => {
            const full = terminal[index];
            return item.type === "reasoning" && !item.encrypted_content && record(full) &&
              full.type === item.type && full.id === item.id && typeof full.encrypted_content === "string"
              ? { ...item, encrypted_content: full.encrypted_content } : item;
          });
          if (!terminal.length || terminal.length === items.length) this.saved = baseline(this.body, this.id, items);
        }
        if (this.submissions.length) yield* this.settle();
        // Never allow an unsolicited response or stale tool batch through.
        if (this.successor && !this.saved) throw new SocketError();
        yield event;
        return;
      }
      // Rejection events can contain the entire uncommitted user prompt.
      if (type !== "response.steer.failed") yield event;
      event = await this.socket.read(signal, timeout);
    }
    throw new SocketError();
  }
}
