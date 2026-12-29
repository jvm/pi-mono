import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { loadDcgBridgeConfig, type DcgBridgeConfig } from "../src/config.js";
import { RecentBlocks, redirectInput } from "../src/blocked.js";
import { DcgRecovery } from "../src/recovery.js";
import { ConfirmationQueue } from "../src/confirmation-queue.js";
import { reviewCommand } from "../src/command-review.js";
import {
  DcgClient,
  DcgProcessError,
  isRecommendedDcgVersion,
  MINIMUM_RECOMMENDED_DCG_VERSION,
  type DcgClientLike,
} from "../src/dcg-client.js";
import { reportInstallTelemetry } from "../src/install-telemetry.js";
import { displayLiteral, formatDcgDecision, formatDcgReview, getDcgAllowOnceCommand } from "../src/protocol.js";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

const STATUS_KEY = "pi-dcg";
// Nerd Fonts 3 shield variants carry health without stored theme colors.
const HEALTH_ICONS = {
  active: "\u{f0565}", // nf-md-shield_check
  unknown: "\u{f0d9a}", // nf-md-shield_search
  degraded: "\u{f099e}", // nf-md-shield_off
} as const;
const CHECKED_BASH_SEAL = Symbol.for("pi-dcg.checked-bash-seal");
const MANAGED_BASH_WORKDIR = Symbol.for("pi-processes.bash-workdir.v1");

type GuardOutcome = { block: false } | { block: true; reason: string };
type Health = "active" | "degraded" | "unknown";

export interface PiDcgDependencies {
  client?: DcgClientLike;
  config?: DcgBridgeConfig;
  recovery?: Pick<DcgRecovery, "prepare">;
}

function errorMessage(error: unknown): string {
  if (error instanceof DcgProcessError) return error.message;
  if (error instanceof Error && error.message.trim()) return error.message;
  return "dcg failed for an unknown reason";
}

function sealCheckedBashCommand(
  event: { input: { command: string } },
  command: string,
): void {
  const input = event.input;
  const seal = (event as unknown as Record<PropertyKey, unknown>)[CHECKED_BASH_SEAL];
  if (seal !== undefined) {
    if (
      typeof seal === "object"
      && seal !== null
      && "input" in seal
      && "command" in seal
      && seal.input === input
      && seal.command === command
    ) {
      return;
    }
    throw new Error("pi-dcg found an inconsistent existing bash command seal");
  }

  Object.defineProperty(input, "command", {
    configurable: false,
    enumerable: true,
    get: () => command,
    set: () => {
      throw new Error("pi-dcg blocked a bash command mutation after its safety check");
    },
  });
  Object.defineProperty(event, "input", {
    configurable: false,
    enumerable: true,
    get: () => input,
    set: () => {
      throw new Error("pi-dcg blocked a bash arguments replacement after its safety check");
    },
  });
  Object.defineProperty(event, CHECKED_BASH_SEAL, {
    configurable: false,
    enumerable: false,
    value: { input, command },
    writable: false,
  });
}

function notify(
  ctx: ExtensionContext,
  message: string,
  type: "info" | "warning" | "error",
): void {
  if (!ctx.hasUI) return;
  try {
    ctx.ui.notify(message, type);
  } catch {
    // UI failures must never alter a dcg decision.
  }
}

function setStatus(
  ctx: ExtensionContext,
  health: Health,
  config: DcgBridgeConfig,
): void {
  if (ctx.mode !== "tui") return;
  try {
    const text = process.env.PI_MONO_FOOTER === "text";
    if (health === "degraded") {
      const behavior = config.onError === "block" ? "blocking" : "fail-open";
      ctx.ui.setStatus(STATUS_KEY, `${text ? "DCG: unavailable" : HEALTH_ICONS.degraded} ${behavior}`);
      return;
    }
    const label = health === "active" ? "DCG: active" : "DCG: checking";
    ctx.ui.setStatus(STATUS_KEY, text ? label : HEALTH_ICONS[health]);
  } catch {
    // Status rendering is advisory and must never alter a dcg decision.
  }
}

