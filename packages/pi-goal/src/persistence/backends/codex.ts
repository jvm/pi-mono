import { withoutEffort, type Item } from "../resolver.js";

// Codex resolves its local Persistent effort to "disabled". The client
// supplies the instructions, clock and wait mechanism, not a hosted tool.
export function codexRequest(payload: Item, input: Item[], deadline: string): Item {
  const content = `<persistent_mode>
Work toward the current Pi goal until verified or stopped. The wall deadline is ${deadline}, not a target.
Use evidence from each attempt to revise your approach. Track outstanding checks and verify their results.
Prefer completion notifications. For a known external wait, use goal_sleep and recheck the result.
Do not repeat progress messages, broaden scope, infer approval or start follow-up work after completion.
New user directions and Pi goal controls take precedence.
</persistent_mode>`;
  return { ...payload, reasoning: { effort: "disabled" }, input: [...withoutEffort(input), { role: "developer", content }] };
}
