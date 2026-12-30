import { calculateCost, type Model, type Usage } from "@earendil-works/pi-ai";
import { baseline, createFrame, MAX_FRAME, record, steerable, type RequestBody, type Route } from "./protocol.js";
import { Socket, type Dial } from "./socket.js";

// Only prepare the contiguous, already delivered instruction/tool prefix.
// Never speculate about the next prompt, tool result or encrypted history.
export function prefix(body: RequestBody): RequestBody | undefined {
  if (!steerable(body) || body.service_tier != null || body.tool_choice != null && body.tool_choice !== "auto" ||
      body.input.some(item => item.type === "compaction")) return;
  const input = [];
  for (const item of body.input) {
    if (item.type !== "additional_tools" &&
        !((item.role === "developer" || item.role === "system") && (item.type == null || item.type === "message"))) break;
    input.push(item);
  }
  if (!input.length && !body.instructions && !body.tools) return;
  return { ...body, input };
}

function tokens(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function usageFor(model: Model<any>, raw: unknown): Usage | undefined {
  if (!record(raw) || !tokens(raw.input_tokens) || raw.output_tokens !== 0) return;
  const details = record(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cacheRead = details.cached_tokens ?? 0;
  const cacheWrite = details.cache_write_tokens ?? 0;
  if (!tokens(cacheRead) || !tokens(cacheWrite) || cacheRead + cacheWrite > raw.input_tokens) return;
  const usage = {
    input: raw.input_tokens - cacheRead - cacheWrite, output: 0, cacheRead, cacheWrite,
    reasoning: 0, totalTokens: raw.input_tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  calculateCost(model, usage);
  return usage;
}

export interface Preparation {
  safe(): boolean;
  sameAccount(): Promise<boolean>;
  account(usage: Usage): void;
}

// A healthy continuation is cheaper than another request. Only recover a
// lost connection while a real tool is running, never on a serial path.
export async function prepare(provider: Route, model: Model<any>, key: string, headers: Headers,
  body: RequestBody, dial: Dial, signal: AbortSignal, controls: Preparation) {
  const frame = createFrame(provider, { ...body, generate: false });
  if (Buffer.byteLength(frame) > MAX_FRAME || signal.aborted || !controls.safe() ||
      !await controls.sameAccount() || signal.aborted || !controls.safe()) return;
  const socket = new Socket(key, provider, headers, dial, 5000);
  let adopted = false;
  const close = () => socket.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    await socket.open(signal, 5000);
    if (signal.aborted || !controls.safe() || !await controls.sameAccount() || signal.aborted || !controls.safe()) return;
    socket.send(frame);
    let id: string | undefined;
    for (let i = 0; i < 32; i++) {
      const { type, response } = await socket.read(signal, 5000);
      // Both subscription routes publish metadata before response.created
      // and timing information immediately before response.completed.
      if (type === "codex.rate_limits" || type === "rate_limits.updated" || type === "codex.response.metadata" ||
          type === "response.metadata" || type === "responsesapi.websocket_timing") continue;
      if (!record(response) || typeof response.id !== "string" || !response.id || response.id.length > 512) return;
      if (type === "response.created" && !id && response.previous_response_id == null) {
        id = response.id;
        continue;
      }
      if (response.id !== id) return;
      if (type === "response.in_progress") continue;
      if (type !== "response.completed" || response.status !== "completed" ||
          !Array.isArray(response.output) || response.output.length || signal.aborted) return;
      const usage = usageFor(model, response.usage);
      if (!usage) return;
      controls.account(usage);
      const saved = baseline(body, id, []);
      if (!saved || !socket.reusable || signal.aborted || !controls.safe()) return;
      adopted = true;
      return { socket, saved };
    }
  } finally {
    signal.removeEventListener("abort", close);
    if (!adopted) close();
  }
}
