import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalState } from "./types.js";
import { formatGoalFooter, formatWidget } from "./commands.js";

export function updateGoalUi(ctx: ExtensionContext, goal: GoalState | null, persistence?: string): void {
  if (ctx.mode !== "tui") return;
  ctx.ui.setStatus("pi-goal", formatGoalFooter(goal));
  const widget = formatWidget(goal);
  if (widget && persistence) widget.push(`Persistence: ${persistence}`);
  ctx.ui.setWidget("pi-goal", widget, { placement: "belowEditor" });
}

export function clearGoalUi(ctx: ExtensionContext): void {
  if (ctx.mode !== "tui") return;
  ctx.ui.setStatus("pi-goal", undefined);
  ctx.ui.setWidget("pi-goal", undefined);
}
