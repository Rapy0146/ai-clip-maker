import { describe, expect, it } from "vitest";
import { buildTracks, computePath, sampleAt, splitLayout, simplify, type VSample } from "../reframe";

// Two people: A on the left (x≈0.25), B on the right (x≈0.75). A talks 0–5 s, B talks 5–10 s.
function scene(): VSample[] {
  const out: VSample[] = [];
  for (let i = 0; i < 50; i++) {
    const t = i * 0.2;
    const wobble = (on: boolean) => (on ? 0.05 + (i % 2 ? 0.06 : 0) : 0.05);
    out.push({
      t,
      faces: [
        { x: 0.2, y: 0.3, w: 0.1, h: 0.18, mouth: wobble(t < 5) },
        { x: 0.7, y: 0.32, w: 0.1, h: 0.18, mouth: wobble(t >= 5) },
      ],
      people: [],
      saliency: null,
    });
  }
  return out;
}

describe("tracks", () => {
  it("links faces into one track per person", () => {
    const t = buildTracks(scene());
    expect(t.length).toBe(2);
    expect(t.every((x) => x.presence > 0.95)).toBe(true);
  });
});

describe("computePath", () => {
  it("speaker mode follows whoever talks, with a hold before switching", () => {
    const r = computePath(scene(), { mode: "speaker", smoothness: 0.5, windowW: 0.32 });
    const at = (t: number) => sampleAt(r.keys, t, { x: 0.5, y: 0.5 }).x;
    expect(at(3)).toBeLessThan(0.35); // on A
    expect(at(9.5)).toBeGreaterThan(0.65); // on B
    expect(at(5.3)).toBeLessThan(0.4); // not switched instantly (needs ~0.8 s)
  });
  it("face mode stays on the chosen person", () => {
    const r = computePath(scene(), { mode: "face", trackId: 2, smoothness: 0.5, windowW: 0.32 });
    const id2x = r.tracks.find((t) => t.id === 2)!.cx;
    expect(Math.abs(sampleAt(r.keys, 8, { x: 0, y: 0 }).x - id2x)).toBeLessThan(0.05);
  });
  it("small jitter is absorbed by the dead zone", () => {
    const s: VSample[] = Array.from({ length: 30 }, (_, i) => ({ t: i * 0.2, faces: [{ x: 0.45 + (i % 2 ? 0.01 : -0.01), y: 0.3, w: 0.1, h: 0.2 }], people: [], saliency: null }));
    const r = computePath(s, { mode: "face", smoothness: 0.6, windowW: 0.32 });
    const xs = r.keys.map((k) => k.x);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.005);
  });
  it("smart mode falls back to people and saliency when there are no faces", () => {
    const s: VSample[] = Array.from({ length: 10 }, (_, i) => ({ t: i * 0.2, faces: [], people: [], saliency: { x: 0.7, y: 0.4, w: 0.1, h: 0.1 } }));
    const r = computePath(s, { mode: "smart", smoothness: 0, windowW: 0.32 });
    expect(sampleAt(r.keys, 1.8, { x: 0, y: 0 }).x).toBeGreaterThan(0.7);
  });
});

describe("split & helpers", () => {
  it("puts the left person on top", () => {
    const l = splitLayout(scene())!;
    expect(l.top.x).toBeLessThan(l.bottom.x);
  });
  it("simplify keeps endpoints and shape", () => {
    const k = Array.from({ length: 11 }, (_, i) => ({ t: i, x: i / 10, y: 0.5 }));
    expect(simplify(k, 0.001)).toEqual([k[0], k[10]]);
  });
});