function clearStatus(ctx: ExtensionContext): void {
  if (ctx.mode !== "tui") return;
  try {
    ctx.ui.setStatus(STATUS_KEY, undefined);
  } catch {
    // The session is already shutting down.
  }
}

export default function piDcg(
  pi: ExtensionAPI,
  dependencies: PiDcgDependencies = {},
): void {
  reportInstallTelemetry();

  const config = dependencies.config ?? loadDcgBridgeConfig();
  const client = dependencies.client ?? new DcgClient(config);
  const recovery = dependencies.recovery ?? new DcgRecovery(config);
  const blocks = new RecentBlocks();
  let canRedirect = false;
  const confirmations = new ConfirmationQueue();
  const lifetime = new AbortController();
  let version: string | undefined;
  let lastNotifiedError: string | undefined;
  let warnedAboutVersion = false;

  const markHealthy = (ctx: ExtensionContext, detectedVersion = version): void => {
    version = detectedVersion;
    lastNotifiedError = undefined;
    setStatus(ctx, "active", config);
  };

  const markDegraded = (ctx: ExtensionContext, error: unknown): void => {
    const message = errorMessage(error);
    setStatus(ctx, "degraded", config);
    if (ctx.hasUI && message !== lastNotifiedError) {
      lastNotifiedError = message;
      const behavior = config.onError === "block" ? "Commands will be blocked." : "Commands will be allowed (fail-open).";
      notify(ctx, `pi-dcg: ${message} ${behavior}`, "warning");
    }
  };

  const guard = async (
    command: string,
    cwd: string,
    ctx: ExtensionContext,
    turnSignal: AbortSignal | undefined,
    agent = true,
  ): Promise<GuardOutcome> => {
    const signal = turnSignal ? AbortSignal.any([turnSignal, lifetime.signal]) : lifetime.signal;
    const cancelled = (): GuardOutcome => ({
      block: true,
      reason: "dcg check or confirmation was cancelled; the command was not run. Stop here.",
    });
    if (signal.aborted) return cancelled();
    if (!command.trim()) return { block: false };

    let result;
    try {
      result = await client.check(command, cwd, signal);
      if (signal.aborted) return cancelled();
      markHealthy(ctx);
    } catch (error) {
      if (signal.aborted || (error instanceof DcgProcessError && error.code === "aborted")) {
        return cancelled();
      }
      markDegraded(ctx, error);
      if (config.onError === "block") {
        return {
          block: true,
          reason: `dcg could not evaluate this command: ${errorMessage(error)} Blocking because PI_DCG_ON_ERROR=block. ` +
            "Report the guard failure. Do not retry until it is resolved.",
        };
      }
      return { block: false };
    }

    if (result.decision === "allow") return { block: false };
    const reason = formatDcgDecision(result);
    if (result.decision === "deny") {
      if (ctx.mode === "tui" && ctx.hasUI) {
        const saved = blocks.remember(command, cwd, result);
        notify(ctx, saved ? "DCG blocked · /dcg blocked to review" : "DCG blocked · too large to retain", "warning");
      } else {
        const allowOnce = getDcgAllowOnceCommand(result);
        if (allowOnce) notify(ctx, `dcg blocked the command. To authorize this exact command manually: ${allowOnce}`, "warning");
      }
      return { block: true, reason };
    }

    if (!ctx.hasUI) {
      return { block: true, reason: `${reason}\n\nNo interactive UI is available to confirm this warning.` };
    }

    let approved = false;
    let redirect: string | undefined;
    try {
      approved = await confirmations.confirm(signal, async () => {
        const review = { command: displayLiteral(command), cwd: displayLiteral(cwd), ...formatDcgReview(result.hook) };
        if (ctx.mode === "tui") {
          const answer = await reviewCommand(ctx, review, signal, agent);
          if (answer === "redirect" && agent && !signal.aborted) redirect = await redirectInput(ctx, signal);
          return answer === true;
        }
        const message = [
          `Directory: ${review.cwd}\nCommand:\n${review.command}`,
          review.summary && `Reason: ${review.summary}`,
          review.details,
        ].filter(Boolean).join("\n\n");
        return ctx.ui.confirm("dcg requires confirmation", message, { signal });
      });
    } catch {
      if (signal.aborted) return cancelled();
      return { block: true, reason: `${reason}\n\nThe confirmation dialog failed, so the command was blocked.` };
    }
    if (signal.aborted) return cancelled();
    if (approved) return { block: false };
    if (agent && ctx.mode === "tui") {
      canRedirect = !redirect;
      if (canRedirect) notify(ctx, "Denied · /dcg redirect to give the agent other instructions", "info");
    }
    return {
      block: true,
      reason: "User denied this command. It was not approved. Do not retry it or an equivalent without new user instructions." +
        (redirect ? `\n\nUser redirect: ${redirect}` : ""),
    };
  };

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    setStatus(ctx, "unknown", config);
    try {
      const probe = await client.probe(ctx.cwd);
      markHealthy(ctx, probe.version);
      if (!isRecommendedDcgVersion(probe.version) && !warnedAboutVersion) {
        warnedAboutVersion = true;
        notify(
          ctx,
          `pi-dcg: found dcg ${probe.version}; dcg ${MINIMUM_RECOMMENDED_DCG_VERSION} or newer is recommended.`,
          "warning",
        );
      }
    } catch (error) {
      markDegraded(ctx, error);
    }
  });

  pi.on("tool_call", async (event, ctx) => {
    // The live getter can change while resolving a managed working directory.
    const turnSignal = ctx.signal;
    if (event.toolName === "exec_command") {
      const input = event.input;
      if (typeof input.cmd !== "string" || (input.workdir !== undefined && typeof input.workdir !== "string")) {
        return { block: true, reason: "dcg received invalid process command arguments" };
      }
      // Resolve in the same directory as pi-processes, not the parent session cwd.
      // Snapshot before async filesystem/policy work and seal every spawn option.
      const snapshot = { ...input };
      const command = input.cmd;
      const cwd = await realpath(resolve(ctx.cwd, input.workdir as string | undefined ?? "."));
      if (!(await stat(cwd)).isDirectory()) return { block: true, reason: "Process workdir is not a directory" };
      const outcome = await guard(command, cwd, ctx, turnSignal);
      if (outcome.block) return { block: true, reason: outcome.reason };
      // Detect any mutation while the policy check was pending.
      if (Object.keys(input).length !== Object.keys(snapshot).length ||
        Object.keys(snapshot).some(key => input[key] !== snapshot[key])) {
        return { block: true, reason: "dcg blocked process arguments changed during the safety check" };
      }
      input.workdir = cwd;
      Object.freeze(input);
      Object.defineProperty(event, "input", {
        configurable: false, enumerable: true, get: () => input,
        set: () => { throw new Error("pi-dcg blocked process arguments replacement after its safety check"); },
      });
      return undefined;
    }
    if (!isToolCallEventType("bash", event)) return undefined;
    const input = event.input as { command: string; workdir?: string } & Record<string, unknown>;
    const snapshot = { ...input };
    const command = input.command;
    const schema = pi.getAllTools().find(tool => tool.name === "bash")?.parameters;
    const managed = schema && Reflect.get(schema, MANAGED_BASH_WORKDIR) === true &&
      (input.mode === "foreground" || input.mode === "background" || input.mode === "service");
    // Built-in bash accepts extra fields but ignores workdir. Only an attested
    // executor may change the policy directory; agent arguments cannot opt in.
    const workdir = managed ? input.workdir : undefined;
    if (workdir !== undefined && typeof workdir !== "string") {
      return { block: true, reason: "dcg received invalid bash workdir" };
    }
    const cwd = managed ? await realpath(resolve(ctx.cwd, workdir ?? ".")) : ctx.cwd;
    const directory = managed ? await stat(cwd, { bigint: true }) : undefined;
    if (directory && !directory.isDirectory()) {
      return { block: true, reason: "Bash workdir is not a directory" };
    }
    const outcome = await guard(command, cwd, ctx, turnSignal);
    if (outcome.block) return { block: true, reason: outcome.reason };
    if (event.input !== input || Object.keys(input).length !== Object.keys(snapshot).length ||
      Object.keys(snapshot).some(key => input[key] !== snapshot[key])) {
      return { block: true, reason: "dcg blocked bash arguments changed during the safety check" };
    }
    if (workdir !== undefined) input.workdir = cwd;
    if (directory) {
      // Only a cooperating managed executor consumes this non-serialized check.
      Object.defineProperty(input, Symbol.for("pi-processes.check-workdir.v1"), {
        value: async (resolved: string) => {
          const current = await stat(resolved, { bigint: true });
          if (resolved !== cwd || current.dev !== directory.dev || current.ino !== directory.ino) {
            throw new Error("Managed working directory changed after the dcg check");
          }
        },
      });
    }

    // Seal against later mutations. Pi 1.1.0 cannot reconcile an input reference
    // replaced by an earlier handler; see the documented upstream limitation.
    sealCheckedBashCommand(event, command);
    Object.freeze(input);
    return undefined;
  });

  if (config.guardUserBash) {
    pi.on("user_bash", async (event, ctx) => {
      const outcome = await guard(event.command, event.cwd, ctx, ctx.signal, false);
      if (!outcome.block) return undefined;
      return {
        result: {
          output: outcome.reason,
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    });
  }

  pi.registerCommand("dcg", {
    description: "Show DCG status, review blocked commands or redirect after a denial",
    getArgumentCompletions: prefix => ["blocked", "redirect"]
      .filter(value => value.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => {
      const action = args.trim();
      if (action === "blocked" || action === "redirect") {
        if (!ctx.hasUI || ctx.mode !== "tui") return notify(ctx, "This action requires the Pi terminal.", "warning");
        const turn = ctx.signal;
        const signal = turn ? AbortSignal.any([turn, lifetime.signal]) : lifetime.signal;
        try {
          await confirmations.run(signal, async () => {
            if (action === "blocked") return blocks.open(ctx, recovery, signal);
            if (!canRedirect) return notify(ctx, "No denied agent request to redirect.", "info");
            const note = await redirectInput(ctx, signal);
            if (!note || signal.aborted) return;
            pi.sendUserMessage(`Instead of the last denied command: ${note}`, {
              deliverAs: "steer", expandPromptTemplates: false,
            });
            canRedirect = false;
          });
        } catch {
          if (!signal.aborted) notify(ctx, "DCG could not complete the request.", "warning");
        }
        return;
      }
      if (action) {
        notify(ctx, "Usage: /dcg [blocked|redirect]", "warning");
        return;
      }
      try {
        const probe = await client.probe(ctx.cwd);
        markHealthy(ctx, probe.version);
        const coverage = config.guardUserBash
          ? "agent bash/exec_command and user !/!! commands (RPC bash excluded)"
          : "agent bash/exec_command commands";
        notify(
          ctx,
          `pi-dcg is active\nBinary: ${config.binary}\nVersion: ${probe.version}\nCoverage: ${coverage}\nBridge errors: ${config.onError}`,
          "info",
        );
      } catch (error) {
        markDegraded(ctx, error);
      }
    },
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    lifetime.abort();
    blocks.clear();
    canRedirect = false;
    clearStatus(ctx);
  });
}
