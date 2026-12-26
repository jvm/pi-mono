import { normalizeContext, type Model, type ProviderHeaders } from "@earendil-works/pi-ai";
import type { convertToLlm, ExtensionContext } from "@earendil-works/pi-coding-agent";

type Item = Record<string, unknown>;
export type Route = Model<"openai-responses" | "openai-codex-responses">;
interface Credentials {
  identity: string;
  apiKey: string;
  headers?: ProviderHeaders;
  env?: Record<string, string>;
}
export interface RouteHooks {
  supports(model: ExtensionContext["model"]): model is Route;
  resolve(ctx: ExtensionContext, model: Route): Promise<Credentials | undefined>;
  validOutput(items: unknown): boolean;
  sameOutput(a: unknown[], b: unknown[]): boolean;
}

function object(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Explicit checkpoints and portable summaries share the same one-shot transport.
// Neither request goes through the agent's ordinary payload or retry hooks.
export async function requestOnce(ctx: ExtensionContext, hooks: RouteHooks, model: Route, auth: Credentials,
  signal: AbortSignal, messages: ReturnType<typeof convertToLlm>, options: {
    current(): boolean;
    prepare(raw: Item): Item;
    beforeSend?(): void;
    maxTokens?: number;
  }) {
  const provider = ctx.modelRegistry.getProvider(model.provider);
  if (!provider || signal.aborted || !options.current()) return;
  const { identity, ...credentials } = auth;
  const endpoint = model.provider === "openai" ? "https://api.openai.com/v1/responses" :
    "https://chatgpt.com/backend-api/codex/responses";
  let sent = false, prepared = false, bad = false, complete = false;
  let responseId: string | undefined;
  const output: Item[] = [];
  const result = await provider.streamSimple(model, normalizeContext({ messages }), {
    ...credentials, transport: "sse", maxRetries: 0, signal, maxTokens: options.maxTokens,
    onPayload(raw) {
      if (prepared || !object(raw) || raw.model !== model.id || !Array.isArray(raw.input)) throw Error("Unexpected route");
      const payload = options.prepare(raw);
      prepared = true;
      return { ...payload, store: false, stream: true };
    },
    fetch(url, init) {
      if (!prepared || sent || String(url) !== endpoint || init?.method !== "POST" || signal.aborted ||
          !options.current()) throw Error("Unexpected transport");
      sent = true;
      options.beforeSend?.();
      return globalThis.fetch(url, { ...init, redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
    },
    onProviderStreamEvent(data) {
      if (bad || !object(data)) return;
      if (data.type === "response.created") {
        if (responseId || !object(data.response) || typeof data.response.id !== "string") bad = true;
        else responseId = data.response.id;
      } else if (data.type === "response.output_item.done") {
        // A single checkpoint or a short reasoning prefix and one final message.
        if (!responseId || complete || output.length >= 8 || data.output_index !== output.length ||
            !object(data.item) || !hooks.validOutput([...output, data.item])) bad = true;
        else output.push(structuredClone(data.item));
      } else if (data.type === "response.completed" || (model.provider === "openai-codex" && data.type === "response.done")) {
        const r = data.response;
        if (complete || !output.length || !object(r) || !responseId || r.id !== responseId || r.status !== "completed" ||
            !Array.isArray(r.output) || (r.output.length && (!hooks.validOutput(r.output) ||
              !hooks.sameOutput(r.output, output)))) bad = true;
        complete = true;
      } else if (["response.incomplete", "response.failed", "error"].includes(String(data.type))) bad = true;
    },
  }).result();
  if (!sent || bad || !complete || signal.aborted || result.stopReason !== "stop" || !options.current() ||
      identity !== (await hooks.resolve(ctx, model))?.identity || signal.aborted || !options.current()) return;
  return { output, usage: result.usage };
}
