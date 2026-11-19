// AI features on the UI side: model choice, starting jobs, transcript tools.
import { create } from "zustand";
import { api, errorText, type AiConfig } from "./api";
import { useProject, patchMedia } from "../store/project";
import { useUi, toast } from "../store/ui";
import type { Clip, Highlight, MediaItem, ModelStatus, Project, Transcript, Word } from "./types";

// ---------------------------------------------------------------- models

export const useModels = create<{ list: ModelStatus[] | null; refresh: () => Promise<void> }>((set) => ({
  list: null,
  async refresh() {
    try {
      set({ list: await api.modelsStatus() });
    } catch (e) {
      toast(errorText(e), "error");
    }
  },
}));

const installed = (id: string) => !!useModels.getState().list?.find((m) => m.id === id && m.installed);

/** Speech model: explicit setting, else by performance mode, else whatever is installed. */
export function whisperModelId(): string {
  const s = useUi.getState().settings;
  if (s.whisperModel && installed(s.whisperModel)) return s.whisperModel;
  const pref = s.performanceMode === "fast" ? ["whisper-small", "whisper-turbo"] : ["whisper-turbo", "whisper-small"];
  return pref.find(installed) ?? pref[0];
}

export function llmModelId(): string {
  const s = useUi.getState().settings;
  if (s.llmModel && installed(s.llmModel)) return s.llmModel;
  const pref = s.performanceMode === "fast" ? ["llm-qwen35-2b", "llm-qwen35-4b"] : ["llm-qwen35-4b", "llm-qwen35-2b"];
  return pref.find(installed) ?? pref[0];
}

export const aiConfig = (): AiConfig => {
  const s = useUi.getState().settings;
  return s.aiProvider === "openai"
    ? { provider: "openai", llmModel: llmModelId(), baseUrl: s.cloudBaseUrl, cloudModel: s.cloudModel }
    : { provider: "local", llmModel: llmModelId() };
};

export function missingModels(kind: "whisper" | "llm"): ModelStatus | null {
  // With a cloud provider the local language model isn't needed.
  if (kind === "llm" && useUi.getState().settings.aiProvider === "openai") return null;
  const id = kind === "whisper" ? whisperModelId() : llmModelId();
  const m = useModels.getState().list?.find((x) => x.id === id);
  return m && !m.installed ? m : null;
}

// ---------------------------------------------------------------- transcripts

export const useTranscripts = create<{
  byMedia: Record<string, Transcript | null | undefined>;
  load: (projectId: string, mediaId: string, force?: boolean) => Promise<Transcript | null>;
  set: (t: Transcript) => void;
  reset: () => void;
}>((set, get) => ({
  byMedia: {},
  async load(projectId, mediaId, force = false) {
    if (!force && get().byMedia[mediaId] !== undefined) return get().byMedia[mediaId] ?? null;
    const t = await api.transcriptLoad(projectId, mediaId).catch(() => null);
    set({ byMedia: { ...get().byMedia, [mediaId]: t } });
    return t;
  },
  set: (t) => set({ byMedia: { ...get().byMedia, [t.mediaId]: t } }),
  reset: () => set({ byMedia: {} }),
}));

/** Media waiting for highlights once its transcription finishes. */
const pendingHighlights = new Set<string>();

export function startTranscribe(m: MediaItem, language: string, thenHighlights = false) {
  const p = useProject.getState().project!;
  if (missingModels("whisper")) {
    toast("Сначала загрузите модель распознавания речи (Настройки → AI-модели)", "error");
    return;
  }
  if (thenHighlights) pendingHighlights.add(m.id);
  api
    .jobTranscribe({ projectId: p.id, mediaId: m.id, title: m.title, sourcePath: m.path, duration: m.info.duration, language, modelId: whisperModelId() })
    .catch((e) => {
      pendingHighlights.delete(m.id);
      toast(errorText(e), "error");
    });
}

export function startHighlights(m: MediaItem) {
  const p = useProject.getState().project!;
  const t = useTranscripts.getState().byMedia[m.id];
  const prefs = p.highlightPrefs;
  if (missingModels("llm")) {
    toast("Сначала загрузите AI-модель (Настройки → AI-модели)", "error");
    return;
  }
  if (!t) {
    startTranscribe(m, prefs.language, true);
    return;
  }
  api
    .jobHighlights({
      projectId: p.id,
      mediaId: m.id,
      title: m.title,
      options: { minDuration: prefs.minDuration, maxDuration: prefs.maxDuration, count: prefs.count, language: prefs.language === "auto" ? "" : prefs.language },
      ai: aiConfig(),
    })
    .catch((e) => toast(errorText(e), "error"));
}

