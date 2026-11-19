// Per-clip vertical effects: camera tracking, subtitles, branding overlays,
// templates, and assembling the export spec. Pure logic + job wiring; the
// pages only call these.
import { create } from "zustand";
import { api, errorText, type ExportSpec } from "./api";
import { aiConfig, useTranscripts } from "./ai";
import { playablePath } from "./importer";
import { computePath, splitLayout, type PathResult, type VSample } from "./reframe";
import { autoKeywords, buildAss, clipWords, defaultStyle, PRESETS } from "./subtitles";
import { segmentsDuration } from "./time";
import { useProject, mediaById, patchClip, uid } from "../store/project";
import { useUi, toast } from "../store/ui";
import type { Clip, ClipSubtitles, CropMode, Overlay, Project, SubtitleStyle } from "./types";

// ---------------------------------------------------------------- vision samples cache

interface VisionData {
  w: number;
  h: number;
  samples: VSample[];
}

export const useVision = create<{
  byClip: Record<string, VisionData | null | undefined>;
  results: Record<string, PathResult | undefined>;
  load: (projectId: string, clipId: string) => Promise<VisionData | null>;
  setResult: (clipId: string, r: PathResult) => void;
}>((set, get) => ({
  byClip: {},
  results: {},
  async load(projectId, clipId) {
    if (get().byClip[clipId] !== undefined) return get().byClip[clipId] ?? null;
    const v = await api.visionLoad(projectId, clipId).catch(() => null);
    set({ byClip: { ...get().byClip, [clipId]: v } });
    return v;
  },
  setResult: (clipId, r) => set({ results: { ...get().results, [clipId]: r } }),
}));

/** Signature of what the analysis depends on — re-analyse when it changes. */
export const segKey = (c: Clip) => c.segments.map((s) => `${s.start.toFixed(2)}-${s.end.toFixed(2)}`).join("|");
const analyzedFor: Record<string, string> = {};
const pendingMode: Record<string, CropMode> = {};
export const isAnalysisStale = (c: Clip) => TRACKING_MODES.includes(c.crop.mode) && c.crop.analyzedKey !== segKey(c);

export const TRACKING_MODES: CropMode[] = ["smart", "face", "speaker", "split"];

/** Switch a clip to a crop mode; tracking modes analyse the video first if needed. */
export async function setCropMode(clip: Clip, mode: CropMode) {
  const { project, update } = useProject.getState();
  if (!project) return;
  update((p) => patchClip(p, clip.id, (c) => ({ crop: { ...c.crop, mode, ...(mode === "center" ? { x: 0.5, y: 0.5 } : {}) } })));
  if (!TRACKING_MODES.includes(mode)) return;
  const data = await useVision.getState().load(project.id, clip.id);
  if (data && clip.crop.analyzedKey === segKey(clip)) {
    recomputeCamera(clip.id);
  } else {
    pendingMode[clip.id] = mode;
    startVision(clip);
  }
}

export function startVision(clip: Clip) {
  const p = useProject.getState().project!;
  const m = mediaById(p, clip.mediaId);
  if (!m) return;
  const video = playablePath(m);
  if (!video) {
    toast("Видео ещё готовится к просмотру — попробуйте через минуту", "info");
    return;
  }
  const fps = { fast: 3, balanced: 5, quality: 8 }[useUi.getState().settings.performanceMode];
  analyzedFor[clip.id] = segKey(clip);
  api.jobVision({ projectId: p.id, clipId: clip.id, title: clip.title, videoPath: video, segments: clip.segments, fps }).catch((e) => toast(errorText(e), "error"));
}

export async function onVisionDone(projectId: string | null, clipId: string | null) {
  const p = useProject.getState().project;
  if (!p || p.id !== projectId || !clipId) return;
  useVision.setState((s) => ({ byClip: { ...s.byClip, [clipId]: undefined } }));
  await useVision.getState().load(p.id, clipId);
  const key = analyzedFor[clipId];
  if (key) useProject.getState().update((pp) => patchClip(pp, clipId, (c) => ({ crop: { ...c.crop, analyzedKey: key } })), { silent: true });
  recomputeCamera(clipId);
  delete pendingMode[clipId];
}

