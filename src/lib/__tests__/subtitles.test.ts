import { describe, expect, it } from "vitest";
import { assColor, assTime, buildAss, clipWords, paginate, PRESETS, defaultStyle, autoKeywords } from "../subtitles";
import type { Overlay, SubWord } from "../types";

const w = (t: string, s: number, e: number): SubWord => ({ t, s, e });
const words = [w("Привет,", 0, 0.4), w("это", 0.5, 0.7), w("наш", 0.7, 0.9), w("подкаст.", 0.9, 1.5), w("Сегодня", 3, 3.4), w("о", 3.4, 3.5), w("деньгах!", 3.5, 4.2)];

describe("ASS basics", () => {
  it("converts colours to ASS order with alpha", () => {
    expect(assColor("#FF0000")).toBe("&H000000FF");
    expect(assColor("#00FF00", 0.5)).toBe("&H8000FF00");
  });
  it("formats time as h:mm:ss.cc", () => {
    expect(assTime(75.456)).toBe("0:01:15.46");
  });
});

describe("paginate", () => {
  it("breaks at sentence ends, pauses and capacity", () => {
    const pages = paginate(words, { maxWordsPerLine: 2, maxLines: 2 });
    expect(pages.map((p) => p.lines)).toEqual([[[0, 1], [2, 3]], [[4, 5], [6]]]);
    expect(pages[0].end).toBeLessThanOrEqual(pages[1].start);
  });
  it("one word per line", () => {
    expect(paginate(words, { maxWordsPerLine: 1, maxLines: 1 }).length).toBe(7);
  });
});

describe("clipWords", () => {
  it("re-times words of several segments to clip time", () => {
    const src = [w("a", 10, 10.5), w("b", 11, 11.5), w("c", 50, 50.5), w("d", 60, 60.5)];
    const out = clipWords(src, [{ start: 10, end: 12 }, { start: 50, end: 51 }]);
    expect(out.map((x) => [x.t, x.s, x.e])).toEqual([["a", 0, 0.5], ["b", 1, 1.5], ["c", 2, 2.5]]);
  });
});

describe("buildAss", () => {
  it("highlights the current word and positions lines", () => {
    const ass = buildAss(words, { ...defaultStyle(), highlightMode: "color", highlightColor: "#FFD400" }, [], 5);
    expect(ass).toContain("PlayResX: 1080");
    expect(ass).toContain("Style: Sub,Montserrat ExtraBold,76");
    expect(ass).toContain("\\c&H00D4FF&");
    expect(ass).toMatch(/\\an5\\pos\(540,\d+\)/);
    // one event per spoken word (each phrase fits on one line of ≤ 4 words)
    expect(ass.split("\n").filter((l) => l.startsWith("Dialogue")).length).toBe(7);
  });
  it("word reveal keeps future words invisible", () => {
    const ass = buildAss(words, { ...defaultStyle(), reveal: "word" }, [], 5);
    expect(ass).toContain("{\\alpha&HFF&}");
  });
  it("every preset produces valid events", () => {
    for (const p of PRESETS) {
      const ass = buildAss(autoKeywords(words), p.style, [], 5);
      expect(ass.split("\n").filter((l) => l.startsWith("Dialogue")).length, p.id).toBeGreaterThan(0);
      expect(ass, p.id).not.toContain("undefined");
      expect(ass, p.id).not.toContain("NaN");
    }
  });
  it("adds text and CTA overlays with timing", () => {
    const o: Overlay = { id: "1", kind: "cta", name: "CTA", text: "Подпишись", x: 0.5, y: 0.85, width: 0.5, opacity: 1, start: 1, end: 3, fadeIn: 0.3, fadeOut: 0.3, animation: "pop" };
    const ass = buildAss(null, null, [o], 5);
    expect(ass).toContain("Style: Ov0,");
    expect(ass).toContain("Dialogue: 2,0:00:01.00,0:00:03.00,Ov0");
    expect(ass).toContain("Подпишись");
  });
});
