// Automatic vertical reframing: turn per-frame detections (Apple Vision) into
// a smooth "virtual camera" path for the 9:16 crop window.
//
//  1. Faces are linked across samples into tracks (one per person).
//  2. A target is chosen per sample: the selected person (face mode), the
//     person who is speaking (speaker mode: mouth movement), or the best
//     subject (smart mode: faces → people → visual saliency).
//  3. The path is smoothed with a dead zone (no jitter for small movements)
//     and exponential easing; speaker switches use a quick pan.

import type { CropKey, CropMode } from "./types";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
  conf?: number;
  mouth?: number | null;
}

export interface VSample {
  /** clip time, seconds */
  t: number;
  faces: Box[];
  people: Box[];
  saliency: Box | null;
}

export interface Track {
  id: number;
  /** sample index → box */
  boxes: Map<number, Box>;
  presence: number;
  area: number;
  cx: number;
  cy: number;
}

const center = (b: Box) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Link face boxes across samples by proximity. */
export function buildTracks(samples: VSample[]): Track[] {
  type Live = { id: number; last: Box; lastIdx: number; boxes: Map<number, Box> };
  const live: Live[] = [];
  const all: Live[] = [];
  let next = 1;
  samples.forEach((s, i) => {
    const used = new Set<Live>();
    // biggest faces first
    [...s.faces].sort((a, b) => b.w * b.h - a.w * a.h).forEach((f) => {
      const c = center(f);
      let best: Live | null = null;
      let bestD = Infinity;
      for (const l of live) {
        if (used.has(l) || i - l.lastIdx > 15) continue; // lost for > ~3 s at 5 fps
        const lc = center(l.last);
        const d = Math.hypot(c.x - lc.x, c.y - lc.y);
        const sizeRatio = (f.w * f.h) / Math.max(1e-6, l.last.w * l.last.h);
        if (d < Math.max(0.12, l.last.w * 1.2) && sizeRatio > 0.4 && sizeRatio < 2.5 && d < bestD) {
          best = l;
          bestD = d;
        }
      }
      if (!best) {
        best = { id: next++, last: f, lastIdx: i, boxes: new Map() };
        live.push(best);
        all.push(best);
      }
      best.last = f;
      best.lastIdx = i;
      best.boxes.set(i, f);
      used.add(best);
    });
  });
  const n = Math.max(1, samples.length);
  const tracks = all.map((l) => {
    const bs = [...l.boxes.values()];
    return {
      id: l.id,
      boxes: l.boxes,
      presence: l.boxes.size / n,
      area: bs.reduce((a, b) => a + b.w * b.h, 0) / bs.length,
      cx: bs.reduce((a, b) => a + center(b).x, 0) / bs.length,
      cy: bs.reduce((a, b) => a + center(b).y, 0) / bs.length,
    };
  });
  // Drop flickers (false detections), keep at least the best one.
  const solid = tracks.filter((t) => t.presence >= 0.15);
  const out = (solid.length ? solid : tracks.sort((a, b) => b.presence - a.presence).slice(0, 1)).sort((a, b) => b.presence * b.area - a.presence * a.area);
  // Stable, human-friendly ids: 1 = most prominent person.
  return out.map((t, i) => ({ ...t, id: i + 1 }));
}

/** How much a person is talking around sample i: mouth movement variability. */
export function speakingScores(track: Track, samples: VSample[], windowSec = 0.8): number[] {
  return samples.map((s, i) => {
    const vals: number[] = [];
    for (let j = i; j >= 0 && s.t - samples[j].t <= windowSec; j--) {
      const m = track.boxes.get(j)?.mouth;
      if (m != null) vals.push(m);
    }
    for (let j = i + 1; j < samples.length && samples[j].t - s.t <= windowSec; j++) {
      const m = track.boxes.get(j)?.mouth;
      if (m != null) vals.push(m);
    }
    if (vals.length < 3) return 0;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    return sd / Math.max(0.02, mean + 0.02); // relative movement, robust to face size
  });
}

export interface PathOptions {
  mode: CropMode;
  trackId?: number | null;
  /** 0 snappy … 1 very smooth */
  smoothness: number;
  /** horizontal size of the crop window as a fraction of frame width (for the dead zone) */
  windowW: number;
}

export interface PathResult {
  keys: CropKey[];
  tracks: Track[];
  /** active person per sample (speaker/smart modes) */
  active: (number | null)[];
  usedMode: CropMode;
}

function activeSpeakers(tracks: Track[], samples: VSample[]): (number | null)[] {
  const scores = tracks.map((t) => speakingScores(t, samples));
  const out: (number | null)[] = [];
  let cur: number | null = null;
  let since = -Infinity; // time the current shot started
  let challenger: { id: number; from: number } | null = null;
  samples.forEach((s, i) => {
    const visible = tracks.map((t, k) => ({ id: t.id, sc: t.boxes.has(i) ? scores[k][i] : -1 }));
    const best = visible.reduce((a, b) => (b.sc > a.sc ? b : a), { id: -1, sc: -1 });
    if (cur == null || !tracks.find((t) => t.id === cur)?.boxes.has(i)) {
      // nobody yet, or current person left the frame
      if (best.sc >= 0) {
        cur = best.id;
        since = s.t;
      }
    } else if (best.id !== cur && best.sc > 0.08) {
      const curSc = visible.find((v) => v.id === cur)?.sc ?? 0;
      if (best.sc > curSc * 1.35 + 0.02) {
        if (!challenger || challenger.id !== best.id) challenger = { id: best.id, from: s.t };
        // switch only if the other person keeps talking ≥ 0.8 s and the current shot lasted ≥ 1.5 s
        if (s.t - challenger.from >= 0.8 && s.t - since >= 1.5) {
          cur = best.id;
          since = s.t;
          challenger = null;
        }
      } else {
        challenger = null;
      }
    }
    out.push(cur);
  });
  return out;
}

