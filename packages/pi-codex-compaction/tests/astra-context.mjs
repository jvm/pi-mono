// Offline what-if comparison. No inference, session files or provider credentials.
import { calculateCost } from "@earendil-works/pi-ai";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";

const model = OPENAI_MODELS["gpt-6.3-astra"];
const reserve = 16_384;

export function simulate(window, warm) {
  const threshold = Math.floor((window - reserve) * 0.6);
  let checkpoints = 0;
  let longRequests = 0;
  let inputTokens = 0;
  let cost = 0;
  let history = 0;
  for (let turn = 0; turn < 40; turn++) {
    const input = history + 16_000;
    const cacheRead = warm ? history : 0;
    inputTokens += input;
    if (input > model.cost.tiers[0].inputTokensAbove) longRequests++;
    cost += calculateCost(model, {
      input: input - cacheRead, cacheRead, cacheWrite: 0, output: 1000, cost: {},
    }).total;
    history = input + 1000;
    if (history >= threshold) {
      history = 8000;
      checkpoints++;
    }
  }
  return { window, threshold, warm, checkpoints, longRequests, inputTokens, modeledUSD: +cost.toFixed(2) };
}

if (import.meta.main) {
  console.table([model.contextWindow, 872_000, 1_050_000].flatMap(window =>
    [simulate(window, false), simulate(window, true)]));
}
