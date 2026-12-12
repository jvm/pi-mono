import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { BackgroundProcess, ProcessRuntime, ProcessView } from "./runtime.js";

export const WIDGET_KEY = "pi-processes";

export class ProcessWidget {
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly background: () => BackgroundProcess[],
    private readonly redraw: () => void,
    private readonly now: () => number = Date.now,
    private readonly serviceExit: () => string | undefined = () => undefined,
  ) {
    // This timer refreshes elapsed time only. Runtime events update membership.
    this.timer = setInterval(() => this.refresh(), 1000);
    this.timer.unref();
  }

  render(width: number): string[] {
    if (width < 1) return [];
    const alert = this.serviceExit();
    if (alert) {
      const space = width - visibleWidth("×  exited");
      if (space < 2) return [truncateToWidth("× Service exited", width)];
      const line = `× ${truncateToWidth(alert, space, "…")} exited`;
      const hint = `${line} · /processes`;
      return [visibleWidth(hint) <= width ? hint : line];
    }
    const jobs = this.background();
    if (!jobs.length) return [];
    const now = this.now();
    const elapsed = (job: BackgroundProcess) => `${Math.max(0, Math.floor((now - job.started_at) / 1000))}s`;
    const more = (shown: number) => jobs.length > shown ? ` · +${jobs.length - shown}` : "";
    if (jobs.length > 1) {
      const pair = jobs.slice(0, 2).map(job => `${job.command_preview} ${elapsed(job)}`).join(" · ");
      const line = `● ${pair}${more(2)}`;
      if (visibleWidth(line) <= width) return [line];
    }
    const suffix = ` ${elapsed(jobs[0])}${more(1)}`;
    const space = width - visibleWidth(`● ${suffix}`);
    if (space < 2) return [truncateToWidth(`${jobs.length} running`, width)];
    return [`● ${truncateToWidth(jobs[0].command_preview, space, "…")}${suffix}`];
  }

  refresh(): void {
    try { this.redraw(); } catch { /* terminal teardown must not affect live processes */ }
  }
  invalidate(): void { /* no render cache */ }
  dispose(): void { clearInterval(this.timer); }
}

/** Own only our widget slot. Do not replace an editor, footer, or another widget. */
export class ProcessDisplay {
  private widget?: ProcessWidget;
  private shown = false;
  private disposed = false;
  private alert?: string;
  private expiry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ctx: ExtensionContext,
    private readonly runtime: ProcessRuntime,
  ) {}

  private jobs(): BackgroundProcess[] {
    return this.runtime.background().filter(job => job.mode === "background")
      .sort((a, b) => a.started_at - b.started_at);
  }

  sync(exited?: ProcessView): void {
    if (this.disposed) return;
    try {
      if (this.ctx.mode !== "tui") return;
    } catch {
      // SDK disposal can invalidate the context without a session_shutdown event.
      this.dispose();
      return;
    }
    // Only the exit event starts the clock, never a later read or acknowledgment.
    if (exited?.mode === "service" && exited.attention === "needs_attention") {
      this.alert = exited.title;
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => {
        this.alert = undefined;
        this.sync();
      }, 5000);
      this.expiry.unref();
    }
    if (!this.alert && !this.jobs().length) {
      this.clear();
      return;
    }
    if (!this.shown) {
      this.ctx.ui.setWidget(WIDGET_KEY, (tui: TUI) => {
        this.widget = new ProcessWidget(() => this.jobs(), () => tui.requestRender(), Date.now, () => this.alert);
        return this.widget;
      }, { placement: "aboveEditor" });
      this.shown = true;
    }
    this.widget?.refresh();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.expiry);
    this.clear();
  }

  private clear(): void {
    this.widget?.dispose();
    this.widget = undefined;
    if (this.shown) {
      this.shown = false;
      try { this.ctx.ui.setWidget(WIDGET_KEY, undefined); }
      catch { /* a terminal teardown failure must not prevent process cleanup */ }
    }
  }
}
