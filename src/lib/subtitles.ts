// Subtitles → ASS (Advanced SubStation Alpha).
//
// One generator for both the live preview (libass in WebAssembly, JASSUB)
// and the export (libass inside FFmpeg) — so what you see is what you get.
// Text overlays and CTA buttons from the Branding section are emitted into
// the same file.

import type { Overlay, SubtitleStyle, SubWord } from "./types";

export const PLAY_W = 1080;
export const PLAY_H = 1920;

export interface FontDef {
  id: string;
  /** Family name as libass/FreeType sees it. */
  family: string;
  bold: boolean;
  label: string;
  file: string;
}

/** Bundled OFL fonts (src-tauri/resources/fonts), all with Cyrillic. */
export const FONTS: FontDef[] = [
  { id: "montserrat-black", family: "Montserrat Black", bold: false, label: "Montserrat Black", file: "Montserrat-Black.ttf" },
  { id: "montserrat-extrabold", family: "Montserrat ExtraBold", bold: false, label: "Montserrat ExtraBold", file: "Montserrat-ExtraBold.ttf" },
  { id: "montserrat-semibold", family: "Montserrat SemiBold", bold: false, label: "Montserrat SemiBold", file: "Montserrat-SemiBold.ttf" },
  { id: "russo", family: "Russo One", bold: false, label: "Russo One", file: "RussoOne-Regular.ttf" },
  { id: "ptsans", family: "PT Sans", bold: true, label: "PT Sans Bold", file: "PT_Sans-Web-Bold.ttf" },
  { id: "play", family: "Play", bold: true, label: "Play Bold", file: "Play-Bold.ttf" },
  { id: "rubikmono", family: "Rubik Mono One", bold: false, label: "Rubik Mono One", file: "RubikMonoOne-Regular.ttf" },
];

export const fontById = (id: string) => FONTS.find((f) => f.id === id) ?? FONTS[0];

export const defaultStyle = (): SubtitleStyle => ({
  font: "montserrat-extrabold",
  size: 76,
  color: "#FFFFFF",
  highlightMode: "color",
  highlightColor: "#FFD400",
  keywordColor: "#3EE07F",
  outlineColor: "#000000",
  outline: 5,
  shadowColor: "#000000",
  shadow: 2,
  box: false,
  boxColor: "#000000",
  boxOpacity: 0.6,
  uppercase: false,
  lineSpacing: 6,
  position: 0.7,
  maxWordsPerLine: 4,
  maxLines: 2,
  animation: "pop",
  reveal: "page",
  revealMs: 90,
});

export interface Preset {
  id: string;
  name: string;
  style: SubtitleStyle;
}

const base = defaultStyle();
export const PRESETS: Preset[] = [
  { id: "minimal", name: "Минимализм", style: { ...base, font: "montserrat-semibold", size: 62, highlightMode: "none", outline: 0, shadow: 3, maxWordsPerLine: 6, animation: "fade" } },
  { id: "bold", name: "Крупные жирные", style: { ...base, font: "montserrat-black", size: 104, uppercase: true, outline: 8, shadow: 0, maxWordsPerLine: 2, maxLines: 2, highlightMode: "none", animation: "pop", position: 0.62 } },
  { id: "podcast", name: "Подкаст", style: { ...base } },
  { id: "karaoke", name: "Караоке", style: { ...base, highlightMode: "karaoke", highlightColor: "#FF4FD8", maxWordsPerLine: 5, animation: "none" } },
  { id: "keywords", name: "Ключевые слова", style: { ...base, highlightMode: "keywords", keywordColor: "#3EE07F", font: "montserrat-black", size: 84, uppercase: true, maxWordsPerLine: 3, animation: "pop" } },
  { id: "animated", name: "Анимированные", style: { ...base, font: "russo", size: 88, reveal: "word", animation: "bounce", highlightMode: "color", highlightColor: "#58C7FF", maxWordsPerLine: 3 } },
  { id: "outline", name: "Обводка и тень", style: { ...base, font: "ptsans", size: 82, highlightMode: "none", outline: 7, shadow: 8, animation: "none" } },
  { id: "box", name: "Плашка", style: { ...base, font: "montserrat-extrabold", size: 66, box: true, boxColor: "#000000", boxOpacity: 0.65, outline: 0, shadow: 0, highlightMode: "box", highlightColor: "#FF5A4E", maxWordsPerLine: 4, animation: "none" } },
];

