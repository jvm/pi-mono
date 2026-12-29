import { record, withoutEffort, type Item } from "../resolver.js";

const timing = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);
const calls = new Set(["function_call", "custom_tool_call"]);
const maxBytes = 1024 * 1024;
const maxItems = 1024;
const settings = () => ({ experimental: { persistent: { deadline: "24h" } } });

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(value);
}

function utc(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

// Session entries are untrusted. Reconstruct only allowlisted timing fields
// and references. In particular never restore a message or tool payload from
// an extension entry: Pi owns that content, including edits and redactions.
function reference(item: Item): Item | undefined {
  const { type, id, call_id } = item;
  if (typeof type !== "string" || (id !== undefined && !identifier(id))) return;
  const base = id === undefined ? { type } : { type, id };
  if (type === "reasoning_deadline" && utc(item.deadline) &&
    (item.reason === "activated" || item.reason === "updated")) {
    return { ...base, deadline: item.deadline, reason: item.reason };
  }
  if (type === "current_time_reminder" && utc(item.current_time)) return { ...base, current_time: item.current_time };
  if (type === "message" || type === "reasoning") return id ? base : undefined;
  if (!identifier(call_id)) return;
  if (calls.has(type) || type === "clock_call") return { ...base, call_id };
  if (type === "clock_call_output" && utc(item.output)) return { ...base, call_id, output: item.output };
}

// Some streams leave response.completed.output empty. Keep only the same
// allowlisted references as the checkpoint, never arguments or ciphertext.
export class StreamOutput {
  private items = new Map<number, Item>();
  private invalid = false;

  add(index: unknown, raw: unknown) {
    if (this.invalid) return;
    const item = record(raw) && reference(raw);
    if (!item || typeof index !== "number" || !Number.isInteger(index) || index < 0 ||
      index >= maxItems || this.items.has(index)) {
      this.invalid = true;
      this.items.clear();
      return;
    }
    this.items.set(index, item);
  }

  finish(output: unknown): unknown {
    if (!Array.isArray(output) || output.length || this.invalid) return output;
    const ordered: Item[] = [];
    for (let index = 0; index < this.items.size; index++) {
      const item = this.items.get(index);
      if (!item) return;
      ordered.push(item);
    }
    return ordered;
  }
}

// Pi keeps normal assistant items but drops hosted timing items. Anchor each
// completed output to its own tool calls, never to an absolute input offset.
export class OpenAIWindow {
  private batches: { output: Item[]; visible: Item[]; anchor: number; renew?: boolean }[] = [];
  private bytes = 0;
  private renewing = false;
  private deadline?: Item;

  get cutoff() { return this.deadline ? Date.parse(String(this.deadline.deadline)) : undefined; }
  get latest() { return this.batches.at(-1)?.output; }
  get length() { return this.batches.length; }
  get pendingRenewal() { return this.renewing; }

  renew(): boolean {
    const last = this.batches.at(-1);
    if (!last) return false;
    last.renew = true;
    this.renewing = true;
    return true;
  }

  capture(items: unknown): boolean {
    if (!Array.isArray(items) || !items.length || items.length > maxItems || this.batches.length >= 512) return false;
    const output: Item[] = [];
    const visible: Item[] = [];
    const clocks = new Set<string>();
    let update: Item | undefined;
    for (const raw of items) {
      const item = record(raw) && reference(raw);
      if (!item || typeof item.type !== "string") return false;
      output.push(item);
      if (item.type === "reasoning_deadline") {
        if (update || (this.renewing ? item.reason !== "updated" :
          item.reason !== "activated" || (this.deadline && item.deadline !== this.deadline.deadline))) return false;
        update = item;
      }
      if (item.type === "clock_call") clocks.add(String(item.call_id));
      if (item.type === "clock_call_output" && !clocks.delete(String(item.call_id))) return false;
      if (timing.has(item.type)) continue;
      visible.push(item);
    }
    const anchor = visible.findIndex(i => calls.has(String(i.type)));
    if (clocks.size || ((!this.deadline || this.renewing) && !update) || anchor < 0) return false;
    const bytes = Buffer.byteLength(JSON.stringify(output));
    if (this.bytes + bytes > maxBytes) return false;
    this.bytes += bytes;
    this.deadline = update ?? this.deadline;
    this.renewing = false;
    this.batches.push({ output, visible, anchor });
    return true;
  }

  request(payload: Item, input: Item[], results?: { saved: Set<string>; compacted: Set<string> }): Item | undefined {
    if (!this.renewing && this.cutoff && this.cutoff <= Date.now()) return;
    const tools = payload.tools ?? [];
    const include = payload.include ?? [];
    if (!Array.isArray(tools) || !Array.isArray(include)) return;
    const history: Item[] = [];
    const positions = new Map<string, number>();
    const ids = new Set(input.map(i => i.id));
    for (const [index, item] of input.entries()) {
      if (!item.call_id) continue;
      const id = `${item.type}:${item.call_id}`;
      if (positions.has(id)) return;
      positions.set(id, index);
    }
    let cursor = 0;
    let trimmedDeadline: Item | undefined;
    const unexpected = (item: Item) => item.role === "assistant" || item.type === "reasoning" || calls.has(String(item.type));
    for (const [batch, { output, visible, anchor, renew }] of this.batches.entries()) {
      const call = visible[anchor];
      if (!call.call_id) return;
      const index = positions.get(`${call.type}:${call.call_id}`) ?? -1;
      // Only a real compaction with saved results can retire a whole prefix.
      // A partial exchange, missing result, or merely edited context cannot.
      if (index < 0 && !cursor && !(renew && batch === this.length - 1) && visible.every(i => calls.has(String(i.type))
        ? results?.compacted.has(String(i.call_id)) && !positions.has(`${i.type}:${i.call_id}`) &&
          !positions.has(`${i.type}_output:${i.call_id}`)
        : !ids.has(i.id))) {
        trimmedDeadline = output.find(i => i.type === "reasoning_deadline") ?? trimmedDeadline;
        continue;
      }
      const start = index - anchor;
      if (start < cursor || !visible.every((item, n) => {
        const actual = input[start + n];
        if (actual?.type !== item.type) return false;
        return calls.has(String(item.type)) ? item.call_id === actual.call_id && (!item.id || item.id === actual.id) :
          !!item.id && item.id === actual.id;
      })) return;
      for (let i = cursor; i < start; i++) {
        if (batch > 0 && unexpected(input[i])) return;
        history.push(input[i]);
      }
      let n = start;
      for (const item of output) history.push(timing.has(String(item.type)) ? item : input[n++]);
      cursor = start + visible.length;
      let end = cursor;
      for (const item of visible) {
        if (!calls.has(String(item.type))) continue;
        if (results && !results.saved.has(String(item.call_id))) return;
        const result = positions.get(`${item.type}_output:${item.call_id}`) ?? -1;
        if (result < cursor) return;
        end = Math.max(end, result + 1);
      }
      while (cursor < end) {
        if (unexpected(input[cursor])) return;
        history.push(input[cursor++]);
      }
      if (renew) history.push({ type: "configuration_update", reasoning: settings() });
    }
    // A final answer followed by user input implicitly starts a new 24h
    // window. Never continue across another assistant's unsaved output.
    if (this.length && input.slice(cursor).some(unexpected)) return;
    if (trimmedDeadline) history.unshift(trimmedDeadline);
    return {
      ...payload, store: false, input: withoutEffort(history.concat(input.slice(cursor))),
      reasoning: settings(),
      tools: tools.some(t => t?.type === "clock") ? tools : [...tools, { type: "clock" }],
      include: [...new Set([...include, "reasoning.encrypted_content"])],
    };
  }
}
