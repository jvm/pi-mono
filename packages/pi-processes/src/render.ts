import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { Box, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { stripVTControlCharacters } from "node:util";
import { commandPreview } from "./display-text.js";
import type { ProcessResult } from "./runtime.js";

export function clean(text: string): string {
  return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "");
}

/** Output cannot execute terminal escapes or use bidi controls to disguise text. */
export function displayText(text: string): string {
  return clean(text).replace(/\r\n?/g, "\n").replace(/\t/g, "  ")
    .replace(/[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

type Status = Pick<ProcessResult, "status" | "exit_code" | "timed_out" | "stopped" | "signal">;

export function failed(data: Status): boolean {
  return data.status === "exited" && !data.stopped &&
    (data.timed_out || !!data.signal || data.exit_code !== 0);
}

export function statusText(data: Status): string {
  return data.status === "running" ? "running"
    : data.timed_out ? "timed out"
    : data.stopped ? "stopped"
    : data.signal ? `failed · ${data.signal}`
    : data.exit_code === 0 ? "done" : `failed (exit ${data.exit_code ?? "unknown"})`;
}

/** Pi's default box reflects tool success, not the command's eventual outcome. */
export function frame(content: Component, theme: Theme, pad: number,
  bg: "toolSuccessBg" | "toolErrorBg" | "toolPendingBg"): Component {
  const box = new Box(pad, 0, line => theme.bg(bg, line));
  box.addChild(content);
  return {
    invalidate() { box.invalidate(); },
    render(width) {
      if (width <= 0) return [];
      return width > pad * 2 ? box.render(width) : content.render(width);
    },
  };
}

function loss(data: ProcessResult): string {
  return [
    data.dropped_bytes && `${data.dropped_bytes} bytes omitted`,
    data.unread_bytes && `${data.unread_bytes} bytes remaining`,
  ].filter(Boolean).join(" · ");
}

/** Preserve the outcome before optional metadata, even for long commands. */
export function jobHeading(title: string, status: string, width: number, extra: string[] = []): string {
  if (width <= 0) return "";
  const suffix = ` · ${status}`;
  const space = width - visibleWidth(suffix);
  if (space < 3) return truncateToWidth(status, width);
  let heading = `${truncateToWidth(title, space, "…")}${suffix}`;
  for (const field of extra) {
    if (visibleWidth(`${heading} · ${field}`) > width) break;
    heading += ` · ${field}`;
  }
  return heading;
}

/** A single launch heading replaces the pending call. The stored result stays untouched. */
export function launchCard(data: ProcessResult, title: string, expanded: boolean, theme: Theme,
  pad: number, tail?: ProcessResult, seconds?: number): Component {
  const failure = failed(data);
  const symbol = data.status === "running" ? "●" : failure ? "×" : data.stopped ? "■" : "✓";
  const status = displayText(statusText(data)).replace(/\n/g, " ").slice(0, 80);
  const duration = seconds === undefined ? [] : [`${seconds}s`];
  const preview = new ProcessOutput(data.output ?? "", expanded);
  const excerpt = tail?.output ? displayText(tail.output).trimEnd().split("\n").slice(-4) : [];
  const bg = failure ? "toolErrorBg" : data.status === "running" || data.stopped ? "toolPendingBg" : "toolSuccessBg";
  return frame({
    invalidate() {},
    render(width) {
      const heading = jobHeading(title, status, Math.max(0, width - 2), duration);
      const lines = [truncateToWidth(theme.fg("toolTitle", `${symbol} ${heading}`), width)];
      const omitted = loss(tail ?? data);
      if (omitted) lines.push(truncateToWidth(theme.fg("muted", omitted), width));
      if (tail) {
        for (const line of excerpt) lines.push(truncateToWidth(line, width));
        lines.push(truncateToWidth(theme.fg("muted", "/processes → retained output"), width));
      } else lines.push(...preview.render(width));
      return lines;
    },
  }, theme, pad, bg);
}

/** Fixed line budget, including wrapped/very long lines, rather than a giant Text box. */
export class ProcessOutput implements Component {
  constructor(private readonly text: string, private readonly expanded: boolean) {}
  invalidate(): void {}
  render(width: number): string[] {
    if (width <= 0) return [];
    const lines = displayText(this.text).split(/\r?\n/);
    while (lines.length && !lines.at(-1)) lines.pop();
    const limit = this.expanded ? 40 : 4;
    const visible = lines.slice(0, limit).map(line => truncateToWidth(line, width));
    if (lines.length > limit) visible.push(truncateToWidth(
      `… ${lines.length - limit} more lines · ${this.expanded ? "use process_output or /processes" : "expand to view"}`, width));
    return visible;
  }
}

export function renderCall(input: object, theme: Theme, action?: string, target?: string): Component {
  const args = input as Record<string, unknown>;
  const title = action ?? (typeof args.title === "string" ? args.title
    : typeof args.command === "string" ? args.command
    : args.chars ? "Send approved input" : args.session_ids ? "Wait for processes" : "Read process output");
  const id = typeof args.session_id === "string" ? ` · ${target ?? commandPreview(args.session_id.slice(0, 8))}` : "";
  return {
    invalidate() {},
    render: width => width <= 0 ? [] : [
      truncateToWidth(theme.fg("toolTitle", commandPreview(title)) + theme.fg("muted", id), width),
    ],
  };
}

export function renderResult(
  result: AgentToolResult<unknown>, options: { expanded: boolean; isPartial: boolean }, theme: Theme,
): Component {
  const details = result.details as ProcessResult | { processes?: ProcessResult[]; wait_status?: string } | undefined;
  if (details && "status" in details && typeof details.session_id === "string") {
    const color = failed(details) ? "error" : details.status === "running" || details.stopped ? "muted" : "success";
    const omitted = loss(details);
    const heading = theme.fg(color, displayText(statusText(details)).replace(/\n/g, " ").slice(0, 80))
      + (omitted ? theme.fg("muted", ` · ${omitted}`) : "");
    const output = new ProcessOutput(details.output ?? "", options.expanded);
    return { invalidate() {}, render: width => [truncateToWidth(heading, width), ...output.render(width)] };
  }
  if (details && "processes" in details && details.processes) {
    const lines = details.processes.map(p => `${p.title ?? p.session_id.slice(0, 8)} · ${statusText(p)}`);
    const output = details.processes.map(p => p.output ?? "").filter(Boolean).join("\n");
    return new ProcessOutput([...lines, output].join("\n"), options.expanded);
  }
  return new ProcessOutput(result.content.filter(c => c.type === "text").map(c => c.text).join("\n"), options.expanded);
}