/** Recompute the camera path for the clip's current mode and settings. */
export function recomputeCamera(clipId: string) {
  const { project, update } = useProject.getState();
  const clip = project?.clips.find((c) => c.id === clipId);
  const data = useVision.getState().byClip[clipId];
  if (!project || !clip || !data) return;
  const m = mediaById(project, clip.mediaId)!;
  const { width: ow, height: oh } = project.exportSettings;
  const windowW = Math.min(1, ((m.info.height * ow) / oh / clip.crop.zoom) / m.info.width);
  const mode = clip.crop.mode;
  if (mode === "split") {
    const l = splitLayout(data.samples);
    if (!l) {
      toast("Для разделения экрана нужно два человека в кадре — найден один или никого.", "info");
      update((p) => patchClip(p, clipId, (c) => ({ crop: { ...c.crop, mode: "smart" } })), { silent: true });
      return recomputeCamera(clipId);
    }
    update((p) => patchClip(p, clipId, (c) => ({ crop: { ...c.crop, split: { ...l, zoom: c.crop.split?.zoom ?? 1.25 } } })), { silent: true });
    useVision.getState().setResult(clipId, computePath(data.samples, { mode: "face", smoothness: 0.5, windowW }));
    return;
  }
  const r = computePath(data.samples, { mode, trackId: clip.crop.trackId, smoothness: clip.crop.smoothness ?? 0.5, windowW });
  useVision.getState().setResult(clipId, r);
  update((p) => patchClip(p, clipId, (c) => ({ crop: { ...c.crop, path: r.keys } })), { silent: true });
  if (!r.tracks.length && mode !== "smart") toast("В этом фрагменте не найдено лиц — кадр по центру важного объекта.", "info");
}

// ---------------------------------------------------------------- subtitles

export function makeSubtitles(clip: Clip, style?: SubtitleStyle, presetId = "podcast"): ClipSubtitles | null {
  const t = useTranscripts.getState().byMedia[clip.mediaId];
  if (!t) return null;
  const words = autoKeywords(clipWords(t.words, clip.segments));
  return { enabled: true, presetId, style: style ?? { ...(PRESETS.find((p) => p.id === presetId)?.style ?? defaultStyle()) }, words, edited: false };
}

/** Clip boundaries changed → refresh words from the transcript (unless edited by hand). */
export function syncSubtitleWords(clip: Clip): Clip["subtitles"] {
  if (!clip.subtitles || clip.subtitles.edited) return clip.subtitles;
  const t = useTranscripts.getState().byMedia[clip.mediaId];
  if (!t) return clip.subtitles;
  return { ...clip.subtitles, words: autoKeywords(clipWords(t.words, clip.segments)) };
}

export async function loadStyleLibrary(): Promise<{ id: string; name: string; style: SubtitleStyle }[]> {
  return ((await api.libraryGet("subtitle-styles").catch(() => null)) as any[]) ?? [];
}

export async function saveStyleToLibrary(name: string, style: SubtitleStyle) {
  const list = await loadStyleLibrary();
  list.push({ id: uid(), name, style });
  await api.librarySet("subtitle-styles", list);
  return list;
}

// ---------------------------------------------------------------- overlays

export function newOverlay(kind: Overlay["kind"], patch: Partial<Overlay> = {}): Overlay {
  const base: Overlay = {
    id: uid(),
    kind,
    name: kind === "image" ? "Изображение" : kind === "cta" ? "Кнопка" : "Текст",
    x: 0.5,
    y: kind === "cta" ? 0.86 : kind === "text" ? 0.12 : 0.1,
    width: kind === "image" ? 0.3 : 0.6,
    opacity: 1,
    start: 0,
    end: null,
    fadeIn: 0.3,
    fadeOut: 0.3,
    animation: "fade",
    text: kind === "cta" ? "Подписывайся!" : kind === "text" ? "Текст" : undefined,
    font: "montserrat-extrabold",
    fontSize: kind === "cta" ? 56 : 64,
    color: "#FFFFFF",
    bg: kind === "cta",
    bgColor: "#FF5A4E",
    bgOpacity: 1,
  };
  return { ...base, ...patch };
}

