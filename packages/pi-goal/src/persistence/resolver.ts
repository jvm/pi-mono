import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Backend = "client" | "codex" | "openai";
export const labels = { client: "Client", codex: "Codex", openai: "OpenAI" };

// Model IDs alone are not capabilities. In particular SIWC and API keys
// share an endpoint, but SIWC rejects the hosted clock.
export function resolveBackend({ model, modelRegistry }: ExtensionContext): Backend {
  if (model?.id !== "gpt-6.3-astra") return "client";
  const direct = model.provider === "openai" && model.api === "openai-responses" &&
    model.baseUrl === "https://api.openai.com/v1";
  const codex = model.provider === "openai-codex" && model.api === "openai-codex-responses" &&
    model.baseUrl === "https://chatgpt.com/backend-api";
  if (!direct && !codex) return "client";
  const auth = modelRegistry?.getProviderAuthStatus?.(model.provider);
  if (!auth?.configured || (auth.source !== "stored" && auth.source !== "environment")) return "client";
  const oauth = modelRegistry.isUsingOAuth?.(model);
  if (oauth === true && auth.source === "stored") return "codex";
  return direct && oauth === false ? "openai" : "client";
}

export type Item = Record<string, unknown>;
export function record(value: unknown): value is Item {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

// Pi serializes effort changes in history as well as at the top level.
// Only suppress pure effort updates, never a foreign configuration change.
export function withoutEffort(input: Item[]): Item[] {
  return input.filter(i => !(i.type === "configuration_update" && Object.keys(i).length === 2 &&
    record(i.reasoning) && Object.keys(i.reasoning).length === 1 && typeof i.reasoning.effort === "string"));
}
