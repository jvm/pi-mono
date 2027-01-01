export interface UsageWindow {
  label: string;
  usedPercent: number;
  resetsAt?: number;
}

/** Banked resets are account credits, not the scheduled rollover of a window. */
export interface ResetCredits {
  window?: "5h" | "7d";
  available: number;
  earned?: number;
  redeemed?: number;
  expired?: number;
  nextExpiry?: number;
}

export interface UsageSnapshot {
  windows: UsageWindow[];
  /** Provider-native counts, never converted to a quota without a denominator. */
  notes: string[];
  resetCredits?: ResetCredits[];
}

export const PROVIDER_NAMES = {
  "openai-codex": "Codex",
  openai: "OpenAI",
  anthropic: "Claude",
  "github-copilot": "GitHub Copilot",
  zai: "Z.AI / GLM",
  "zai-coding-cn": "Z.AI / GLM China",
  "opencode-go": "OpenCode Go",
  mistral: "Mistral",
  radius: "Radius",
} as const;

export type UsageProvider = keyof typeof PROVIDER_NAMES;

export function isUsageProvider(value: string): value is UsageProvider {
  return Object.hasOwn(PROVIDER_NAMES, value);
}

/** Only fixed local messages may cross the network/auth error boundary. */
export class UsageError extends Error {
  constructor(
    public readonly reason:
      | "auth required"
      | "subscription auth required"
      | "Pi Copilot login required"
      | "custom endpoint unsupported"
      | "enterprise quota unsupported"
      | "native quota unavailable"
      | "command auth unsupported"
      | "background auth unavailable"
      | "invalid quota data"
      | "quota unavailable"
      | "access denied"
      | "rate limited"
      | "request failed",
  ) {
    super(reason);
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof UsageError ? error.reason : "request failed";
}