export function startSearch(m: MediaItem, query: string) {
  const p = useProject.getState().project!;
  if (missingModels("llm")) {
    toast("Сначала загрузите AI-модель (Настройки → AI-модели)", "error");
    return;
  }
  const { minDuration, maxDuration } = p.highlightPrefs;
  api
    .jobSearchMoment({ projectId: p.id, mediaId: m.id, query, duration: m.info.duration, defaultRange: [minDuration, maxDuration], ai: aiConfig() })
    .catch((e) => toast(errorText(e), "error"));
}

export function startClipTexts(c: Clip) {
  const p = useProject.getState().project!;
  const t = useTranscripts.getState().byMedia[c.mediaId];
  if (!t) {
    toast("Сначала распознайте речь в этом видео (раздел «AI-анализ»)", "info");
    return;
  }
  const text = clipText(t.words, c);
  api
    .jobClipTexts({ projectId: p.id, clipId: c.id, title: c.title, text, language: t.language, ai: aiConfig() })
    .catch((e) => toast(errorText(e), "error"));
}

/** Called by the job store when an AI job finishes. */
export async function onAiJobDone(kind: string, projectId: string | null, refId: string | null, result: any) {
  const { project, update } = useProject.getState();
  if (!project || project.id !== projectId || !refId) return;
  if (kind === "transcribe") {
    await useTranscripts.getState().load(project.id, refId, true);
    toast(`Речь распознана: ${result.words} слов`, "success");
    if (pendingHighlights.delete(refId)) {
      const m = project.media.find((x) => x.id === refId);
      if (m) startHighlights(m);
    }
  } else if (kind === "highlights") {
    const hs: Highlight[] = (result.highlights as Highlight[]).map((h) => ({ ...h, aiStart: h.start, aiEnd: h.end, selected: true }));
    update((p) => {
      const prev = p.analysis[refId]?.highlights ?? [];
      return {
        ...p,
        analysis: { ...p.analysis, [refId]: { highlights: [...hs, ...prev.filter((h) => h.category === "search")], createdAt: Date.now(), options: result.options } },
      };
    });
    toast(hs.length ? `Найдено хайлайтов: ${hs.length}` : "AI не нашёл подходящих моментов", hs.length ? "success" : "info");
  } else if (kind === "search") {
    const hs: Highlight[] = (result.highlights as Highlight[]).map((h) => ({ ...h, aiStart: h.start, aiEnd: h.end, selected: true, query: result.query }));
    if (!hs.length) {
      toast("По этому запросу ничего не найдено. Попробуйте описать иначе.", "info");
      return;
    }
    update((p) => {
      const cur = p.analysis[refId] ?? { highlights: [], createdAt: Date.now() };
      return { ...p, analysis: { ...p.analysis, [refId]: { ...cur, highlights: [...hs, ...cur.highlights] } } };
    });
    toast(`AI-поиск: найдено вариантов — ${hs.length}`, "success");
  } else if (kind === "texts") {
    update((p) => ({ ...p, clips: p.clips.map((c) => (c.id === refId ? { ...c, texts: result } : c)) }));
  }
}

// ---------------------------------------------------------------- text utils

export function clipText(words: Word[], c: Pick<Clip, "segments">): string {
  return c.segments
    .map((s) => words.filter((w) => w.s >= s.start - 0.05 && w.e <= s.end + 0.05).map((w) => w.t).join(" "))
    .join(" … ");
}

const ENDS = /[.!?…]["»”)]*$/;

export interface Sentence {
  s: number;
  e: number;
  w0: number;
  w1: number;
}

/** Mirrors `sentences` in src-tauri/src/ai.rs. */
export function sentences(words: Word[]): Sentence[] {
  const out: Sentence[] = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    const last = i + 1 === words.length;
    const gap = last ? 0 : words[i + 1].s - words[i].e;
    if (last || ENDS.test(words[i].t) || gap > 1.2 || words[i].e - words[start].s > 30) {
      out.push({ s: words[start].s, e: words[i].e, w0: start, w1: i + 1 });
      start = i + 1;
    }
  }
  return out;
}

