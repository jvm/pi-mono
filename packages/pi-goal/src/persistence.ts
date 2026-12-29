import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { GoalState } from "./types.js";

const MAX_SLEEP_MS = 12 * 60 * 60 * 1000;
const SLEEP = "goal_sleep";

export function expired(goal: GoalState | null): boolean {
  return !!goal?.deadline && Date.parse(goal.deadline) <= Date.now();
}

/** Sleep inside the current tool turn. Never enqueue a second wake-up request. */
export function registerClock(pi: ExtensionAPI, current: () => GoalState | null, refresh: (ctx: ExtensionContext) => void,
  providerExpired: (ctx: ExtensionContext) => boolean = () => false) {
  let wake: (() => void) | undefined;
  const interrupt = () => wake?.();
  pi.registerTool({
    name: SLEEP, label: "Wait for timed goal", exposure: "model-only", defaultActive: false,
    executionMode: "sequential",
    description: "Wait for a known external event during a timed Pi goal. Interrupted by pending input, cancellation or deadline. Use process_wait for managed processes.",
    parameters: Type.Object({ duration_ms: Type.Integer({ minimum: 1, maximum: MAX_SLEEP_MS }) }, { additionalProperties: false }),
    async execute(_id, { duration_ms }, signal, _update, ctx) {
      refresh(ctx);
      const goal = current();
      if (!goal?.deadline || goal.status !== "active" || wake || !Number.isInteger(duration_ms) ||
        duration_ms <= 0 || duration_ms > MAX_SLEEP_MS) throw new Error("Requires an active timed goal and a wait of 1 ms to 12 hours.");
      const start = Date.now();
      const session = ctx.sessionManager.getSessionId();
      const reason = await new Promise<string>(resolve => {
        function finish(reason: string) {
          clearInterval(timer);
          signal?.removeEventListener("abort", interrupt);
          wake = undefined;
          resolve(reason);
        }
        function check() {
          try {
            const active = current();
            if (signal?.aborted || active?.goalId !== goal?.goalId || active?.status !== "active" ||
              ctx.sessionManager.getSessionId() !== session || ctx.hasPendingMessages()) return finish("interrupted");
            if (expired(active) || providerExpired(ctx)) return finish("deadline");
            if (Date.now() - start >= duration_ms) finish("elapsed");
          } catch { finish("interrupted"); }
        }
        const timer = setInterval(check, Math.min(250, duration_ms));
        wake = () => finish("interrupted");
        signal?.addEventListener("abort", interrupt, { once: true });
        check();
      });
      if (reason === "deadline") refresh(ctx);
      const details = { reason, elapsed_ms: Math.max(0, Date.now() - start), now: new Date().toISOString() };
      return { content: [{ type: "text", text: JSON.stringify(details) }], details };
    },
  });
  let enabled = false;
  return {
    interrupt,
    sync() {
      const goal = current();
      const active = !!goal?.deadline && goal.status === "active" && !expired(goal);
      if (!active) interrupt();
      if (enabled === active || !pi.getActiveTools) return;
      enabled = active;
      const names = pi.getActiveTools();
      if (names.includes(SLEEP) === active) return;
      pi.setActiveTools(active ? [...names, SLEEP] : names.filter(name => name !== SLEEP));
    },
  };
}
