import type { Segment } from "./types";

/** 75.4 → "01:15.4" (or "1:02:03.0" when ≥ 1h). */
export function formatTime(sec: number, decimals = 1): string {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const sStr = s.toFixed(decimals).padStart(decimals > 0 ? 3 + decimals : 2, "0");
  const mm = String(m).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${sStr}` : `${mm}:${sStr}`;
}

/** Short human duration: "45 с", "2 мин 05 с", "1 ч 12 мин". */
export function formatDuration(sec: number): string {
  if (!isFinite(sec)) return "—";
  sec = Math.round(sec);
  if (sec < 60) return `${sec} с`;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h} ч ${String(m).padStart(2, "0")} мин`;
  return `${m} мин ${String(s).padStart(2, "0")} с`;
}

export function formatBytes(n: number): string {
  if (!n) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 2 ? 1 : 0)} ${units[i]}`;
}

const TC = /\d{1,3}(?::\d{1,2}){0,2}(?:[.,]\d+)?/g;

/**
 * Parse a timecode: "12:35", "00:12:35", "1:02:03,5", "755", "12:35.250".
 * Returns seconds or null.
 */
export function parseTime(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!/^\d{1,3}(?::\d{1,2}){0,2}(?:\.\d+)?$/.test(t)) return null;
  const parts = t.split(":");
  let sec = 0;
  for (const p of parts) sec = sec * 60 + parseFloat(p);
  // Minutes/seconds fields must be < 60 when there is a higher field.
  if (parts.length > 1 && parts.slice(1).some((p) => parseFloat(p) >= 60)) return null;
  return isFinite(sec) ? sec : null;
}

export interface ParsedTimings {
  segments: Segment[];
  errors: { line: number; text: string; reason: string }[];
}

/**
 * Parse a list of ranges, one per line:
 *   00:12:35 — 00:13:42
 *   25:10-26:05  Название
 */
export function parseTimingList(text: string, maxDuration?: number): ParsedTimings {
  const segments: Segment[] = [];
  const errors: ParsedTimings["errors"] = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    const found = line.match(TC) ?? [];
    if (found.length < 2) {
      errors.push({ line: idx + 1, text: line, reason: "нужно два времени: начало и конец" });
      return;
    }
    const a = parseTime(found[0] ?? "");
    const b = parseTime(found[1] ?? "");
    if (a == null || b == null) {
      errors.push({ line: idx + 1, text: line, reason: "не удалось разобрать время" });
      return;
    }
    if (b <= a) {
      errors.push({ line: idx + 1, text: line, reason: "конец должен быть позже начала" });
      return;
    }
    if (maxDuration != null && a >= maxDuration) {
      errors.push({ line: idx + 1, text: line, reason: "начало за пределами видео" });
      return;
    }
    segments.push({ start: a, end: maxDuration != null ? Math.min(b, maxDuration) : b });
  });
  return { segments, errors };
}

export function segmentsDuration(segs: Segment[]): number {
  return segs.reduce((acc, s) => acc + Math.max(0, s.end - s.start), 0);
}
