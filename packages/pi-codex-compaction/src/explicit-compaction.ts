import { normalizeContext, type Model, type ProviderHeaders } from "@earendil-works/pi-ai";
import {
  convertToLlm, estimateTokens, getLatestCompactionEntry, type CompactionResult, type ExtensionAPI, type ExtensionContext,
  type ProjectedSessionEntry, type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

type Item = Record<string, unknown>;
type Route = Model<"openai-responses" | "openai-codex-responses">;
export const EXPLICIT = "pi-codex-compaction:explicit:v1";
export interface ExplicitCheckpoint {
  kind: typeof EXPLICIT;
  identity: string;
  model: string;
  firstKeptEntryId: string;
  summary: string;
  replay: Item[];
  retained: string[];
}

interface Hooks {
  enabled(): boolean;
  supports(model: ExtensionContext["model"]): model is Route;
  resolve(ctx: ExtensionContext, model: Route): Promise<{
    identity: string; apiKey: string; headers?: ProviderHeaders; env?: Record<string, string>;
  } | undefined>;
  prepare(payload: Item, ctx: ExtensionContext, identity: string): { payload: Item; retained: string[] } | undefined;
  validOutput(items: unknown): boolean;
  summary(messages: ReturnType<typeof convertToLlm>): string;
}

function object(value: unknown): value is Item {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

export function preferences(pi: ExtensionAPI) {
  // Pi merges project settings only when trusted. Do not read project files.
  const config = pi.getSettings();
  const raw = (config as { serverCompaction?: unknown }).serverCompaction;
  const settings = object(raw) ? raw : {};
  return {
    manual: settings.manual === "local" ? "local" : "server",
    recovery: settings.recovery !== false,
    background: settings.background === "idle" || settings.background === "speculative" ? settings.background : "off",
    percent: integer(settings.backgroundPercent, 10, 95, 50),
    idleMs: integer(settings.idleSeconds, 1, 3600, 30) * 1000,
    retainUserTokens: integer(settings.retainUserTokens, 0, 4096, 0),
    maxImages: integer(settings.maxRetainedImages, 0, 64, 8),
    blockImages: config.images?.blockImages === true,
  };
}

function limits(pi: ExtensionAPI, model: Model<any>) {
  const config = pi.getSettings().compaction;
  const overrides = config?.modelOverrides?.[`${model.provider}/${model.id}`];
  return {
    trigger: model.contextWindow - (overrides?.reserveTokens ?? config?.reserveTokens ?? 16384),
    recent: overrides?.keepRecentTokens ?? config?.keepRecentTokens ?? 20000,
    auto: config?.enabled !== false,
  };
}

// Keep a verbatim suffix, never separating tool results from their assistant.
// The newest group (possibly a pending user prompt) always wins over a soft cap.
function cut(entries: ProjectedSessionEntry[], recent: number, maxImages: number, firstKept?: string) {
  let tokens = 0, images = 0, boundary = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.sourceEntry.type === "compaction" && entry.messages.length) break;
    // Pi can move the cut back over empty metadata entries.
    if (entry.sourceEntry.id === firstKept && !entry.messages.length) {
      if (boundary < entries.length) return i;
      // Overflow recovery can put the cut on the omitted failed assistant.
      // Keep the unanswered prompt (or last tool group) for Pi's retry.
      firstKept = undefined;
      recent = 0;
    }
    let start = false;
    for (const message of entry.messages) {
      if (message.role === "system") continue;
      if (!firstKept) tokens += estimateTokens(message);
      if ("content" in message && Array.isArray(message.content)) {
        images += message.content.filter(part => part.type === "image").length;
      }
      if (message.role !== "toolResult") start = true;
    }
    if (!start) continue;
    if (images > maxImages && boundary < entries.length) break;
    boundary = i;
    if (entry.sourceEntry.id === firstKept || (!firstKept && tokens >= recent)) break;
  }
  return boundary;
}

// Only retain complete, visible text requests. Do not promote tool output,
// hidden extension messages or images to instructions.
function retain(previous: string[], entries: ProjectedSessionEntry[], budget: number): string[] {
  const result: string[] = [];
  if (!budget) return result;
  function add(text: string) {
    if (!text || text.length > budget * 4 || result.includes(text)) return;
    result.push(text);
    budget -= Math.ceil(text.length / 4);
    return !budget || result.length === 8;
  }
  for (const text of previous) if (add(text)) return result;
  for (const entry of entries) {
    if (entry.sourceEntry.type !== "message") continue;
    for (const m of entry.messages) {
      if (m.role !== "user") continue;
      const text = typeof m.content === "string" ? m.content :
        m.content.length === 1 && m.content[0]?.type === "text" ? m.content[0].text : "";
      if (add(text)) return result;
    }
  }
  return result;
}