export function computePath(samples: VSample[], o: PathOptions): PathResult {
  const tracks = buildTracks(samples);
  let mode: CropMode = o.mode;
  if (mode === "smart") {
    const talkers = tracks.filter((t) => speakingScores(t, samples).some((x) => x > 0.12)).length;
    mode = tracks.length >= 2 && talkers >= 2 ? "speaker" : tracks.length ? "face" : "smart";
  }
  let active: (number | null)[] = samples.map(() => null);
  if (mode === "speaker") active = activeSpeakers(tracks, samples);
  if (mode === "face") {
    const id = tracks.find((t) => t.id === o.trackId)?.id ?? tracks[0]?.id ?? null;
    active = samples.map(() => id);
  }

  // Raw target per sample.
  const raw: ({ x: number; y: number } | null)[] = samples.map((s, i) => {
    const id = active[i];
    if (id != null) {
      const b = tracks.find((t) => t.id === id)?.boxes.get(i);
      if (b) return { x: b.x + b.w / 2, y: b.y + b.h * 0.55 };
      return null; // person momentarily not detected → hold
    }
    if (mode === "smart") {
      const p = [...s.people].sort((a, b) => b.w * b.h - a.w * a.h)[0];
      if (p) return { x: p.x + p.w / 2, y: p.y + p.h * 0.35 };
      if (s.saliency) return center(s.saliency);
    }
    return null;
  });

  // Fill gaps: hold last known, back-fill the beginning.
  const firstKnown = raw.find((r) => r) ?? { x: 0.5, y: 0.5 };
  let last = firstKnown;
  const filled = raw.map((r) => (r ? (last = r) : last));

  // Smooth: dead zone + exponential easing; faster after a speaker switch.
  const dz = o.windowW * (0.12 + 0.18 * o.smoothness);
  const alphaBase = 0.55 - 0.42 * o.smoothness; // per 0.2 s sample
  const keys: CropKey[] = [];
  let cam = { ...filled[0] };
  let panUntil = -1;
  samples.forEach((s, i) => {
    if (i > 0 && active[i] != null && active[i] !== active[i - 1]) panUntil = s.t + 0.5;
    const tgt = filled[i];
    const dx = tgt.x - cam.x;
    const dy = tgt.y - cam.y;
    const fast = s.t <= panUntil;
    const a = fast ? 0.75 : alphaBase;
    if (fast || Math.abs(dx) > dz) cam.x += (fast ? dx : dx - Math.sign(dx) * dz * 0.5) * a;
    if (fast || Math.abs(dy) > dz) cam.y += (fast ? dy : dy - Math.sign(dy) * dz * 0.5) * a;
    keys.push({ t: +s.t.toFixed(3), x: +cam.x.toFixed(4), y: +cam.y.toFixed(4) });
  });
  return { keys: simplify(keys, 0.002), tracks, active, usedMode: mode };
}

/** Drop keys that linear interpolation reproduces within `eps`. */
export function simplify(keys: CropKey[], eps: number): CropKey[] {
  if (keys.length <= 2) return keys;
  const out = [keys[0]];
  for (let i = 1; i < keys.length - 1; i++) {
    const a = out[out.length - 1];
    const b = keys[i + 1];
    const k = keys[i];
    const f = (k.t - a.t) / Math.max(1e-6, b.t - a.t);
    if (Math.abs(a.x + (b.x - a.x) * f - k.x) > eps || Math.abs(a.y + (b.y - a.y) * f - k.y) > eps) out.push(k);
  }
  out.push(keys[keys.length - 1]);
  return out;
}

/** Camera centre at clip time t (linear between keys). */
export function sampleAt(keys: CropKey[] | undefined, t: number, fallback: { x: number; y: number }): { x: number; y: number } {
  if (!keys || !keys.length) return fallback;
  if (t <= keys[0].t) return keys[0];
  const last = keys[keys.length - 1];
  if (t >= last.t) return last;
  let lo = 0;
  let hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = keys[lo];
  const b = keys[hi];
  const f = (t - a.t) / (b.t - a.t);
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/** Split screen: the two most prominent people, left → top, right → bottom. */
export function splitLayout(samples: VSample[]): { top: { x: number; y: number }; bottom: { x: number; y: number } } | null {
  const tracks = buildTracks(samples).slice(0, 2);
  if (tracks.length < 2) return null;
  const median = (t: Track) => {
    const xs = [...t.boxes.values()].map((b) => b.x + b.w / 2).sort((a, b) => a - b);
    const ys = [...t.boxes.values()].map((b) => b.y + b.h * 0.55).sort((a, b) => a - b);
    return { x: xs[xs.length >> 1], y: ys[ys.length >> 1] };
  };
  const [a, b] = tracks.map(median).sort((p, q) => p.x - q.x);
  return { top: a, bottom: b };
}
