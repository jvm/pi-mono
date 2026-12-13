import assert from "node:assert/strict";
import test from "node:test";

import {
  formatDcgDecision,
  formatDcgReview,
  getDcgAllowOnceCommand,
  parseDcgHookResponse,
} from "../src/protocol.ts";

test("treats empty hook stdout as allow", () => {
  assert.deepEqual(parseDcgHookResponse(" \n"), { decision: "allow" });
});

test("parses structured denial metadata without regex extraction", () => {
  const result = parseDcgHookResponse(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "BLOCKED by dcg\n\nReason: destructive reset\n\nCommand: git reset --hard",
      ruleId: "core.git:reset-hard",
      packId: "core.git",
      severity: "critical",
      confidence: 0.95,
      allowOnceCode: "123456",
      remediation: {
        safeAlternative: "git stash",
        explanation: "The explanation can contain JSON-like braces: {safe}.",
        allowOnceCommand: "dcg allow-once 123456",
      },
    },
  }));

  assert.equal(result.decision, "deny");
  assert.equal(result.hook.ruleId, "core.git:reset-hard");
  assert.equal(result.hook.remediation.safeAlternative, "git stash");

  const reason = formatDcgDecision(result);
  assert.match(reason, /^Blocked by dcg\./);
  assert.match(reason, /critical · core\.git:reset-hard · confidence 0\.95/);
  assert.match(reason, /Reason: destructive reset/);
  assert.match(reason, /Safer alternative: git stash/);
  assert.doesNotMatch(reason, /dcg allow-once/);
  assert.equal(getDcgAllowOnceCommand(result), "dcg allow-once 123456");
  assert.doesNotMatch(reason, /Command: git reset/);
});

test("parses ask and explicit allow decisions", () => {
  const ask = parseDcgHookResponse(JSON.stringify({
    hookSpecificOutput: {
      permissionDecision: "ask",
      permissionDecisionReason: "DCG warn: review this command",
      ruleId: "example:warning",
    },
  }));
  assert.equal(ask.decision, "ask");
  assert.match(formatDcgDecision(ask), /^dcg requires confirmation\./);

  assert.deepEqual(parseDcgHookResponse(JSON.stringify({
    hookSpecificOutput: { permissionDecision: "allow" },
  })), { decision: "allow" });
});

test("review keeps the explanation visible if there is no separate reason", () => {
  const review = formatDcgReview({
    permissionDecision: "ask", severity: "high\nrisk", ruleId: "example:operation",
    remediation: {
      explanation: "Check <path> in [policy.rules].\r\n[bold]Review[/] first.",
      safeAlternative: "Preview the effect.\ndcg allow-once hidden",
    },
  });
  assert.equal(review.severity, "high risk");
  assert.equal(review.summary, "Check <path> in [policy.rules].\nReview first.");
  assert.match(review.details, /example:operation/);
  assert.match(review.details, /Safer alternative: Preview the effect/);
  assert.doesNotMatch(review.details, /Review first|dcg allow-once hidden/);
});

test("keeps fallback allow-once commands separate from model-visible denials", () => {
  const result = parseDcgHookResponse(JSON.stringify({
    hookSpecificOutput: {
      permissionDecision: "deny",
      permissionDecisionReason: "Blocked. Run dcg allow-once leaked-code to bypass.",
      allowOnceCode: "654321",
    },
  }));
  assert.equal(getDcgAllowOnceCommand(result), "dcg allow-once 654321");
  assert.doesNotMatch(formatDcgDecision(result), /dcg allow-once|leaked-code/);
});

test("policy denial prioritizes a clean alternative and never returns authorization material", () => {
  const result = parseDcgHookResponse(JSON.stringify({ hookSpecificOutput: {
    permissionDecision: "deny", permissionDecisionReason: "**Reason:** [bold]blocked[/] · 123456",
    allowOnceCode: "123456", allowOnceFullHash: "a".repeat(64),
    remediation: { safeAlternative: `Preview <path> ${"a".repeat(64)}`, explanation: "verbose ".repeat(1000) },
  } }));
  assert.match(formatDcgDecision(result), /Policy denied.*Do not retry/);
  assert.match(formatDcgDecision(result), /Safer alternative: Preview <path>/);
  assert.doesNotMatch(formatDcgDecision(result), /verbose|bold|123456|aaaaa/);
  assert.doesNotMatch(JSON.stringify(formatDcgReview(result.hook)), /123456|aaaaa/);
});

test("rejects malformed, unsupported, and unknown responses", () => {
  assert.throws(() => parseDcgHookResponse("not json"), /malformed JSON/);
  assert.throws(() => parseDcgHookResponse("{}"), /unsupported hook response/);
  assert.throws(
    () => parseDcgHookResponse(JSON.stringify({ hookSpecificOutput: { permissionDecision: "maybe" } })),
    /unknown permission decision/,
  );
});

test("bounds formatted denial text", () => {
  const result = parseDcgHookResponse(JSON.stringify({
    hookSpecificOutput: {
      permissionDecision: "deny",
      permissionDecisionReason: `Reason: ${"x".repeat(30_000)}`,
      remediation: { explanation: "y".repeat(30_000) },
    },
  }));
  assert.ok(formatDcgDecision(result).length <= 12_000);
});
