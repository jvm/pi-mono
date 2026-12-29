import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { GOAL_ENTRY_TYPE, type GoalState } from "../types.js";
import { OpenAIWindow } from "./backends/openai.js";
import { record } from "./resolver.js";

type Branch = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>;
export const marker = "pi-goal-openai-window";
export const interruption = "pi-goal-interrupted";

export function interrupted(branch: Branch, goalId: string): boolean {
  for (let n = branch.length - 1; n >= 0; n--) {
    const e = branch[n];
    if (e.type === "custom" && e.customType === interruption && record(e.data) &&
      e.data.goalId === goalId) return e.data.stopped === true;
  }
  return false;
}

// Pi's serializer can synthesize outputs for orphaned tool calls. Only
// consider results actually saved on this branch, before serialization.
export function toolResults(branch: Branch) {
  const saved = new Set<string>();
  const compacted = new Set<string>();
  let end = -1;
  for (let n = branch.length - 1; n >= 0; n--) {
    const entry = branch[n];
    if (entry.type !== "compaction") continue;
    end = branch.findIndex(e => e.id === entry.firstKeptEntryId);
    if (end > n) end = -1;
    break;
  }
  for (const [index, e] of branch.entries()) {
    if (e.type !== "message" || e.message.role !== "toolResult" || typeof e.message.toolCallId !== "string") continue;
    const id = e.message.toolCallId.split("|")[0];
    saved.add(id);
    if (index < end) compacted.add(id);
  }
  return { saved, compacted };
}

// Revalidate even our own entries. An old activation marker, a truncated
// sequence or a dispatched but unconfirmed update cannot start a new window.
export function restore(branch: Branch, goal: GoalState) {
  let deadline: string | undefined;
  let authorized: string | undefined;
  let sent = false;
  let used = false;
  let exhausted = false;
  let window: OpenAIWindow | undefined;
  for (const e of branch) {
    if (e.type !== "custom" || !record(e.data) || e.data.goalId !== goal.goalId) continue;
    const data = e.data;
    if (e.customType === GOAL_ENTRY_TYPE && data.kind === "status" && record(data.meta) &&
      data.meta.source === "command:/goal renew" && typeof data.meta.deadline === "string") {
      authorized = data.meta.deadline;
    }
    if (e.customType !== marker || typeof data.deadline !== "string") continue;
    if (data.deadline === goal.deadline) {
      used = true;
      if (data.kind === "expired") exhausted = true;
    }
    if (data.kind === "start") {
      window = new OpenAIWindow();
      sent = false;
    } else if (data.kind === "renew" && deadline === data.previousDeadline && data.deadline === authorized && !sent) {
      authorized = undefined;
      if (!window?.renew()) window = undefined;
    } else if (data.kind === "sent" && data.deadline === deadline && window?.pendingRenewal && !sent) {
      sent = true;
    } else if (data.kind !== "step" || data.deadline !== deadline || !window ||
      data.index !== window.length + 1 || window.pendingRenewal !== sent || !window.capture(data.items)) {
      window = undefined;
    } else {
      sent = false;
    }
    deadline = data.deadline;
  }
  if (deadline !== goal.deadline || !window?.length || sent || exhausted) window = undefined;
  return { used, exhausted, window };
}
