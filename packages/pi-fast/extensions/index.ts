import { Key } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { reportInstallTelemetry } from "../src/install-telemetry.js";
import { isFastModeEnabledByDefault } from "../src/config.js";
import { applyFastMode, supportsFastMode } from "../src/fast-mode.js";

const STATUS_KEY = "pi-fast";
// Nerd Fonts 3 Material Design glyphs. Shapes distinguish states without color.
const STATUS_ICONS = {
  on: "\u{f0241}", // nf-md-flash: filled bolt
  off: "\u{f06d5}", // nf-md-flash_outline: outline bolt
  unavailable: "\u{f0243}", // nf-md-flash_off: crossed-out bolt
} as const;

type Toggle = "on" | "off" | "toggle";

export default function piFast(pi: ExtensionAPI): void {
  reportInstallTelemetry();

  let enabled = false;
  let requestMode: boolean | undefined;
  // Only service_tier changes. A mid-response toggle belongs to a fresh
  // request, not an automatic successor which inherits the old tier.
  const stopSafety = pi.events?.on?.("pi-openai-transport:input-safety:v1", value => {
    if (requestMode !== undefined && requestMode !== enabled) return;
    if (value && typeof value === "object" && "reply" in value && typeof value.reply === "function") {
      value.reply("fast", { before_provider_request: 1 });
    }
  });
  pi.on("session_shutdown", () => stopSafety?.());
  pi.on("turn_start", () => { requestMode = undefined; });

  function rewritePayload(payload: unknown, ctx: ExtensionContext): unknown {
    const isUsingOAuth = ctx.model?.provider === "openai" && ctx.modelRegistry.isUsingOAuth(ctx.model);
    return applyFastMode(payload, ctx.model, isUsingOAuth);
  }

  function updateStatus(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;

    const supported = supportsFastMode(ctx.model);
    const state = !supported ? "unavailable" : enabled ? "on" : "off";
    ctx.ui.setStatus(STATUS_KEY, process.env.PI_MONO_FOOTER === "text" ? `Fast: ${state}` : STATUS_ICONS[state]);
  }

  function notify(ctx: ExtensionContext, message: string, type: "info" | "warning"): void {
    if (ctx.hasUI) ctx.ui.notify(message, type);
  }

  function setEnabled(next: boolean, ctx: ExtensionContext): void {
    if (next && !supportsFastMode(ctx.model)) {
      notify(ctx, "Fast mode is unavailable for the current provider/model.", "warning");
      updateStatus(ctx);
      return;
    }

    enabled = next;
    updateStatus(ctx);
    notify(
      ctx,
      next
        ? "Fast mode enabled; requests ask for Fast processing, which can increase API charges or subscription usage."
        : "Fast mode disabled.",
      next ? "warning" : "info",
    );
  }

  function toggle(ctx: ExtensionContext): void {
    setEnabled(!enabled, ctx);
  }

  pi.registerCommand("fast", {
    description: "Toggle Fast mode for supported provider/models",
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase() as Toggle | "";
      if (mode === "on") return setEnabled(true, ctx);
      if (mode === "off") return setEnabled(false, ctx);
      if (mode === "" || mode === "toggle") return toggle(ctx);
      notify(ctx, "Usage: /fast [on|off|toggle]", "warning");
    },
  });

  pi.registerShortcut(Key.ctrlShift("r"), {
    description: "Toggle Fast mode",
    handler: toggle,
  });

  pi.on("before_provider_request", (event, ctx) => {
    requestMode = enabled;
    if (!enabled || !supportsFastMode(ctx.model)) return;
    // A later hook can add persistence after this one has already run.
    let persistent = false;
    pi.events?.emit("pi-goal:persistence-query:v1", {
      sessionId: ctx.sessionManager?.getSessionId?.(), provider: ctx.model?.provider, model: ctx.model?.id,
      reply(mode: unknown) { if (mode === "openai" || mode === "codex") persistent = true; },
    });
    if (persistent) return;
    return rewritePayload(event.payload, ctx);
  });

  pi.on("session_start", async (_event, ctx) => {
    enabled = await isFastModeEnabledByDefault();
    updateStatus(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    updateStatus(ctx);
  });
}