// ---------------------------------------------------------------- helpers

/** "#RRGGBB" + opacity (0..1) → ASS "&HAABBGGRR" (alpha 00 = opaque). */
export function assColor(hex: string, opacity = 1): string {
  const h = hex.replace("#", "").padEnd(6, "0");
  const [r, g, b] = [h.slice(0, 2), h.slice(2, 4), h.slice(4, 6)];
  const a = Math.round((1 - Math.min(1, Math.max(0, opacity))) * 255).toString(16).padStart(2, "0");
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

const c = (hex: string) => assColor(hex).replace(/^&H00/, "&H"); // \c tags take &HBBGGRR&

export function assTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

const escapeText = (t: string) => t.replace(/[{}\\]/g, "").replace(/\n/g, " ");

const ENDS = /[.!?…]["»”)]*$/;

export interface Page {
  start: number;
  end: number;
  /** Word indexes per line. */
  lines: number[][];
}

/**
 * Group words into pages (what is on screen at once): ≤ maxWordsPerLine ×
 * maxLines words, a new page after sentence ends and pauses > 0.7 s.
 */
export function paginate(words: SubWord[], style: Pick<SubtitleStyle, "maxWordsPerLine" | "maxLines">): Page[] {
  const per = Math.max(1, style.maxWordsPerLine);
  const cap = per * Math.max(1, style.maxLines);
  const pages: Page[] = [];
  let cur: number[] = [];
  const flush = () => {
    if (!cur.length) return;
    const lines: number[][] = [];
    for (let i = 0; i < cur.length; i += per) lines.push(cur.slice(i, i + per));
    pages.push({ start: words[cur[0]].s, end: words[cur[cur.length - 1]].e, lines });
    cur = [];
  };
  words.forEach((w, i) => {
    if (cur.length && (cur.length >= cap || w.s - words[cur[cur.length - 1]].e > 0.7)) flush();
    cur.push(i);
    if (ENDS.test(w.t) && cur.length >= Math.min(cap, per)) flush();
  });
  flush();
  // Keep each page on screen until the next one starts (no flicker in short gaps).
  // Linger a moment after the last word, but never overlap the next page.
  for (let i = 0; i < pages.length; i++) {
    const next = pages[i + 1];
    pages[i].end = next ? Math.min(next.start, pages[i].end + 0.6) : pages[i].end + 0.4;
    if (pages[i].end <= pages[i].start) pages[i].end = pages[i].start + 0.25;
  }
  return pages;
}

/** Heuristic keywords: numbers, emphatic words, long rare-ish words. */
export function autoKeywords(words: SubWord[]): SubWord[] {
  const stop = new Set(["который", "которые", "потому", "сегодня", "because", "actually", "something", "everything"]);
  return words.map((w) => {
    const plain = w.t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const k = /\d/.test(plain) || w.t.endsWith("!") || (plain.length >= 8 && !stop.has(plain));
    return { ...w, k: w.k ?? k };
  });
}

// ---------------------------------------------------------------- ASS

function header(styles: string[]): string {
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${PLAY_W}`,
    `PlayResY: ${PLAY_H}`,
    "WrapStyle: 2",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    ...styles,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");
}

function styleLine(name: string, s: SubtitleStyle): string {
  const f = fontById(s.font);
  // BorderStyle 3 = opaque box behind text (uses OutlineColour as box colour).
  const border = s.box ? 3 : 1;
  const outlineCol = s.box ? assColor(s.boxColor, s.boxOpacity) : assColor(s.outlineColor);
  const outline = s.box ? Math.max(8, Math.round(s.size * 0.18)) : s.outline;
  return `Style: ${name},${f.family},${s.size},${assColor(s.color)},${assColor(s.highlightColor)},${outlineCol},${assColor(s.shadowColor, 0.55)},${f.bold ? -1 : 0},0,0,0,100,100,0,0,${border},${outline},${s.box ? 0 : s.shadow},5,40,40,40,1`;
}

function wordText(w: SubWord, s: SubtitleStyle) {
  return escapeText(s.uppercase ? w.t.toUpperCase() : w.t);
}

/** Build the text of one line at the moment when `cur` is the spoken word. */
function lineText(words: SubWord[], idx: number[], cur: number, s: SubtitleStyle, sinceWord: number): string {
  return idx
    .map((i) => {
      const w = words[i];
      const t = wordText(w, s);
      const hidden = s.reveal === "word" && i > cur;
      if (hidden) return `{\\alpha&HFF&}${t}{\\alpha&H00&}`; // keeps layout stable
      let tags = "";
      const isCur = i === cur;
      if (s.highlightMode === "color" && isCur) tags += `\\c${c(s.highlightColor)}&`;
      if (s.highlightMode === "karaoke" && i <= cur) tags += `\\c${c(s.highlightColor)}&`;
      if (s.highlightMode === "keywords" && w.k) tags += `\\c${c(s.keywordColor)}&`;
      if (s.highlightMode === "box" && isCur) tags += `\\3c${c(s.highlightColor)}&`;
      if (isCur && sinceWord < 0.25) {
        if (s.animation === "pop") tags += `\\fscx118\\fscy118\\t(0,${Math.round(s.revealMs + 60)},\\fscx100\\fscy100)`;
        if (s.animation === "bounce") tags += `\\fscx80\\fscy80\\t(0,${Math.round(s.revealMs)},\\fscx115\\fscy115)\\t(${Math.round(s.revealMs)},${Math.round(s.revealMs * 2)},\\fscx100\\fscy100)`;
      }
      if (s.reveal === "word" && isCur && sinceWord < 0.25) tags += `\\alpha&HFF&\\t(0,${Math.round(s.revealMs)},\\alpha&H00&)`;
      if (s.highlightMode === "keywords" && w.k && !tags.includes("\\c")) tags += `\\c${c(s.keywordColor)}&`;
      if (!tags) return t;
      // reset after the word so colours don't leak
      return `{${tags}}${t}{\\r}`;
    })
    .join(" ");
}

export function subtitleEvents(words: SubWord[], s: SubtitleStyle, styleName = "Sub"): string[] {
  if (!words.length) return [];
  const pages = paginate(words, s);
  const lineH = s.size * 1.18 + s.lineSpacing + (s.box ? s.size * 0.25 : 0);
  const cx = PLAY_W / 2;
  const out: string[] = [];
  const perWord = s.highlightMode !== "none" || s.reveal === "word" || s.animation === "pop" || s.animation === "bounce";
  for (const p of pages) {
    const n = p.lines.length;
    const y0 = s.position * PLAY_H - ((n - 1) * lineH) / 2;
    const pageWords = p.lines.flat();
    // Time slices: each word from its start to the next word's start.
    const slices: { from: number; to: number; cur: number }[] = [];
    if (perWord) {
      pageWords.forEach((wi, k) => {
        const from = k === 0 ? p.start : words[wi].s;
        const to = k + 1 < pageWords.length ? words[pageWords[k + 1]].s : p.end;
        if (to > from) slices.push({ from, to, cur: wi });
      });
    } else {
      slices.push({ from: p.start, to: p.end, cur: -1 });
    }
    slices.forEach((sl, si) => {
      p.lines.forEach((li, ln) => {
        const fade = s.animation === "fade" && si === 0 ? `\\fad(${Math.round(s.revealMs + 60)},0)` : "";
        const pos = `{\\an5\\pos(${cx},${Math.round(y0 + ln * lineH)})${fade}}`;
        out.push(`Dialogue: 0,${assTime(sl.from)},${assTime(sl.to)},${styleName},,0,0,0,,${pos}${lineText(words, li, sl.cur, s, sl.cur >= 0 ? 0 : 1)}`);
      });
    });
  }
  return out;
}

// ---------------------------------------------------------------- overlays (text / CTA)

function overlayStyle(o: Overlay, name: string): string {
  const f = fontById(o.font ?? "montserrat-extrabold");
  const size = o.fontSize ?? 64;
  const box = o.kind === "cta" || !!o.bg;
  const bg = assColor(o.bgColor ?? "#FF5A4E", box ? o.opacity * (o.bgOpacity ?? 1) : 0);
  return `Style: ${name},${f.family},${size},${assColor(o.color ?? "#FFFFFF", o.opacity)},&H000000FF,${box ? bg : assColor("#000000", o.opacity)},&H80000000,${f.bold ? -1 : 0},0,0,0,100,100,0,0,${box ? 3 : 1},${box ? Math.round(size * 0.45) : 4},0,5,40,40,40,1`;
}

function overlayAnim(o: Overlay, dur: number): string {
  const fi = Math.round((o.fadeIn ?? 0.3) * 1000);
  const fo = Math.round((o.fadeOut ?? 0.3) * 1000);
  const x = Math.round(o.x * PLAY_W);
  const y = Math.round(o.y * PLAY_H);
  switch (o.animation) {
    case "slide":
      return `\\move(${x},${y + 160},${x},${y},0,${fi || 300})\\fad(${fi},${fo})`;
    case "pop":
      return `\\pos(${x},${y})\\fscx60\\fscy60\\t(0,${fi || 250},\\fscx100\\fscy100)\\fad(${fi},${fo})`;
    case "none":
      return `\\pos(${x},${y})`;
    default:
      return `\\pos(${x},${y})\\fad(${Math.min(fi, dur * 400)},${Math.min(fo, dur * 400)})`;
  }
}

export function overlayEvents(overlays: Overlay[], clipDuration: number): { styles: string[]; events: string[] } {
  const styles: string[] = [];
  const events: string[] = [];
  overlays
    .filter((o) => (o.kind === "text" || o.kind === "cta") && o.text?.trim())
    .forEach((o, i) => {
      const name = `Ov${i}`;
      styles.push(overlayStyle(o, name));
      const start = Math.max(0, o.start);
      const end = Math.min(clipDuration, o.end ?? clipDuration);
      if (end <= start) return;
      const text = escapeText(o.uppercase ? o.text!.toUpperCase() : o.text!).replace(/\\N/g, "");
      events.push(`Dialogue: 2,${assTime(start)},${assTime(end)},${name},,0,0,0,,{\\an5${overlayAnim(o, end - start)}}${text}`);
    });
  return { styles, events };
}

/** Complete .ass document for a clip. */
export function buildAss(words: SubWord[] | null, style: SubtitleStyle | null, overlays: Overlay[], clipDuration: number): string {
  const ov = overlayEvents(overlays, clipDuration);
  const styles = [...(style ? [styleLine("Sub", style)] : []), ...ov.styles];
  const events = [...(words && style ? subtitleEvents(words, style) : []), ...ov.events];
  return header(styles.length ? styles : [styleLine("Sub", defaultStyle())]) + "\n" + events.join("\n") + "\n";
}

/** Words of the transcript that fall into a clip, re-timed to clip time. */
export function clipWords(words: { t: string; s: number; e: number }[], segments: { start: number; end: number }[]): SubWord[] {
  const out: SubWord[] = [];
  let offset = 0;
  for (const seg of segments) {
    for (const w of words) {
      if (w.e <= seg.start + 0.02 || w.s >= seg.end - 0.02) continue;
      out.push({ t: w.t, s: Math.max(0, w.s - seg.start) + offset, e: Math.min(seg.end, w.e) - seg.start + offset });
    }
    offset += seg.end - seg.start;
  }
  return out;
}
