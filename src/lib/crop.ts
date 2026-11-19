import type { CropSettings } from "./types";

const even = (v: number) => {
  const r = Math.max(2, Math.round(v));
  return r - (r % 2);
};

/**
 * Source rectangle cut out for a crop. Mirrors `crop_rect` in
 * src-tauri/src/export.rs exactly, so the preview matches the export.
 */
export function cropRect(sw: number, sh: number, ow: number, oh: number, crop: CropSettings) {
  const aspect = ow / oh;
  const zoom = Math.min(4, Math.max(1, crop.zoom));
  let cw: number, ch: number;
  if (sw / sh > aspect) {
    ch = sh / zoom;
    cw = ch * aspect;
  } else {
    cw = sw / zoom;
    ch = cw / aspect;
  }
  cw = Math.min(even(Math.min(cw, sw)), sw - (sw % 2));
  ch = Math.min(even(Math.min(ch, sh)), sh - (sh % 2));
  const x = Math.round(clamp(crop.x * sw - cw / 2, 0, sw - cw));
  const y = Math.round(clamp(crop.y * sh - ch / 2, 0, sh - ch));
  return { w: cw, h: ch, x, y };
}

export function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

export const defaultCrop = (): CropSettings => ({ mode: "center", x: 0.5, y: 0.5, zoom: 1 });