// The prefix may acquire a suffix while a speculative request runs. New edits,
// another checkpoint or a branch change invalidate the snapshot instead.
interface Snapshot {
  session: string;
  leaf: string;
  model: Route;
  settings: string;
}
interface Candidate extends Snapshot {
  result: CompactionResult<ExplicitCheckpoint>;
}

function matches(pi: ExtensionAPI, ctx: ExtensionContext, snapshot: Snapshot): boolean {
  if (ctx.sessionManager.getSessionId() !== snapshot.session || ctx.model?.id !== snapshot.model.id ||
      ctx.model.provider !== snapshot.model.provider || ctx.model.api !== snapshot.model.api ||
      ctx.model.baseUrl !== snapshot.model.baseUrl ||
      JSON.stringify([preferences(pi), limits(pi, ctx.model)]) !== snapshot.settings) return false;
  const branch = ctx.sessionManager.getBranch();
  const index = branch.findIndex(e => e.id === snapshot.leaf);
  return index >= 0 && !branch.slice(index + 1).some(e =>
    e.type === "context_edit" || e.type === "compaction" || e.type === "model_change");
}

async function generate(pi: ExtensionAPI, hooks: Hooks, ctx: ExtensionContext, model: Route,
  signal: AbortSignal, tokensBefore: number, firstKept?: string): Promise<Candidate | undefined> {
  const prefs = preferences(pi);
  const leaf = ctx.sessionManager.getLeafId();
  if (!leaf || signal.aborted) return;
  const budget = limits(pi, model);
  const snapshot = { session: ctx.sessionManager.getSessionId(), leaf, model, settings: JSON.stringify([prefs, budget]) };
  const entries = ctx.sessionManager.buildSessionProjection().entries;
  const index = cut(entries, budget.recent, prefs.maxImages, firstKept);
  const firstKeptEntryId = entries[index]?.sourceEntry.id;
  if (!firstKeptEntryId) return;
  const prefix = entries.slice(0, index);
  const messages = prefix.flatMap(e => e.messages).filter(m => {
    if (m.role === "system") return false;
    if (m.role === "custom" && !m.display) return false;
    return m.role !== "assistant" || (m.stopReason !== "error" && m.stopReason !== "aborted");
  });
  if (!messages.some(m => m.role !== "compactionSummary")) return;
  const transcript = convertToLlm(messages);
  // Direct provider calls do not run the agent's blockImages wrapper.
  if (prefs.blockImages || !model.input.includes("image")) {
    for (const [i, m] of transcript.entries()) {
      if ((m.role === "user" || m.role === "toolResult") && Array.isArray(m.content)) {
        transcript[i] = { ...m, content: m.content.map(part => part.type === "image" ?
          { type: "text" as const, text: "Image reading is disabled." } : part) };
      }
    }
  }
  const provider = ctx.modelRegistry.getProvider(model.provider);
  const auth = await hooks.resolve(ctx, model);
  if (!provider || !auth || signal.aborted || !hooks.enabled() || !matches(pi, ctx, snapshot)) return;
  // Serialize and send with the exact auth snapshot used to authorize any prior
  // checkpoint. Let Pi resolve it again before accepting the new one.
  const { identity, ...credentials } = auth;
  const endpoint = model.provider === "openai" ? "https://api.openai.com/v1/responses" :
    "https://chatgpt.com/backend-api/codex/responses";
  let sent = false, prepared = false, bad = false, complete = false;
  let retained: string[] = [];
  let responseId: string | undefined, item: Item | undefined;
  const result = await provider.streamSimple(model, normalizeContext({ messages: transcript }), {
    ...credentials, transport: "sse", maxRetries: 0, signal,
    onPayload(raw) {
      if (prepared || !object(raw) || raw.model !== model.id || !Array.isArray(raw.input)) throw Error("Unexpected route");
      const history = hooks.prepare(raw, ctx, identity);
      if (!history || !Array.isArray(history.payload.input) || !history.payload.input.length) throw Error("Ineligible history");
      retained = retain(history.retained, prefix, prefs.retainUserTokens);
      prepared = true;
      return { ...history.payload, store: false, stream: true,
        instructions: "Preserve the user's objectives, constraints, evidence, decisions and outstanding work.",
        input: [...history.payload.input, { type: "compaction_trigger" }] };
    },
    fetch(url, init) {
      if (!prepared || sent || String(url) !== endpoint || init?.method !== "POST" || signal.aborted ||
          !hooks.enabled() || !matches(pi, ctx, snapshot)) {
        throw Error("Unexpected transport");
      }
      sent = true;
      return globalThis.fetch(url, { ...init, redirect: "error",
        signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal });
    },
    onProviderStreamEvent(data) {
      if (bad || !object(data)) return;
      if (data.type === "response.created") {
        if (responseId || !object(data.response) || typeof data.response.id !== "string") bad = true;
        else responseId = data.response.id;
      } else if (data.type === "response.output_item.done") {
        if (!responseId || complete || item || data.output_index !== 0 || !object(data.item) ||
            data.item.type !== "compaction" || !hooks.validOutput([data.item])) bad = true;
        else item = structuredClone(data.item);
      } else if (data.type === "response.completed" || (model.provider === "openai-codex" && data.type === "response.done")) {
        const r = data.response;
        if (complete || !item || !object(r) || !responseId || r.id !== responseId || r.status !== "completed" ||
            !Array.isArray(r.output) || (r.output.length && (r.output.length !== 1 || !object(r.output[0]) ||
              r.output[0].type !== "compaction" || r.output[0].id !== item.id ||
              r.output[0].encrypted_content !== item.encrypted_content))) bad = true;
        complete = true;
      } else if (["response.incomplete", "response.failed", "error"].includes(String(data.type))) bad = true;
    },
  }).result();
  if (!sent || bad || !complete || !item || signal.aborted || result.stopReason !== "stop" ||
      identity !== (await hooks.resolve(ctx, model))?.identity || signal.aborted ||
      !hooks.enabled() || !matches(pi, ctx, snapshot)) return;
  const summary = hooks.summary(transcript);
  const details: ExplicitCheckpoint = { kind: EXPLICIT, identity, model: model.id, summary,
    firstKeptEntryId, replay: [item], retained };
  if (Buffer.byteLength(JSON.stringify(details)) > 4 * 1024 * 1024) return;
  return { ...snapshot, result: { summary, firstKeptEntryId, tokensBefore, usage: result.usage, details } };
}

