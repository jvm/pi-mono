import { createHash } from "node:crypto";
import { canonicalWebUrl, safeUrl } from "./urls.js";
import { safePrefix } from "./limits.js";
import type { Passage } from "./types.js";

export function sourceId(url: string) {
  return createHash("sha256").update(canonicalWebUrl(url)).digest("hex").slice(0,16);
}

export function strings(value: unknown, limit = 20): string[] | undefined {
  if (!Array.isArray(value)) return;
  // Never split an identifier (or a credential before output redaction).
  return value.filter((s): s is string => typeof s === "string" && s.length <= 256).slice(0,limit);
}

export function urls(value: unknown, limit = 20) {
  return Array.isArray(value) ? value.flatMap(v => safeUrl(v?.url ?? v?.src ?? v) ?? []).slice(0,limit) : undefined;
}

export function passages(value: any): Passage[] {
  const list = Array.isArray(value) ? value : value?.snippets ?? [value];
  if (!Array.isArray(list)) return [];
  return list.flatMap((v: any, i: number) => {
    const text = typeof v === "string" ? v : v?.text ?? v?.content ?? v?.markdown;
    return typeof text === "string" && text.trim() ? [{ text, rank: Number.isSafeInteger(v?.rank) && v.rank > 0 ? v.rank : i+1,
      ...(typeof v?.heading === "string" && v.heading.length <= 256 ? { heading: v.heading } : {}),
      ...(Number.isFinite(v?.relevance ?? v?.score) ? { relevance: v.relevance ?? v.score } : {}) }] : [];
  });
}

export function focused(items: Passage[], limit: number, characters: number) {
  const selected: Passage[] = [];
  let used = 0;
  for (const item of items.slice(0,limit)) {
    const text = safePrefix(item.text, characters-used);
    if (!text) break;
    selected.push({ ...item, text });
    used += text.length;
  }
  return { passages: selected, omittedPassageCount: items.length-selected.length,
    omittedPassageCharacters: items.reduce((n,p) => n+p.text.length,0)-used };
}