export function patchOverlay(p: Project, clipId: string, id: string, patch: Partial<Overlay>, coalesce?: boolean): Project {
  void coalesce;
  return patchClip(p, clipId, (c) => ({ overlays: (c.overlays ?? []).map((o) => (o.id === id ? { ...o, ...patch } : o)) }));
}

/** Pending AI placement requests: job id → overlay id. */
export const overlayJobs: Record<string, { clipId: string; overlayId: string }> = {};

export async function aiPlaceOverlay(clip: Clip, o: Overlay, command: string) {
  const p = useProject.getState().project!;
  try {
    const id = await api.jobOverlayAi({ projectId: p.id, clipId: clip.id, command, kind: o.kind === "image" ? "image" : o.kind === "cta" ? "call-to-action button" : "text label", clipDuration: segmentsDuration(clip.segments), ai: aiConfig() });
    overlayJobs[id] = { clipId: clip.id, overlayId: o.id };
  } catch (e) {
    toast(errorText(e), "error");
  }
}

export function onOverlayAiDone(jobId: string, result: any) {
  const req = overlayJobs[jobId];
  if (!req) return;
  delete overlayJobs[jobId];
  const patch: Partial<Overlay> = {
    x: result.x, y: result.y, width: result.width, start: result.start ?? 0, end: result.end ?? null,
    opacity: result.opacity ?? 1, animation: result.animation ?? "fade",
  };
  if (result.text) patch.text = result.text;
  useProject.getState().update((p) => patchOverlay(p, req.clipId, req.overlayId, patch));
  toast("AI разместил элемент — проверьте в превью", "success");
}

// Branding templates (shared between projects, images copied to the Library).
export interface BrandTemplate {
  id: string;
  name: string;
  overlays: Overlay[];
}

export async function loadTemplates(): Promise<BrandTemplate[]> {
  return ((await api.libraryGet("branding-templates").catch(() => null)) as BrandTemplate[]) ?? [];
}

export async function saveTemplate(name: string, overlays: Overlay[]) {
  const stored = await Promise.all(overlays.map(async (o) => (o.src ? { ...o, src: await api.libraryStoreImage(o.src) } : o)));
  const list = await loadTemplates();
  list.push({ id: uid(), name, overlays: stored });
  await api.librarySet("branding-templates", list);
  return list;
}

export function applyTemplate(clipIds: string[], t: BrandTemplate) {
  useProject.getState().update((p) => ({
    ...p,
    clips: p.clips.map((c) => (clipIds.includes(c.id) ? { ...c, overlays: [...(c.overlays ?? []), ...t.overlays.map((o) => ({ ...o, id: uid() }))] } : c)),
  }));
}

// ---------------------------------------------------------------- export spec

export function buildExportSpec(p: Project, c: Clip): ExportSpec {
  const m = mediaById(p, c.mediaId)!;
  const s = p.exportSettings;
  const dur = segmentsDuration(c.segments);
  const subs = c.subtitles?.enabled ? c.subtitles : null;
  const overlays = c.overlays ?? [];
  const textOverlays = overlays.filter((o) => o.kind !== "image");
  const hasAss = !!(subs && subs.words.length) || textOverlays.some((o) => o.text?.trim());
  return {
    sourcePath: m.path,
    sourceWidth: m.info.width,
    sourceHeight: m.info.height,
    hasAudio: m.info.hasAudio,
    segments: c.segments,
    crop: { ...c.crop, path: TRACKING_MODES.includes(c.crop.mode) && c.crop.mode !== "split" ? c.crop.path ?? [] : undefined },
    ass: hasAss ? buildAss(subs?.words ?? null, subs?.style ?? null, textOverlays, dur) : null,
    overlays: overlays
      .filter((o) => o.kind === "image" && o.src)
      .map((o) => ({ path: o.src!, x: o.x, y: o.y, width: o.width, opacity: o.opacity, start: o.start, end: o.end ?? dur, fadeIn: o.fadeIn, fadeOut: o.fadeOut, animation: o.animation })),
    output: { width: s.width, height: s.height, fps: s.fps, codec: s.codec, videoBitrateKbps: s.videoBitrateKbps, audioBitrateKbps: s.audioBitrateKbps },
  };
}
