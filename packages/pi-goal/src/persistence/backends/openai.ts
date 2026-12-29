import { record, withoutEffort, type Item } from "../resolver.js";

const timing = new Set(["reasoning_deadline", "current_time_reminder", "clock_call", "clock_call_output"]);
const calls = new Set(["function_call", "custom_tool_call"]);
const maxBytes = 4 * 1024 * 1024;
const settings = () => ({ experimental: { persistent: { deadline: "24h" } } });

// Pi keeps normal assistant items but drops hosted timing items. Anchor each
// completed output to its own tool calls, never to an absolute input offset.
export class OpenAIWindow {
  private batches: { output: Item[]; visible: Item[]; anchor: number; renew?: boolean }[] = [];
  private bytes = 0;
  private renewing = false;
  cutoff?: number;

  renew(): boolean {
    const last = this.batches.at(-1);
    if (!last) return false;
    last.renew = true;
    this.renewing = true;
    return true;
  }

  capture(output: unknown): boolean {
    if (!Array.isArray(output) || !output.length || output.length > 1024 || !output.every(record)) return false;
    this.bytes += Buffer.byteLength(JSON.stringify(output));
    if (this.bytes > maxBytes || this.batches.length >= 512) return false;
    const visible: Item[] = [];
    for (const item of output) {
      if (typeof item.type !== "string") return false;
      if (item.type === "reasoning_deadline") {
        const time = typeof item.deadline === "string" ? Date.parse(item.deadline) : NaN;
        if (!Number.isFinite(time) || (this.cutoff !== undefined && time !== this.cutoff &&
          !(this.renewing && item.reason === "updated"))) return false;
        this.renewing = false;
        this.cutoff = time;
      }
      if (timing.has(item.type)) continue;
      if (!calls.has(item.type) && item.type !== "message" && item.type !== "reasoning") return false;
      visible.push(item);
    }
    const anchor = visible.findIndex(i => calls.has(String(i.type)));
    if (!this.cutoff || this.renewing || anchor < 0) return false;
    this.batches.push({ output, visible, anchor });
    return true;
  }

  request(payload: Item, input: Item[]): Item | undefined {
    if (!this.renewing && this.cutoff && this.cutoff <= Date.now()) return;
    const tools = payload.tools ?? [];
    const include = payload.include ?? [];
    if (!Array.isArray(tools) || !Array.isArray(include)) return;
    const history: Item[] = [];
    const positions = new Map<unknown, number>();
    for (const [index, item] of input.entries()) {
      if (!item.call_id) continue;
      const id = `${item.type}:${item.call_id}`;
      if (positions.has(id)) return;
      positions.set(id, index);
    }
    let cursor = 0;
    for (const { output, visible, anchor, renew } of this.batches) {
      const call = visible[anchor];
      if (!call.call_id) return;
      const index = positions.get(`${call.type}:${call.call_id}`) ?? -1;
      const start = index - anchor;
      if (start < cursor || !visible.every((item, n) => {
        const actual = input[start + n];
        if (actual?.type !== item.type) return false;
        return calls.has(String(item.type)) ? !!item.call_id && item.call_id === actual.call_id :
          !!item.id && item.id === actual.id;
      })) return;
      for (let i = cursor; i < start; i++) history.push(input[i]);
      history.push(...output);
      cursor = start + visible.length;
      let end = cursor;
      for (const item of visible) {
        if (!calls.has(String(item.type))) continue;
        const result = positions.get(`${item.type}_output:${item.call_id}`) ?? -1;
        if (result < cursor) return;
        end = Math.max(end, result + 1);
      }
      while (cursor < end) history.push(input[cursor++]);
      if (renew) history.push({ type: "configuration_update", reasoning: settings() });
    }
    return {
      ...payload, store: false, input: withoutEffort(history.concat(input.slice(cursor))),
      reasoning: settings(),
      tools: tools.some(t => t?.type === "clock") ? tools : [...tools, { type: "clock" }],
      include: [...new Set([...include, "reasoning.encrypted_content"])],
    };
  }
}