export function registerExplicit(pi: ExtensionAPI, hooks: Hooks) {
  let idle: ReturnType<typeof setTimeout> | undefined;
  let job: { controller: AbortController; done: Promise<void> } | undefined;
  let foreground: AbortController | undefined;
  let candidate: Candidate | undefined;
  let preflight: "ready" | "needed" | undefined;
  let lastEpoch: string | undefined;
  let canPrepare = false;
  const clear = () => {
    clearTimeout(idle);
    canPrepare = false;
    job?.controller.abort();
    job = undefined;
    foreground?.abort();
    foreground = undefined;
    candidate = undefined;
  };
  pi.on("model_select", clear);

  function background(ctx: ExtensionContext) {
    const model = ctx.model;
    if (!hooks.enabled() || !hooks.supports(model) || job || foreground || candidate || !ctx.isProjectTrusted()) return;
    const prefs = preferences(pi);
    const { trigger, auto } = limits(pi, model);
    if (!auto || prefs.background === "off" || trigger <= 0) return;
    const tokens = ctx.getContextUsage()?.tokens ?? 0;
    if (tokens < trigger * prefs.percent / 100 || tokens >= trigger) return;
    // At most one optional request per checkpoint window, even on failure
    // or a long tool loop. A failed speculative attempt isn't a retry policy.
    const checkpoint = getLatestCompactionEntry(ctx.sessionManager.getBranch());
    const epoch = JSON.stringify([ctx.sessionManager.getSessionId(), checkpoint?.id]);
    if (lastEpoch === epoch) return;
    lastEpoch = epoch;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
    const done = generate(pi, hooks, ctx, model, signal, tokens).then(value => {
      if (job?.controller === controller && !signal.aborted) candidate = value;
    }).catch(() => { /* An optional request must never interrupt the session. */ }).finally(() => {
      if (job?.controller === controller) job = undefined;
    });
    job = { controller, done };
  }

  async function take(ctx: ExtensionContext, signal?: AbortSignal) {
    const ready = candidate;
    if (!ready) return;
    try {
      if (signal?.aborted || !ctx.isProjectTrusted() || !hooks.enabled() || !matches(pi, ctx, ready) ||
          ready.result.details?.identity !== (await hooks.resolve(ctx, ready.model))?.identity) return;
      if (candidate === ready && !signal?.aborted && hooks.enabled() && matches(pi, ctx, ready)) return ready.result;
    } catch { /* Discard stale preparation without interrupting an ordinary turn. */ }
    finally { if (candidate === ready) candidate = undefined; }
  }

  pi.on("agent_settled", (event, ctx) => {
    clearTimeout(idle);
    if (event.aborted) { clear(); return; }
    if (!canPrepare) return;
    canPrepare = false;
    const prefs = preferences(pi);
    if (prefs.background === "off" || !hooks.enabled() || !ctx.isProjectTrusted()) return;
    idle = setTimeout(() => {
      try {
        if (ctx.isIdle() && !ctx.hasPendingMessages()) background(ctx);
      } catch { /* A disposed session cannot use a prepared checkpoint. */ }
    }, prefs.idleMs);
    idle.unref();
  });

  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome !== "completed" || event.entries.length || ctx.signal?.aborted) { clear(); return; }
    canPrepare = true;
    if (candidate) {
      const result = await take(ctx, ctx.signal);
      if (result && !ctx.signal?.aborted) return { entries: [{ type: "compaction", ...result }] };
    }
    if (event.message.role === "assistant" && event.message.stopReason === "toolUse" &&
        preferences(pi).background === "speculative") background(ctx);
  });

  // Manual compact aborts a running agent. Only enter it at idle input admission,
  // never from a timer, before_agent_start or a running tool continuation.
  pi.on("input", async (event, ctx) => {
    clearTimeout(idle);
    const model = ctx.model;
    if (preflight || !ctx.isIdle() || event.streamingBehavior || event.text.startsWith("/") ||
        !hooks.enabled() || !hooks.supports(model)) return;
    const { trigger, auto } = limits(pi, model);
    if (!auto || trigger <= 0) return;
    const prefs = preferences(pi);
    if (candidate && !matches(pi, ctx, candidate)) candidate = undefined;
    if (!job && !candidate && !prefs.recovery) return;
    const incoming = estimateTokens({ role: "user", timestamp: 0, content: [
      { type: "text", text: event.text }, ...(prefs.blockImages ? [] : event.images ?? []),
    ] });
    const tokens = ctx.getContextUsage()?.tokens ?? ctx.sessionManager.buildSessionProjection().messages
      .reduce((sum, message) => sum + estimateTokens(message), 0);
    const needed = prefs.recovery && tokens > 0 && incoming < model.contextWindow && tokens + incoming >= trigger;
    if (job && !needed && prefs.background !== "speculative") clear();
    if (!candidate && !needed) return;
    preflight = needed ? "needed" : "ready";
    try {
      await new Promise<void>(resolve => ctx.compact({ onComplete: () => resolve(), onError: () => resolve() }));
    } finally { preflight = undefined; }
  });

  async function before(event: SessionBeforeCompactEvent, ctx: ExtensionContext) {
    const selector = event.customInstructions?.trim();
    const manual = event.reason === "manual" && !preflight;
    const explicit = manual && selector === "server";
    const prefs = preferences(pi);
    const model = ctx.model;
    const optional = preflight === "ready";
    if (event.signal.aborted) return { cancel: true };
    if ((manual && !explicit && (selector || prefs.manual === "local")) ||
        (!manual && !prefs.recovery && !candidate)) { clear(); return optional ? { cancel: true } : undefined; }
    const notify = (message: string) => { if (ctx.hasUI) ctx.ui.notify(message, "warning"); };
    if (!hooks.enabled() || !hooks.supports(model)) {
      clear();
      if (optional) return { cancel: true };
      if (explicit) {
        notify("Server compaction is off or unavailable. Use /compact local instead.");
        return { cancel: true };
      }
      return;
    }
    const leaf = ctx.sessionManager.getLeafId();
    const session = ctx.sessionManager.getSessionId();
    // If a real compaction becomes necessary during speculation, join that
    // request rather than cancelling it and immediately paying for another.
    const pending = job;
    if (pending) {
      const abort = () => pending.controller.abort();
      event.signal.addEventListener("abort", abort, { once: true });
      try { await pending.done; }
      finally { event.signal.removeEventListener("abort", abort); }
    }
    const ready = await take(ctx, event.signal);
    clear();
    if (event.signal.aborted || session !== ctx.sessionManager.getSessionId() ||
        leaf !== ctx.sessionManager.getLeafId()) return { cancel: true };
    if (ready) return { compaction: ready };
    if (optional) return { cancel: true };
    if (!manual && !prefs.recovery) return;
    if (!pending) {
      const controller = foreground = new AbortController();
      try {
        const signal = AbortSignal.any([controller.signal, event.signal, AbortSignal.timeout(180000)]);
        const value = await generate(pi, hooks, ctx, model, signal, event.preparation.tokensBefore,
          event.preparation.firstKeptEntryId);
        if (value && !signal.aborted && leaf === ctx.sessionManager.getLeafId() && matches(pi, ctx, value)) {
          return { compaction: value.result };
        }
      } catch { /* Do not expose provider errors or session contents. */ }
      finally { if (foreground === controller) foreground = undefined; }
      if (event.signal.aborted || controller.signal.aborted || session !== ctx.sessionManager.getSessionId() ||
          leaf !== ctx.sessionManager.getLeafId()) return { cancel: true };
    }
    if (explicit) {
      notify("No server checkpoint saved. History is unchanged. Try /compact local.");
      return { cancel: true };
    }
    notify("Server checkpoint unavailable. Using Pi’s standard compaction.");
  }
  return { before, clear };
}
