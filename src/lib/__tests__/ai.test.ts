import { describe, expect, it } from "vitest";
import { cues, sentences, snapToSentence, toSrt, toTxt, toVtt, clipText } from "../ai";
import type { Word } from "../types";

const w = (t: string, s: number, e: number): Word => ({ t, s, e, p: 1 });
const words: Word[] = [
  w("Всем", 0, 0.2), w("привет,", 0.26, 0.5), w("это", 0.6, 0.7), w("подкаст.", 0.7, 1.2),
  w("Сегодня", 1.5, 1.9), w("говорим", 1.9, 2.3), w("о", 2.3, 2.4), w("деньгах!", 2.4, 3.0),
  w("После", 6.0, 6.3), w("паузы", 6.3, 6.8),
];

describe("transcript utils", () => {
  it("splits sentences like the Rust side", () => {
    expect(sentences(words).map((s) => [s.w0, s.w1])).toEqual([[0, 4], [4, 8], [8, 10]]);
  });
  it("snaps to nearest sentence boundary", () => {
    expect(snapToSentence(words, 1.4, "start")).toBe(1.5);
    expect(snapToSentence(words, 2.7, "end")).toBe(3.0);
  });
  it("builds valid SRT/VTT cues without overlaps", () => {
    const c = cues(words);
    for (let i = 1; i < c.length; i++) expect(c[i].s).toBeGreaterThanOrEqual(c[i - 1].e);
    const srt = toSrt(words);
    expect(srt.startsWith("1\n00:00:00,000 --> ")).toBe(true);
    expect(toVtt(words).startsWith("WEBVTT\n\n00:00:00.000 --> ")).toBe(true);
    expect(srt).toContain("После паузы");
  });
  it("TXT starts a new paragraph after a long pause", () => {
    const txt = toTxt(words);
    expect(txt.split("\n\n").length).toBe(2);
    expect(txt).toContain("[00:00:06]");
  });
  it("extracts clip text across segments", () => {
    expect(clipText(words, { segments: [{ start: 0, end: 1.2 }, { start: 6, end: 7 }] })).toBe("Всем привет, это подкаст. … После паузы");
  });
});
