import { createHash, createHmac, randomUUID } from "node:crypto";
import { getCurrentSystemMessage, normalizeContext, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import {
  convertToLlm,
  serializeConversation,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { hybridTools } from "./inline-tools.js";
import { EXPLICIT, preferences, registerExplicit, type ExplicitCheckpoint } from "./explicit-compaction.js";
import { createHandoff } from "./portable-handoff.js";

const KIND = "pi-codex-compaction:automatic:v1";
const CONFIG = `${KIND}:config`;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS = 1024;
// Pi's Codex serializer requires an account claim even before onPayload.
// This unsigned placeholder is local only. It cannot authenticate a request.
const CODEX_PLACEHOLDER = `local.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "serialization-only" },
})).toString("base64url")}.local`;
type ResponsesModel = Model<"openai-responses" | "openai-codex-responses">;
type Item = Record<string, unknown>;

interface Checkpoint {
  kind: typeof KIND;
  provider?: string;
  model: string;
  identity: string;
  summary: string;
  assistantEntryId: string;
  assistantHash: string;
  /** Fingerprints of every normalized output item, including those before the checkpoint. */
  outputHashes: string[];
  /** Exact provider checkpoint followed by the exact output suffix. */
  replay: Item[];
}

interface Attempt {
  httpStatus?: number;
  sessionId: string;
  provider: string;
  api: string;
  model: string;
  identity: string;
  leafId: string | null;
  responseId?: string;
  items: Map<number, Item>;
  itemBytes: number;
  output?: Item[];
  invalid: boolean;
  completed: boolean;
  started: number;
}

// A transient transport failure says nothing about compaction support. Pi owns
// retries; we only decide whether to opt in on its next eligible request.
function transientFailure(status: number | undefined, message: string | undefined): boolean {
  if (status !== undefined && status >= 400) {
    return status === 408 || status === 429 || status >= 500;
  }
  // Network errors may occur before headers or after a successful SSE handshake.
  const networkError = /\b(fetch failed|network error|socket hang up|connection (?:reset|closed)|websocket (?:stream )?closed|timed out)\b/i;
  const networkCode = /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_(?:\w+_TIMEOUT|SOCKET))\b/;
  return networkError.test(message ?? "") || networkCode.test(message ?? "");
}

function record(value: unknown): value is Item {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Canonical object ordering, for argument JSON and content comparison. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!record(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
}

/**
 * Compare provider output with Pi's replay serialization. Ignore transport-only
 * status/annotations, but never ignore text, tool arguments, identity or reasoning.
 * Unknown output shapes fail closed instead of inventing a replay mapping.
 */
function outputHash(item: unknown): string | undefined {
  if (!record(item)) return undefined;
  if (item.type === "message" && item.role === "assistant" && typeof item.id === "string" &&
      Array.isArray(item.content) && item.content.length === 1 &&
      record(item.content[0]) && item.content[0].type === "output_text" &&
      typeof item.content[0].text === "string") {
    return hash([item.type, item.id, item.phase ?? null, item.content[0].text]);
  }
  if (item.type === "reasoning" && typeof item.id === "string") return hash(sorted(item));
  if ((item.type === "function_call" || item.type === "custom_tool_call") &&
      typeof item.call_id === "string" && typeof item.name === "string") {
    try {
      const args = item.type === "function_call" && typeof item.arguments === "string"
        ? sorted(JSON.parse(item.arguments))
        : item.type === "custom_tool_call" && typeof item.input === "string" ? item.input : undefined;
      if (args === undefined) return undefined;
      return hash([item.type, item.id ?? null, item.call_id, item.namespace ?? null, item.name, args]);
    } catch { return undefined; }
  }
  return undefined;
}

function validOutput(output: unknown): output is Item[] {
  if (!Array.isArray(output) || output.length > MAX_ITEMS || bytes(output) > MAX_BYTES) return false;
  return output.every((item) => record(item) && (item.type === "compaction"
    ? (item.status === undefined || item.status === "completed") &&
      typeof item.id === "string" && item.id.trim().length > 0 &&
      typeof item.encrypted_content === "string" && item.encrypted_content.length <= 2_000_000 &&
      item.encrypted_content.trim().length > 0
    : outputHash(item) !== undefined));
}

function sameOutput(a: unknown[], b: unknown[]): boolean {
  // GPT-6 can re-encrypt reasoning in the terminal output. Only its
  // ciphertext may differ from the authoritative output_item.done.
  const comparable = (items: unknown[]) => hash(sorted(items.map((item) =>
    record(item) && item.type === "reasoning" ? { ...item, encrypted_content: null } : item)));
  return comparable(a) === comparable(b);
}

function activeCheckpoint(ctx: ExtensionContext): Checkpoint | ExplicitCheckpoint | undefined {
  const entry = ctx.sessionManager.buildSessionProjection().entries
    .find((item) => item.sourceEntry.type === "compaction" && item.messages.length > 0)?.sourceEntry;
  if (entry?.type !== "compaction" || !record(entry.details)) return undefined;
  const d = entry.details;
  if (d.kind === EXPLICIT && typeof d.model === "string" && typeof d.identity === "string" &&
      d.summary === entry.summary && d.firstKeptEntryId === entry.firstKeptEntryId &&
      Array.isArray(d.retained) && d.retained.length <= 8 &&
      d.retained.every(t => typeof t === "string" && t.length <= 16384) &&
      d.retained.join("").length <= 16384 && validOutput(d.replay) && d.replay.length === 1 &&
      d.replay[0]?.type === "compaction" && bytes(d) <= MAX_BYTES) return d as unknown as ExplicitCheckpoint;
  if (d.kind !== KIND || typeof d.model !== "string" || typeof d.identity !== "string" ||
      typeof d.summary !== "string" || d.summary !== entry.summary ||
      typeof d.assistantEntryId !== "string" || entry.firstKeptEntryId !== d.assistantEntryId ||
      typeof d.assistantHash !== "string" || !Array.isArray(d.outputHashes) ||
      d.outputHashes.length > MAX_ITEMS || !d.outputHashes.every((v) => typeof v === "string") ||
      !validOutput(d.replay) || d.replay[0]?.type !== "compaction" ||
      d.replay.slice(1).some((item) => item.type === "compaction")) return undefined;
  return d as unknown as Checkpoint;
}

function supports(model: Model<any> | undefined): model is ResponsesModel {
  if (!model || !/^gpt-(5|6)([.-]|$)/.test(model.id)) return false;
  return (model.provider === "openai" && model.api === "openai-responses" &&
      model.baseUrl === "https://api.openai.com/v1") ||
    (model.provider === "openai-codex" && model.api === "openai-codex-responses" &&
      model.baseUrl === "https://chatgpt.com/backend-api");
}

async function resolve(ctx: ExtensionContext, model: ResponsesModel) {
  const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
  if (!auth.ok || !auth.apiKey || (auth.baseUrl !== undefined && auth.baseUrl !== model.baseUrl)) return undefined;
  // These are provider-issued, high-entropy bearer credentials, not passwords.
  // Use credential material (including potentially secret headers) as the HMAC
  // key, and only non-secret routing/auth-mode metadata as its message.
  // Rotation invalidates replay, including OAuth refresh. Never persist the key
  // or infer account identity from unverified JWT claims.
  const key = JSON.stringify([auth.apiKey, sorted(auth.headers ?? {}), sorted(model.headers ?? {})]);
  const authMode = ctx.modelRegistry.isUsingOAuth(model) ? "oauth" : "api-key";
  // Each allowed endpoint identifies exactly one provider/API pair. Retain the
  // original public route's v1 binding so saved checkpoints still replay.
  const identity = createHmac("sha256", key)
    .update(JSON.stringify([KIND, model.id, model.baseUrl, authMode])).digest("hex");
  return { identity, apiKey: auth.apiKey, headers: auth.headers, env: auth.env };
}

function summaryText(item: unknown): string | undefined {
  if (!record(item) || item.role !== "user" || !Array.isArray(item.content) || item.content.length !== 1) return;
  const part = item.content[0];
  return record(part) && part.type === "input_text" && typeof part.text === "string" ? part.text : undefined;
}

function summaryIndex(input: unknown[], summary: string): number {
  // Match the exact Pi-generated summary, not arbitrary user text containing a marker.
  const wrapped = `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${summary}\n</summary>`;
  const indices = input.flatMap((item, index) => summaryText(item) === wrapped ? [index] : []);
  return indices.length === 1 ? indices[0]! : -1;
}

function replay(payload: Item, checkpoint: Checkpoint | ExplicitCheckpoint, ctx: ExtensionContext, preserveInline = false): Item | undefined {
  if (!Array.isArray(payload.input)) return undefined;
  const index = summaryIndex(payload.input, checkpoint.summary);
  if (index < 0) return undefined;
  if (checkpoint.kind === EXPLICIT) {
    const retained = checkpoint.retained.map(text => ({ role: "user", content: [{ type: "input_text", text }] }));
    const prefix = payload.input.slice(0, index);
    if (preserveInline) return { ...payload, input: [
      ...prefix, ...retained, ...structuredClone(checkpoint.replay), ...payload.input.slice(index + 1),
    ] };
    const inline = (item: unknown) => record(item) && item.type === "additional_tools";
    return { ...payload, input: [...prefix.filter(item => !inline(item)), ...retained,
      ...structuredClone(checkpoint.replay), ...prefix.filter(inline), ...payload.input.slice(index + 1)] };
  }
  const projected = ctx.sessionManager.buildSessionProjection().entries
    .find((entry) => entry.sourceEntry.id === checkpoint.assistantEntryId);
  if (projected?.messages.length !== 1 || hash(projected.messages[0]) !== checkpoint.assistantHash) return undefined;
  let start = index + 1;
  while (start < payload.input.length && record(payload.input[start]) &&
      payload.input[start].type === "configuration_update" && reasoningUpdate(payload.input[start])) start++;
  const effortUpdates = payload.input.slice(index + 1, start);
  const serialized = payload.input.slice(start, start + checkpoint.outputHashes.length);
  if (serialized.length !== checkpoint.outputHashes.length ||
      serialized.some((item, i) => outputHash(item) !== checkpoint.outputHashes[i])) return undefined;
  // A checkpoint does not restore inline tool declarations that preceded it.
  // Pi 1.4 sends the initial loadout in additional_tools, not top-level tools.
  // Reintroduce those exact current declarations after the checkpoint and before
  // its output suffix. Preserve later tool changes/results and top-level tools.
  const prefix = payload.input.slice(0, index);
  const [saved, ...suffix] = structuredClone(checkpoint.replay);
  if (preserveInline) return { ...payload, input: [
    ...prefix, saved, ...effortUpdates, ...suffix, ...payload.input.slice(start + serialized.length),
  ] };
  const inlineTools = (item: unknown) => record(item) && item.type === "additional_tools";
  return { ...payload, input: [
    ...prefix.filter((item) => !inlineTools(item)),
    saved,
    ...prefix.filter(inlineTools),
    ...effortUpdates,
    ...suffix,
    ...payload.input.slice(start + serialized.length),
  ] };
}

/** Pi emits exact reasoning-effort updates at turn boundaries. Keep them
 * chronological; other configuration shapes remain unsupported/fail-closed.
 * The effort value is the model's own vocabulary (Pi 1.5 adds `max`), so any
 * bounded token is accepted: an allowlist would silently disable compaction
 * whenever a model gains a new effort level. The server validates the value. */
function reasoningUpdate(item: Item): boolean {
  return Object.keys(item).length === 2 && record(item.reasoning) &&
    Object.keys(item.reasoning).length === 1 &&
    typeof item.reasoning.effort === "string" && /^[a-z][a-z0-9_-]{0,31}$/.test(item.reasoning.effort);
}

/**
 * The public API rejects any request that combines `context_management` with a
 * `configuration_update` input item (live HTTP 400, `unsupported_value`). Pi
 * 1.4-1.5 sends the current effort as the last update, already mapped to the
 * model's API vocabulary, with a fixed top-level `reasoning.effort`. Remove the
 * updates and send the latest effort as `reasoning.effort` instead. Every
 * compacted request is rewritten the same way, so its input prefix stays stable.
 * Returns undefined when an update carries anything that cannot be hoisted.
 */
function hoistEffort(payload: Item): Item | undefined {
  if (!Array.isArray(payload.input)) return undefined;
  const isUpdate = (item: unknown) => record(item) && item.type === "configuration_update";
  const updates = payload.input.filter(isUpdate) as Item[];
  if (updates.length === 0) return payload;
  if (!updates.every(reasoningUpdate) || (payload.reasoning != null && !record(payload.reasoning))) return undefined;
  const effort = (updates.at(-1)!.reasoning as Item).effort;
  return { ...payload, input: payload.input.filter((item) => !isUpdate(item)),
    reasoning: { ...(record(payload.reasoning) ? payload.reasoning : {}), effort } };
}

/** The live 400 for `configuration_update` together with `context_management`. */
function rejectedCombination(message: unknown): boolean {
  return typeof message === "string" && message.includes("configuration_update") &&
    message.includes("not supported with compaction");
}

function persistent(item: Item): boolean {
  if (record(item.reasoning) && item.reasoning.effort === "persistent") return true;
  const experimental = record(item.reasoning) && item.reasoning.experimental;
  return record(experimental) && experimental.persistent != null;
}

function deadline(payload: Item): boolean {
  return persistent(payload) || (Array.isArray(payload.input) && payload.input.some((item) =>
    record(item) && (item.type === "reasoning_deadline" || (item.type === "configuration_update" && persistent(item)))));
}

function incompatible(payload: Item, supportedInline = false): boolean {
  return payload.previous_response_id != null || payload.conversation != null ||
    payload.context_management != null || payload.truncation != null ||
    payload.background === true || payload.generate === false ||
    (record(payload.multi_agent) && payload.multi_agent.enabled === true) ||
    !Array.isArray(payload.input) ||
    payload.input.some((item) => record(item) &&
      // Automatic server compaction can discard these declarations during the
      // same response, before turn_end/replay can repair tool availability.
      ((!supportedInline && item.type === "additional_tools") ||
        (item.type === "configuration_update" && !reasoningUpdate(item)) || item.type === "compaction_trigger"));
}

function fallbackSummary(entries: SessionEntry[], ctx: ExtensionContext, portable: ReturnType<typeof createHandoff>["cached"]): string {
  const projection = ctx.sessionManager.buildSessionProjection();
  const ids = new Set(entries.map((entry) => entry.id));
  const messages = projection.entries.filter((entry) => ids.has(entry.sourceEntry.id))
    .flatMap((entry) => entry.messages).filter((message) => {
      if (message.role === "system") return false;
      if (message.role !== "custom") return true;
      if (message.customType === "pi-goal-context") return false;
      // @narumitw/pi-goal sends these one-turn instructions as hidden custom messages.
      // Once serialized as text, the Goal extension can no longer filter them.
      if (message.customType !== "pi-goal-continuation" && message.customType !== "goal-summary") return true;
      return message.display !== false || !record(message.details) || typeof message.details.goalId !== "string";
    });
  return excerpt(convertToLlm(messages.map(m => m.role === "compactionSummary"
    ? { ...m, summary: portable(ctx, m.summary) ?? m.summary } : m)));
}

function excerpt(messages: ReturnType<typeof convertToLlm>, kind = KIND): string {
  const text = serializeConversation(messages);
  const content = text.length > 12_000 ? `${text.slice(0, 4000)}\n[Excerpt omitted]\n${text.slice(-8000)}` : text;
  return `[${kind}:${randomUUID()}]\nProvider checkpoint; the following is only a bounded readable fallback, not a full summary.\n${content}`;
}

/**
 * Ask the configured provider to serialize, then stop at its public onPayload
 * boundary. Never resolve host files or reproduce its private serializer.
 * The dummy credential, throwing fetch and zero retries prohibit inference,
 * even if a future host accidentally continues past the payload callback.
 */
async function serializedAssistant(ctx: ExtensionContext, message: AssistantMessage): Promise<unknown[] | undefined> {
  if (!supports(ctx.model) || ctx.signal?.aborted) return;
  const provider = ctx.modelRegistry.getProvider(ctx.model.provider);
  if (!provider) return;
  const system = getCurrentSystemMessage(ctx.sessionManager.buildSessionProjection().messages);
  const controller = new AbortController();
  const stop = new Error("Serialization only; no provider request allowed");
  let input: unknown[] | undefined;
  let fetchAttempted = false;
  const result = await provider.streamSimple(ctx.model, normalizeContext({
    messages: [...(system ? [system] : []), message],
  }), {
    // Not an API key. No real credential is resolved or sent by this dry run.
    apiKey: ctx.model.api === "openai-codex-responses" ? CODEX_PLACEHOLDER : "serialization-only",
    transport: "sse", // Keep even a missing payload callback behind the throwing fetch.
    signal: controller.signal,
    cacheRetention: "none",
    maxRetries: 0,
    fetch: async () => { fetchAttempted = true; throw stop; },
    onPayload: (payload) => {
      if (record(payload) && Array.isArray(payload.input) && bytes(payload.input) <= MAX_BYTES) {
        input = structuredClone(payload.input);
      }
      controller.abort();
      throw stop;
    },
  }).result();
  return result.stopReason === "aborted" && !fetchAttempted && !ctx.signal?.aborted ? input : undefined;
}

/** Public Pi hooks only. No provider replacement, synthetic model turn, or private registry access. */
export function registerAutomaticCompaction(pi: ExtensionAPI): void {
  pi.registerFlag("server-compaction", { type: "boolean", default: true,
    description: "Server-side compaction on eligible OpenAI and Codex Responses requests (default: on)" });
  pi.registerFlag("server-compaction-threshold", { type: "string",
    description: "Server compaction threshold in tokens (>=1000; default: 60% of Pi's trigger)" });
  let override: { enabled: boolean; threshold?: number } | undefined;
  let inTurn = false;
  let compacting = false;
  let attempt: Attempt | undefined;
  let blocked = false;
  let warmingModel: string | undefined;
  let currentToolNames: string[] | undefined;
  let retryEntry: string | undefined;
  let retryNotified = false;
  let restricted = false;
  const modelKey = (model: Model<any>) => JSON.stringify([model.provider, model.api, model.id, model.baseUrl]);

  const enabled = () => override?.enabled ?? pi.getFlag("server-compaction") === true;
  const stopSafety = pi.events?.on?.("pi-openai-transport:input-safety:v1", value => {
    if (record(value) && typeof value.reply === "function") {
      value.reply("server-compaction", { context_with_system: 1, before_provider_request: 1 });
    }
  });
  const routes = { supports, resolve, validOutput, sameOutput };
  const handoff = createHandoff(pi, { ...routes, hash, checkpoint: activeCheckpoint,
    enabled: () => enabled() && preferences(pi).portableHandoff });
  const reset = (_event: unknown, ctx: ExtensionContext) => {
    restricted = false;
    handoff.clear();
    explicit.clear();
    inTurn = false;
    compacting = false;
    attempt = undefined;
    blocked = false;
    warmingModel = undefined;
    currentToolNames = undefined;
    retryEntry = undefined;
    retryNotified = false;
    override = undefined;
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === CONFIG && record(entry.data) &&
          typeof entry.data.enabled === "boolean") {
        override = { enabled: entry.data.enabled,
          ...(Number.isSafeInteger(entry.data.threshold) && Number(entry.data.threshold) >= 1000
            ? { threshold: Number(entry.data.threshold) } : {}) };
      }
    }
  };
  pi.on("session_start", reset);
  pi.on("session_tree", reset);
  pi.on("model_select", () => { handoff.clear(); restricted = false; blocked = false; });
  pi.on("session_shutdown", () => {
    stopSafety?.();
    handoff.clear(); explicit.clear(); attempt = undefined; inTurn = false; warmingModel = undefined;
  });
  pi.on("turn_start", () => { inTurn = true; attempt = undefined; currentToolNames = undefined; retryEntry = undefined; });
  pi.on("session_before_compact", async (event, ctx) => {
    compacting = true;
    attempt = undefined;
    const previous = event.preparation.previousSummary;
    if (previous && !event.signal.aborted) {
      // Automatic preflight can replace the checkpoint before the first turn.
      // Manual commands never initiate a separate handoff request.
      const session = ctx.sessionManager.getSessionId();
      const model = ctx.model && modelKey(ctx.model);
      const portable = event.reason !== "manual" || explicit.preflighting()
        ? await handoff.get(ctx, previous, event.signal) : handoff.cached(ctx, previous);
      if (session !== ctx.sessionManager.getSessionId() || model !== (ctx.model && modelKey(ctx.model))) return { cancel: true };
      if (portable) event.preparation.previousSummary = portable;
    }
    return explicit.before(event, ctx);
  });
  pi.on("session_compact", () => { handoff.clear(); explicit.clear(); compacting = false; });
  pi.on("session_compact_failed", () => { compacting = false; });
  pi.on("agent_end", () => { inTurn = false; attempt = undefined; });
  pi.on("context_with_system", async (event, ctx) => {
    if (!inTurn || compacting) return;
    if (enabled() && supports(ctx.model)) {
      currentToolNames = getCurrentSystemMessage(event.messages)?.toolsAdded?.map(tool => tool.name);
    }
    const summaries = event.messages.filter(m => m.role === "compactionSummary");
    const original = summaries[0];
    if (summaries.length !== 1 || !original) return;
    const summary = await handoff.get(ctx, original.summary, ctx.signal, event.messages);
    if (summary) return { messages: event.messages.map(m => m === original ? { ...original, summary } : m) };
  });
  // Warming replays the previous request. Stop only if that actual request used
  // automatic compaction, even if the user subsequently switched the toggle off.
  // Other providers and requests skipped by the compatibility guard are unchanged.
  pi.on("cache_warming_decision", (_event, ctx) =>
    ctx.model && warmingModel === modelKey(ctx.model) ? { action: "stop" } : undefined);

  pi.registerCommand("server-compaction", {
    description: "Server compaction: on [tokens], off, status. Use /compact server or /compact local.",
    handler: async (args, ctx) => {
      const [action = "status", raw, ...extra] = args.trim() ? args.trim().split(/\s+/) : [];
      if (!["on", "off", "status"].includes(action) || extra.length > 0 ||
          (raw !== undefined && (action !== "on" || !/^\d+$/.test(raw) ||
            !Number.isSafeInteger(Number(raw)) || Number(raw) < 1000))) {
        if (ctx.hasUI) ctx.ui.notify("Use /server-compaction on [tokens >=1000], off, or status", "warning");
        return;
      }
      if (action !== "status") {
        await ctx.waitForIdle();
        explicit.clear();
        override = { enabled: action === "on", ...(raw ? { threshold: Number(raw) } : {}) };
        pi.appendEntry(CONFIG, override);
        blocked = false;
      }
      const note = !supports(ctx.model) ? " (unavailable for the current provider/model)"
        : restricted ? " (incompatible request)" : blocked ? " (in-stream paused after an unsuccessful request)" : "";
      const prefs = preferences(pi);
      const available = enabled() && !restricted && supports(ctx.model);
      const automatic = available && pi.getSettings().compaction?.enabled !== false;
      const background = automatic && prefs.background !== "off" && ctx.isProjectTrusted() ? prefs.background : "off";
      if (ctx.hasUI) ctx.ui.notify(`Server compaction: ${enabled() ? "on" : "off"}${note}. ` +
        `/compact: ${available ? prefs.manual : "local"} · ` +
        `Server recovery: ${automatic && prefs.recovery ? "on" : "off"} · Background: ${background} · ` +
        `Portable handoff: ${enabled() && prefs.portableHandoff && ctx.isProjectTrusted() ? "on" : "off"}. ` +
        (available ? "Use /compact server or /compact local." : "Use /compact local."), "info");
    },
  });

  pi.on("before_provider_request", async (event, ctx) => {
    if (inTurn && !compacting) warmingModel = undefined;
    const model = ctx.model;
    if (!supports(model) || !record(event.payload) || event.payload.model !== model.id) return;
    let payload = event.payload;
    // Never splice a conventional checkpoint into a deadline-bearing history.
    let hasDeadline = deadline(payload);
    if (!hasDeadline && inTurn && !compacting) {
      pi.events?.emit("pi-goal:persistence-query:v1", {
        sessionId: ctx.sessionManager.getSessionId(), provider: model.provider, model: model.id,
        reply(mode: unknown) { if (mode === "openai" || mode === "codex") hasDeadline = true; },
      });
    }
    if (inTurn && !compacting) restricted = hasDeadline || incompatible(payload, true);
    if (hasDeadline || payload.previous_response_id != null || payload.conversation != null) return;
    const checkpoint = activeCheckpoint(ctx);
    const settings = pi.getSettings().compaction;
    const perModel = settings?.modelOverrides?.[`${model.provider}/${model.id}`];
    const reserve = perModel?.reserveTokens ?? settings?.reserveTokens ?? 16_384;
    const trigger = model.contextWindow - reserve;
    const raw = override?.threshold ?? pi.getFlag("server-compaction-threshold");
    const threshold = raw === undefined ? Math.floor(trigger * 0.6) : Number(raw);
    const validThreshold = Number.isSafeInteger(threshold) && threshold >= 1000 && threshold < trigger;
    // OpenAI rejects response.steer whenever context_management is set,
    // even far below the threshold. Give the boundary request to compaction
    // when Pi's estimate reaches the threshold or is unknown. A successor
    // already started by OpenAI must keep its parent's request projection.
    let live = false;
    if (enabled() && inTurn && !compacting && !blocked && validThreshold && !incompatible(payload, true)) {
      pi.events?.emit("pi-openai-transport:steering-query:v1", {
        sessionId: ctx.sessionManager.getSessionId(), provider: model.provider, model: model.id,
        reply(mode: unknown) {
          if (mode === "successor") live = true;
          if (mode !== "live") return;
          const tokens = ctx.getContextUsage()?.tokens;
          if (tokens != null && tokens >= 0 && tokens < threshold) live = true;
        },
      });
    }
    if (live && !checkpoint) return;
    const snapshot = !live && enabled() && !blocked && inTurn && !compacting && validThreshold && !incompatible(payload, true)
      ? hybridTools(payload, currentToolNames)
      : undefined;
    // Disabled mode with no saved checkpoint must not cause extra auth resolution.
    if (!checkpoint && (!enabled() || blocked || !inTurn || compacting || incompatible(payload, !!snapshot))) return;
    const credential = (await resolve(ctx, model))?.identity;
    if (!ctx.model || modelKey(ctx.model) !== modelKey(model)) return;
    if (inTurn && !compacting && checkpoint && checkpoint.identity !== credential &&
        Array.isArray(payload.input) && summaryIndex(payload.input, checkpoint.summary) >= 0) {
      handoff.warn(ctx, checkpoint.summary);
    }
    if (!credential) return;
    if (snapshot) payload = snapshot;
    if (checkpoint && checkpoint.identity === credential && checkpoint.model === model.id) {
      payload = replay(payload, checkpoint, ctx, !!snapshot) ?? payload;
    }
    // Do not configure standalone summarization, cache warming, or foreign nested calls.
    if (live || !enabled() || blocked || !inTurn || compacting || incompatible(payload, !!snapshot) || !validThreshold) return payload;
    const hoisted = hoistEffort(payload);
    if (!hoisted) return payload;
    payload = hoisted;
    attempt = { sessionId: ctx.sessionManager.getSessionId(), provider: model.provider, api: model.api,
      model: model.id, identity: credential,
      leafId: ctx.sessionManager.getLeafId(), invalid: false, completed: false,
      items: new Map(), itemBytes: 0, started: performance.now() };
    warmingModel = modelKey(model);
    return { ...payload, store: false, stream: true,
      context_management: [{ type: "compaction", compact_threshold: threshold }] };
  });

  // turn_end cannot continue after an error response; agent_before_settle can.
  // Remove the failed response from context and ask for one more request, which
  // resends the same user turn. `blocked` keeps context_management off it.
  pi.on("agent_before_settle", (event, ctx) => {
    const target = retryEntry;
    retryEntry = undefined;
    if (!target || event.outcome !== "error" || ctx.signal?.aborted) return;
    const branch = ctx.sessionManager.getBranch();
    const index = branch.findIndex((entry) => entry.id === target);
    if (index < 0 || branch.slice(index + 1).some((entry) => entry.type !== "custom")) return;
    if (ctx.hasUI && !retryNotified) {
      retryNotified = true;
      ctx.ui.notify("OpenAI rejected server compaction together with a reasoning-effort update. Server compaction is paused for this session; retrying the turn without it. Pi compaction remains available.", "warning");
    }
    return { entries: [...event.entries, { type: "context_edit", targetId: target, replacement: null }], continue: true };
  });

  pi.on("after_provider_response", event => {
    if (attempt) attempt.httpStatus = event.status;
  });

  pi.on("provider_stream_event", (event) => {
    if (!attempt || event.provider !== attempt.provider || event.api !== attempt.api ||
        event.model !== attempt.model || !record(event.data)) return;
    const data = event.data;
    if (attempt.invalid) return;
    if (data.type === "response.created") {
      if (!record(data.response) || typeof data.response.id !== "string" || attempt.responseId) {
        attempt.invalid = true;
      } else attempt.responseId = data.response.id;
    }
    if (["error", "response.failed", "response.incomplete"].includes(String(data.type))) attempt.invalid = true;
    if (data.type === "response.output_item.done") {
      const index = data.output_index;
      if (!Number.isSafeInteger(index) || Number(index) < 0 || Number(index) >= MAX_ITEMS ||
          attempt.items.has(Number(index)) || !validOutput([data.item]) || attempt.completed) {
        attempt.invalid = true;
        return;
      }
      attempt.itemBytes += bytes(data.item);
      if (attempt.itemBytes > MAX_BYTES) {
        attempt.invalid = true;
        attempt.items.clear();
        return;
      }
      attempt.items.set(Number(index), structuredClone(data.item as Item));
    }
    // Pi emits the raw Codex event here, before normalizing its terminal alias.
    if (data.type !== "response.completed" &&
        !(attempt.api === "openai-codex-responses" && data.type === "response.done")) return;
    const response = data.response;
    if (!record(response) || response.status !== "completed" || typeof response.id !== "string" ||
        (attempt.responseId !== undefined && response.id !== attempt.responseId) || attempt.completed ||
        !Array.isArray(response.output)) {
      attempt.invalid = true;
      return;
    }
    // The live subscription route leaves response.completed.output empty. Done
    // items carry the authoritative encrypted content; never use item.added.
    const streamed = [...attempt.items].sort(([a], [b]) => a - b);
    const output = streamed.length > 0 ? streamed.map(([, item]) => item) : response.output;
    if (streamed.some(([index], position) => index !== position) || !validOutput(output) ||
        (streamed.length > 0 && response.output.length > 0 &&
          (!validOutput(response.output) || !sameOutput(response.output, output)))) {
      attempt.invalid = true;
      return;
    }
    attempt.completed = true;
    attempt.responseId = response.id;
    attempt.output = structuredClone(output);
    attempt.items.clear();
  });

  pi.on("turn_end", async (event, ctx) => {
    const current = attempt;
    attempt = undefined;
    inTurn = false;
    if (!current) return;
    if (event.outcome !== "completed" || current.invalid || !current.completed || !current.output) {
      if (event.outcome === "aborted" || (event.outcome === "error" && event.message.role === "assistant" &&
          transientFailure(current.httpStatus, event.message.errorMessage))) return;
      blocked = true;
      // The API rejected our context_management together with an effort update
      // (for example one added by a later extension). That 400 is free and the
      // turn produced nothing, so agent_before_settle retries it once without
      // context_management. Every other failure is not retried.
      if (current.httpStatus === 400 && !current.responseId && !current.items.size &&
          event.outcome === "error" && event.message.role === "assistant" &&
          rejectedCombination(event.message.errorMessage)) retryEntry = event.messageEntryId;
      return;
    }
    if (ctx.sessionManager.getSessionId() !== current.sessionId || !supports(ctx.model) ||
        ctx.model.provider !== current.provider || ctx.model.api !== current.api || ctx.model.id !== current.model ||
        event.message.role !== "assistant" || event.message.provider !== current.provider ||
        event.message.api !== current.api || event.message.model !== current.model ||
        !["stop", "toolUse"].includes(event.message.stopReason)) return;
    if (event.message.responseId && event.message.responseId !== current.responseId) return;
    const output = current.output;
    let last = -1;
    for (let i = 0; i < output.length; i++) if (output[i]!.type === "compaction") last = i;
    if (last < 0) return;
    // Pending context changes by another turn-end extension must win over our snapshot.
    if (event.entries.length > 0) return;
    const branch = ctx.sessionManager.getBranch();
    const anchor = branch.findIndex((entry) => entry.id === event.messageEntryId);
    const requestLeaf = branch.findIndex((entry) => entry.id === current.leafId);
    if (anchor < 0 || requestLeaf < 0 || requestLeaf >= anchor ||
        branch.slice(requestLeaf + 1, anchor).some((entry) => entry.type !== "custom")) return;
    const stored = branch[anchor];
    if (stored?.type !== "message" || hash(stored.message) !== hash(event.message)) return;
    const hashes = output.filter((item) => item.type !== "compaction").map(outputHash);
    if (hashes.some((value) => value === undefined)) return;
    // Prove Pi's persisted assistant still represents the observed provider
    // output before discarding any history. In particular, message_end redaction
    // must not later be undone by replaying an unredacted raw suffix.
    try {
      const normalized = await serializedAssistant(ctx, event.message);
      if (!normalized) return;
      const actualHashes = normalized.map(outputHash).filter((value) => value !== undefined);
      if (hash(actualHashes) !== hash(hashes)) return;
    } catch { return; }
    const summary = fallbackSummary(branch.slice(0, anchor), ctx, handoff.cached);
    const details: Checkpoint = {
      kind: KIND, provider: current.provider, model: current.model, identity: current.identity, summary,
      assistantEntryId: event.messageEntryId, assistantHash: hash(event.message),
      outputHashes: hashes as string[], replay: output.slice(last),
    };
    if (bytes(details) > MAX_BYTES) return;
    return { entries: [{
      type: "compaction", summary, firstKeptEntryId: event.messageEntryId, details,
      // Usage is already recorded on this ordinary assistant response. Never add it twice.
    }, { type: "custom", customType: `${KIND}:saved`, data: {
      version: 1, durationMs: Math.round(performance.now() - current.started),
      checkpointBytes: bytes(details.replay), outputItems: details.replay.length,
    } }] };
  });

  const explicit = registerExplicit(pi, {
    enabled: () => enabled() && !restricted, ...routes, portable: handoff.cached,
    summary: messages => excerpt(messages, EXPLICIT),
    prepare(payload, ctx, credential) {
      if (deadline(payload) || incompatible(payload, true)) return;
      const saved = activeCheckpoint(ctx);
      if (!saved) return { payload, retained: [] };
      if (saved.identity !== credential || saved.model !== ctx.model?.id) {
        const portable = handoff.cached(ctx, saved.summary);
        if (portable && Array.isArray(payload.input) && summaryIndex(payload.input, portable) >= 0) {
          return { payload, retained: [] };
        }
        return;
      }
      const restored = replay(payload, saved, ctx);
      if (restored) return { payload: restored, retained: saved.kind === EXPLICIT ? saved.retained : [] };
    },
  });
}
