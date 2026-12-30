import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";

export type Item = Record<string, unknown>;
export type RequestBody = Item & { model: string; input: Item[] };
export const MAX_FRAME = 16 * 1024 * 1024;
export const MAX_STEER = 1024 * 1024;

export const routes = {
  openai: {
    api: "openai-responses", base: "https://api.openai.com/v1",
    http: "https://api.openai.com/v1/responses", socket: "wss://api.openai.com/v1/responses",
  },
  "openai-codex": {
    api: "openai-codex-responses", base: "https://chatgpt.com/backend-api",
    http: "https://chatgpt.com/backend-api/codex/responses", socket: "wss://chatgpt.com/backend-api/codex/responses",
  },
} as const;
export type Route = keyof typeof routes;

export function route(model?: Model<any>): Route | undefined {
  const provider = model?.provider;
  if (!model || (provider !== "openai" && provider !== "openai-codex")) return;
  const expected = routes[provider];
  if (model.api === expected.api && model.baseUrl === expected.base && /^gpt-[56](?:[.-]|$)/.test(model.id)) {
    return provider;
  }
}

export function record(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// These notices are not evidence that a generation started. In particular,
// subscription routes can send them before accepting or rejecting a request.
export function isMetadata(type: unknown): boolean {
  return type === "codex.rate_limits" || type === "rate_limits.updated" || type === "codex.response.metadata" ||
    type === "response.metadata" || type === "responsesapi.websocket_timing";
}

export function eligible(body: unknown, model: string): body is RequestBody {
  return record(body) && body.model === model && body.stream === true && body.store === false &&
    body.previous_response_id == null && body.conversation == null && body.type === undefined &&
    body.stream_id === undefined && body.background !== true && body.generate !== false &&
    Array.isArray(body.input) && body.input.every(record);
}

export function steerable(body: RequestBody): boolean {
  return /^gpt-6(?:[.-]|$)/.test(body.model) && body.context_management == null &&
    body.truncation == null && body.multi_agent == null &&
    !(record(body.reasoning) && (body.reasoning.experimental != null || body.reasoning.effort === "persistent")) &&
    !body.input.some(item => item.type === "compaction_trigger" || item.type === "reasoning_deadline" ||
      (item.type === "configuration_update" && record(item.reasoning) && item.reasoning.experimental != null));
}

// Pi resizes queued images only at message_start, possibly on a different
// model. Sending the original bytes early would bypass that and blockImages.
export function steerInput(messages: AgentMessage[]): Item[] | undefined {
  if (!messages.length || messages.length > 32) return;
  const input: Item[] = [];
  let bytes = 0;
  for (const message of messages) {
    if (message.role !== "user") return;
    const parts = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
    if (!Array.isArray(parts) || !parts.length || parts.length > 64) return;
    const content = [];
    for (const part of parts) {
      if (part?.type !== "text" || typeof part.text !== "string" || part.text.length > MAX_STEER ||
          !part.text.trim() || /[\uD800-\uDFFF]/u.test(part.text)) return;
      bytes += Buffer.byteLength(part.text);
      if (bytes > MAX_STEER) return;
      content.push({ type: "input_text", text: part.text });
    }
    input.push({ role: "user", content });
  }
  return Buffer.byteLength(JSON.stringify(input)) <= MAX_STEER ? input : undefined;
}

// Equality checks are local to this loaded adapter. Never create a stable
// identifier from authorization headers, proxy credentials or history.
const fingerprintKey = randomBytes(32);

export function digest(value: unknown): string {
  return createHmac("sha256", fingerprintKey).update(JSON.stringify(value)).digest("hex");
}

/** Reuse only within exactly the same resolved request identity, including
 * tenant, organization, project, safety and extension-supplied headers. */
export function handshake(provider: Route, model: string, session: string, raw: HeadersInit | undefined) {
  const headers = new Headers(raw);
  if (!/^Bearer [^\s,]+$/.test(headers.get("authorization") ?? "") ||
      (provider === "openai-codex" && !/^[^\s,]+$/.test(headers.get("chatgpt-account-id") ?? ""))) return;
  for (const name of headers.keys()) {
    if (/^(?:host|connection|upgrade|proxy-authorization|cookie|origin|transfer-encoding|sec-websocket-.*)$/i.test(name)) return;
  }
  for (const name of ["accept", "content-type", "content-length", "content-encoding", "accept-encoding"]) {
    headers.delete(name);
  }
  // Compute identity before supplying a connection-specific UUID for
  // cache-disabled Codex. Successors must match the request, not the UUID.
  const key = digest([provider, model, session, [...headers]]);
  if (provider === "openai-codex") {
    headers.set("OpenAI-Beta", "responses_websockets=2026-02-06");
    const requestId = headers.get("session-id") || randomUUID();
    headers.set("session-id", requestId);
    headers.set("x-client-request-id", requestId);
  }
  return { headers, key };
}

export function createFrame(provider: Route, body: RequestBody, delta?: { id: string; input: Item[] }): string {
  const request = delta ? { ...body, input: delta.input, previous_response_id: delta.id } : body;
  // The public Responses socket is intrinsically streaming.
  return JSON.stringify({ ...request, stream: provider === "openai" ? undefined : true, type: "response.create" });
}

export interface Baseline {
  id: string;
  settings: string;
  prefix: string;
  length: number;
  effort?: Item;
}

function settings(body: RequestBody) {
  const { input, ...rest } = body;
  return digest(rest);
}

// Project only items Pi can losslessly replay. Never infer a delta from
// lengths or a response id alone. An edit, compaction, or change of model,
// tier, schema, reasoning or prompt must force a fresh full request.
export function baseline(body: RequestBody, id: string, output: Item[]): Baseline | undefined {
  const items = [];
  for (const item of output) {
    if (item.type === "reasoning") items.push(item);
    else if (item.type === "message" && item.role === "assistant" && Array.isArray(item.content) &&
        item.content.every(part => record(part) && part.type === "output_text" && typeof part.text === "string")) {
      items.push({ type: "message", role: "assistant", content: [{
        type: "output_text", text: item.content.map(part => part.text).join(""), annotations: [],
      }], status: "completed", id: item.id, phase: item.phase ?? undefined });
    } else if (item.type === "function_call" || item.type === "custom_tool_call") {
      const call = { type: item.type, id: item.id, call_id: item.call_id, name: item.name, status: "completed",
        namespace: item.namespace ?? undefined };
      if (item.type === "custom_tool_call") items.push({ ...call, input: item.input });
      else {
        if (typeof item.arguments !== "string") return;
        try { items.push({ ...call, arguments: JSON.stringify(JSON.parse(item.arguments)) }); }
        catch { return; }
      }
    } else return;
  }
  const last = body.input.at(-1);
  return { id, settings: settings(body), prefix: digest([...body.input, ...items]),
    length: body.input.length + items.length, effort: last?.type === "configuration_update" ? last : undefined };
}

export function delta(body: RequestBody, saved: Baseline): Item[] | undefined {
  if (saved.settings !== settings(body) || body.input.length <= saved.length ||
      digest(body.input.slice(0, saved.length)) !== saved.prefix) return;
  return body.input.slice(saved.length);
}

/** An automatic successor inherits the parent's settings. A pending
 * continuation instead takes exactly the client results requested by the
 * server. Never include the accepted user messages a second time. */
export function matchTurn(body: RequestBody, saved: Baseline, accepted: Item[], required: Item[]): Item[] | undefined {
  const suffix = delta(body, saved);
  if (!suffix) return;
  // The public serializer reasserts the same reasoning effort each turn.
  if (saved.effort && isDeepStrictEqual(saved.effort, suffix.at(-1))) suffix.pop();
  if (suffix.length !== accepted.length + required.length ||
      !isDeepStrictEqual(suffix.slice(required.length), accepted)) return;
  const results = suffix.slice(0, required.length);
  const ordered: Item[] = [];
  for (const stub of required) {
    const key = stub.type === "mcp_approval_response" ? "approval_request_id" : "call_id";
    if (!["function_call_output", "custom_tool_call_output", "mcp_approval_response"].includes(String(stub.type)) ||
        typeof stub[key] !== "string" || !stub[key]) return;
    const i = results.findIndex(item => item.type === stub.type && item[key] === stub[key]);
    if (i < 0 || ordered.some(item => item[key] === stub[key])) return;
    const [result] = results.splice(i, 1);
    if (key === "call_id" ? result.output === undefined : typeof result.approve !== "boolean") return;
    ordered.push(result);
  }
  return ordered;
}
