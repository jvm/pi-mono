import { formatNumber } from "./parse.js";
import type { UsageSnapshot } from "./types.js";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function formatReset(resetsAt: number, now: number): string {
  const remaining = resetsAt - now;
  if (remaining <= 0) return "↻due";
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return `↻${minutes}m`;
  if (minutes < 24 * 60) return `↻${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
  const date = new Date(resetsAt);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  // A weekday alone is ambiguous for monthly resets.
  const day = minutes < 7 * 1440 ? DAYS[date.getDay()] : `${date.getMonth() + 1}/${date.getDate()}`;
  return `↻${day} ${time}`;
}

export function formatPercent(used: number): string {
  if (used > 0 && used < 0.01) return "<0.01%";
  if (used > 99.99 && used < 100) return ">99.99%";
  if (used > 100 && used < 100.01) return ">100%";
  return `${formatNumber(used)}%`;
}

export function usageBar(used: number, size: number): string {
  const filled = Math.round(Math.min(100, used) / 100 * size);
  if (filled === 0 && used > 0) return "▏" + "░".repeat(size - 1);
  if (filled === size && used < 100) return "█".repeat(size - 1) + "▉";
  return "█".repeat(filled) + "░".repeat(size - filled);
}

// Pi lays out adjacent statuses after setStatus. Leave space for neighbors on
// an 80-column line; the modal always has the complete, unabridged readings.
const FOOTER_BUDGET = 54;

export function formatUsage(snapshot: UsageSnapshot, now: number): string {
  const windows = [...snapshot.windows].sort((a, b) => Number(b.usedPercent >= 100) - Number(a.usedPercent >= 100));
  const resets = snapshot.resetCredits?.map(({ window, available }) =>
    window ? `${window}: ${available}` : String(available)) ?? [];
  const segments = (bars: boolean, times: boolean) => windows.map((window, index) => {
    const bar = bars ? `${usageBar(window.usedPercent, 6)} ` : "";
    const meter = `${window.label} ${bar}${formatPercent(window.usedPercent)}`;
    if (!times || window.resetsAt === undefined || window.resetsAt === windows[index + 1]?.resetsAt) return meter;
    return `${meter} ${formatReset(window.resetsAt, now)}`;
  });
  const join = (parts: string[]) => [...parts, ...resets, ...snapshot.notes].join(" | ");
  const full = join(segments(true, true));
  if (full.length <= FOOTER_BUDGET) return full;
  const compact = join(segments(false, true));
  if (compact.length <= FOOTER_BUDGET) return compact;
  const items = [...segments(false, false), ...snapshot.notes];
  for (let n = items.length; n > 0; n--) {
    const more = n < items.length ? [`+${items.length - n}`] : [];
    const text = [...items.slice(0, n), ...resets, ...more].join(" | ");
    if (text.length <= FOOTER_BUDGET || n === 1) return text;
  }
  return compact;
}
