import { stripVTControlCharacters } from "node:util";

const MAX_REASON_CHARS = 12_000;
const MAX_FIELD_CHARS = 8_000;

interface DcgRemediation {
  safeAlternative?: string;
  explanation?: string;
  allowOnceCommand?: string;
}

interface DcgHookOutput {
  permissionDecision: "allow" | "deny" | "ask";
  permissionDecisionReason?: string;
  allowOnceCode?: string;
  allowOnceFullHash?: string;
  ruleId?: string;
  packId?: string;
  severity?: string;
  confidence?: number;
  remediation?: DcgRemediation;
}

export type DcgDecision =
  | { decision: "allow" }
  | { decision: "deny" | "ask"; hook: DcgHookOutput };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseRemediation(value: unknown): DcgRemediation | undefined {
  if (!isRecord(value)) return undefined;
  const remediation = {
    safeAlternative: optionalString(value.safeAlternative),
    explanation: optionalString(value.explanation),
    allowOnceCommand: optionalString(value.allowOnceCommand),
  };
  return Object.values(remediation).some((field) => field !== undefined) ? remediation : undefined;
}

export function parseDcgHookResponse(stdout: string): DcgDecision {
  const trimmed = stdout.trim().replace(/^\uFEFF/, "");
  if (trimmed === "") return { decision: "allow" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw new Error("dcg returned malformed JSON");
  }

  if (!isRecord(parsed) || !isRecord(parsed.hookSpecificOutput)) {
    throw new Error("dcg returned an unsupported hook response");
  }

  const raw = parsed.hookSpecificOutput;
  const permissionDecision = raw.permissionDecision;
  if (permissionDecision !== "allow" && permissionDecision !== "deny" && permissionDecision !== "ask") {
    throw new Error("dcg hook response has an unknown permission decision");
  }
  if (permissionDecision === "allow") return { decision: "allow" };

  return {
    decision: permissionDecision,
    hook: {
      permissionDecision,
      permissionDecisionReason: optionalString(raw.permissionDecisionReason),
      allowOnceCode: optionalString(raw.allowOnceCode),
      allowOnceFullHash: optionalString(raw.allowOnceFullHash),
      ruleId: optionalString(raw.ruleId),
      packId: optionalString(raw.packId),
      severity: optionalString(raw.severity),
      confidence: optionalNumber(raw.confidence),
      remediation: parseRemediation(raw.remediation),
    },
  };
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}

function redactAllowOnceCommands(value: string): string {
  return value.replace(/\bdcg\s+allow-once\b[^\r\n]*/gi, "[manual authorization command hidden]");
}

function extractReason(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const match = message.match(/(?:^|\n)Reason:\s*([^\n]*(?:\n(?!\s*(?:Explanation|Rule|Pack|Command):)[^\n]*)*)/i);
  const reason = match?.[1]?.trim();
  return reason || truncate(message.trim(), MAX_FIELD_CHARS);
}

function metadata(hook: DcgHookOutput): string | undefined {
  const fields = [hook.severity, hook.ruleId ?? hook.packId].filter(Boolean);
  if (hook.confidence !== undefined) fields.push(`confidence ${hook.confidence.toFixed(2)}`);
  return fields.length > 0 ? fields.join(" · ") : undefined;
}

export function getDcgAllowOnceCommand(
  result: Exclude<DcgDecision, { decision: "allow" }>,
): string | undefined {
  const command = result.hook.remediation?.allowOnceCommand
    ?? (result.hook.allowOnceCode ? `dcg allow-once ${result.hook.allowOnceCode}` : undefined);
  return command ? truncate(command.trim(), MAX_FIELD_CHARS) : undefined;
}

// Strip only known styles from policy prose. Keep placeholders such as
// <path> and [policy.rules]. Shell literals never pass through this function.
function plainPolicy(value = ""): string {
  return stripVTControlCharacters(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\[\/?(?:bold|dim|italic|underline|red|yellow|green|cyan|white)(?: (?:red|yellow|green|cyan|white))?\]|\[\/\]/gi, "")
    .replace(/<\/?(?:b|strong|i|em|code|u)>/gi, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .trim();
}

function policyText(hook: DcgHookOutput, value: string, limit = MAX_REASON_CHARS): string {
  let message = redactAllowOnceCommands(plainPolicy(value));
  for (const token of [hook.allowOnceCode, hook.allowOnceFullHash]) {
    if (token) message = message.replaceAll(token, "[hidden]");
  }
  return truncate(message, limit);
}

function guidance(explanation?: string, alternative?: string): string[] {
  const lines = [];
  if (explanation) lines.push(`Details: ${truncate(explanation, MAX_FIELD_CHARS)}`);
  if (alternative) lines.push(`Safer alternative: ${truncate(alternative, MAX_FIELD_CHARS)}`);
  return lines;
}

/** Separate the actual warning from optional supporting material. */
export function formatDcgReview(hook: DcgHookOutput) {
  const reason = extractReason(policyText(hook, hook.permissionDecisionReason ?? ""));
  const explanation = policyText(hook, hook.remediation?.explanation ?? "");
  const alternative = policyText(hook, hook.remediation?.safeAlternative ?? "", 2_000);
  const summary = reason || explanation;
  const meta = policyText(hook, metadata(hook) ?? "", 256);
  const details = guidance(explanation === summary ? "" : explanation, alternative);
  if (meta) details.unshift(meta);
  return {
    summary: truncate(summary, MAX_FIELD_CHARS),
    details: truncate(details.join("\n\n"), MAX_REASON_CHARS),
    severity: policyText(hook, hook.severity ?? "", 80).replace(/\s+/g, " "),
    alternative,
    meta,
  };
}

export function displayLiteral(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function formatDcgDecision(result: Exclude<DcgDecision, { decision: "allow" }>): string {
  const { hook } = result;
  const lines = [result.decision === "deny"
    ? "Blocked by dcg. Policy denied this command. Do not retry or bypass the block."
    : "dcg requires confirmation."];
  const { summary, meta, alternative } = formatDcgReview(hook);
  if (meta) lines.push(meta);
  if (summary) lines.push(`Reason: ${summary}`);
  if (alternative) lines.push(`Safer alternative: ${alternative}`);
  if (result.decision === "ask") {
    const explanation = policyText(hook, hook.remediation?.explanation ?? "");
    if (explanation && explanation !== summary) lines.push(...guidance(explanation));
  }
  return truncate(lines.join("\n\n"), MAX_REASON_CHARS);
}