/** Nearest sentence start/end to t (for snapping edited boundaries). */
export function snapToSentence(words: Word[], t: number, edge: "start" | "end"): number {
  const ss = sentences(words);
  if (!ss.length) return t;
  const pts = ss.map((s) => (edge === "start" ? s.s : s.e));
  return pts.reduce((best, x) => (Math.abs(x - t) < Math.abs(best - t) ? x : best), pts[0]);
}

const pad = (n: number, l = 2) => String(n).padStart(l, "0");
function ts(sec: number, sep: "," | ".") {
  const ms = Math.round(sec * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`;
}

/** Group words into subtitle cues: ≤ 42 chars/line, ≤ 2 lines, ≤ 6 s, break at sentence ends. */
export function cues(words: Word[], maxChars = 42, maxLines = 2, maxDur = 6) {
  const out: { s: number; e: number; text: string }[] = [];
  let cur: Word[] = [];
  const flush = () => {
    if (!cur.length) return;
    const lines: string[] = [""];
    for (const w of cur) {
      const l = lines[lines.length - 1];
      if (l && (l + " " + w.t).length > maxChars) lines.push(w.t);
      else lines[lines.length - 1] = l ? `${l} ${w.t}` : w.t;
    }
    out.push({ s: cur[0].s, e: cur[cur.length - 1].e, text: lines.join("\n") });
    cur = [];
  };
  for (const w of words) {
    const text = [...cur, w].map((x) => x.t).join(" ");
    if (cur.length && (text.length > maxChars * maxLines || w.e - cur[0].s > maxDur || w.s - cur[cur.length - 1].e > 1.0)) flush();
    cur.push(w);
    if (ENDS.test(w.t) && cur.map((x) => x.t).join(" ").length > maxChars * 0.6) flush();
  }
  flush();
  // Avoid overlaps / zero-length cues.
  for (let i = 0; i < out.length; i++) {
    if (out[i].e <= out[i].s) out[i].e = out[i].s + 0.3;
    if (i + 1 < out.length && out[i].e > out[i + 1].s) out[i].e = out[i + 1].s;
  }
  return out;
}

export const toSrt = (words: Word[]) => cues(words).map((c, i) => `${i + 1}\n${ts(c.s, ",")} --> ${ts(c.e, ",")}\n${c.text}\n`).join("\n");

export const toVtt = (words: Word[]) => "WEBVTT\n\n" + cues(words).map((c) => `${ts(c.s, ".")} --> ${ts(c.e, ".")}\n${c.text}\n`).join("\n");

/** Plain text in paragraphs (new paragraph after pauses > 2 s), with timestamps. */
export function toTxt(words: Word[], withTimes = true): string {
  const paras: { s: number; text: string[] }[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!paras.length || words[i].s - words[i - 1].e > 2) paras.push({ s: words[i].s, text: [] });
    paras[paras.length - 1].text.push(words[i].t);
  }
  return paras.map((p) => (withTimes ? `[${ts(p.s, ".").slice(0, 8)}] ` : "") + p.text.join(" ")).join("\n\n") + "\n";
}

export const LANGUAGES: { value: string; label: string }[] = [
  { value: "auto", label: "Определить автоматически" },
  { value: "ru", label: "Русский" },
  { value: "en", label: "English" },
  { value: "uk", label: "Українська" },
  { value: "de", label: "Deutsch" },
  { value: "es", label: "Español" },
  { value: "fr", label: "Français" },
  { value: "it", label: "Italiano" },
  { value: "pt", label: "Português" },
  { value: "tr", label: "Türkçe" },
  { value: "kk", label: "Қазақша" },
];

export const CATEGORY_LABEL: Record<string, string> = {
  funny: "Юмор",
  story: "История",
  insight: "Мысль",
  conflict: "Спор",
  emotion: "Эмоции",
  advice: "Совет",
  twist: "Поворот",
  quote: "Цитата",
  search: "Поиск",
};

export const DURATION_PRESETS = [
  { id: "15-30", label: "15–30 с", min: 15, max: 30 },
  { id: "30-60", label: "30–60 с", min: 30, max: 60 },
  { id: "60-90", label: "60–90 с", min: 60, max: 90 },
  { id: "90-180", label: "90–180 с", min: 90, max: 180 },
  { id: "custom", label: "Своя", min: 0, max: 0 },
];

export function mediaTranscribed(p: Project, mediaId: string) {
  return useTranscripts.getState().byMedia[mediaId] != null || !!p.analysis[mediaId];
}

export { patchMedia };
