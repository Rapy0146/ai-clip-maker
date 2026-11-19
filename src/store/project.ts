// The open project, with undo/redo history and automatic saving.
import { create } from "zustand";
import { api, errorText } from "../lib/api";
import { defaultCrop } from "../lib/crop";
import { defaultExportSettings } from "../lib/presets";
import { PROJECT_VERSION, type Clip, type MediaItem, type Project, type Segment } from "../lib/types";
import { toast } from "./ui";

const HISTORY_LIMIT = 100;
const SAVE_DELAY_MS = 400;
const COALESCE_MS = 700;

export const uid = () => crypto.randomUUID();

export function newProject(name: string): Project {
  const now = Date.now();
  return {
    version: PROJECT_VERSION,
    id: uid(),
    name: name.trim() || "Новый проект",
    createdAt: now,
    updatedAt: now,
    media: [],
    activeMediaId: null,
    clips: [],
    activeClipId: null,
    exportSettings: defaultExportSettings(),
    analysis: {},
    highlightPrefs: defaultHighlightPrefs(),
  };
}

export const defaultHighlightPrefs = () => ({ minDuration: 30, maxDuration: 60, count: 10, preset: "30-60", language: "auto" });

/** Fill in fields added in later versions so old projects keep opening. */
export function migrate(data: any): Project {
  const p = { ...newProject(data?.name ?? "Проект"), ...data } as Project;
  p.exportSettings = { ...defaultExportSettings(), ...(data?.exportSettings ?? {}) };
  p.clips = (p.clips ?? []).map((c: any) => ({ ...c, crop: { ...defaultCrop(), ...(c.crop ?? {}) } }));
  p.analysis = data?.analysis ?? {};
  p.highlightPrefs = { ...defaultHighlightPrefs(), ...(data?.highlightPrefs ?? {}) };
  p.version = PROJECT_VERSION;
  return p;
}

interface UpdateOpts {
  /** Don't record an undo step (e.g. job results, selection). */
  silent?: boolean;
  /** Merge consecutive edits with the same key into one undo step (sliders). */
  coalesce?: string;
}

interface ProjectState {
  project: Project | null;
  past: Project[];
  future: Project[];
  saving: boolean;
  lastSavedAt: number | null;
  lastCoalesce: { key: string; at: number } | null;

  open: (id: string) => Promise<boolean>;
  create: (name: string) => Promise<void>;
  close: () => Promise<void>;
  update: (fn: (p: Project) => Project, opts?: UpdateOpts) => void;
  undo: () => void;
  redo: () => void;
  flush: () => Promise<void>;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export const useProject = create<ProjectState>((set, get) => {
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void get().flush(), SAVE_DELAY_MS);
  };

  return {
    project: null,
    past: [],
    future: [],
    saving: false,
    lastSavedAt: null,
    lastCoalesce: null,

    async open(id) {
      try {
        await get().close();
        const { data, recovered } = await api.projectLoad(id);
        const project = migrate(data);
        set({ project, past: [], future: [], lastSavedAt: Date.now(), lastCoalesce: null });
        if (recovered) toast("Проект восстановлен после неожиданного закрытия. Все сохранённые изменения на месте.", "info");
        return true;
      } catch (e) {
        toast(`Не удалось открыть проект: ${errorText(e)}`, "error");
        return false;
      }
    },

    async create(name) {
      await get().close();
      const project = newProject(name);
      await api.projectSave(project.id, project);
      await api.projectLoad(project.id); // takes the open-lock
      set({ project, past: [], future: [], lastSavedAt: Date.now(), lastCoalesce: null });
    },

    async close() {
      const p = get().project;
      if (!p) return;
      await get().flush();
      await api.projectClose(p.id).catch(() => {});
      set({ project: null, past: [], future: [] });
    },

    update(fn, opts = {}) {
      const { project, past, lastCoalesce } = get();
      if (!project) return;
      const next = { ...fn(project), updatedAt: Date.now() };
      if (opts.silent) {
        set({ project: next });
      } else {
        const now = Date.now();
        const merge = opts.coalesce && lastCoalesce?.key === opts.coalesce && now - lastCoalesce.at < COALESCE_MS;
        set({
          project: next,
          past: merge ? past : [...past, project].slice(-HISTORY_LIMIT),
          future: [],
          lastCoalesce: opts.coalesce ? { key: opts.coalesce, at: now } : null,
        });
      }
      scheduleSave();
    },

    undo() {
      const { project, past, future } = get();
      if (!project || past.length === 0) return;
      const prev = past[past.length - 1];
      set({ project: { ...prev, updatedAt: Date.now() }, past: past.slice(0, -1), future: [project, ...future], lastCoalesce: null });
      scheduleSave();
    },

    redo() {
      const { project, past, future } = get();
      if (!project || future.length === 0) return;
      const [next, ...rest] = future;
      set({ project: { ...next, updatedAt: Date.now() }, past: [...past, project], future: rest, lastCoalesce: null });
      scheduleSave();
    },

    async flush() {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      const p = get().project;
      if (!p) return;
      set({ saving: true });
      try {
        await api.projectSave(p.id, p);
        set({ lastSavedAt: Date.now() });
      } catch (e) {
        toast(`Не удалось сохранить проект: ${errorText(e)}`, "error");
      } finally {
        set({ saving: false });
      }
    },
  };
});

// ---------- Pure helpers for common edits ----------

export const activeMedia = (p: Project | null): MediaItem | undefined =>
  p ? p.media.find((m) => m.id === p.activeMediaId) ?? p.media[0] : undefined;

export const mediaById = (p: Project, id: string) => p.media.find((m) => m.id === id);

export function makeClip(mediaId: string, segments: Segment[], title: string, source: Clip["source"]): Clip {
  const segs = segments.map((s) => ({ start: round3(s.start), end: round3(s.end) }));
  return {
    id: uid(),
    mediaId,
    title,
    segments: segs,
    originalSegments: segs.map((s) => ({ ...s })),
    source,
    crop: defaultCrop(),
    selected: true,
    createdAt: Date.now(),
  };
}

export const round3 = (v: number) => Math.round(v * 1000) / 1000;

export function patchClip(p: Project, id: string, patch: Partial<Clip> | ((c: Clip) => Partial<Clip>)): Project {
  return {
    ...p,
    clips: p.clips.map((c) => (c.id === id ? { ...c, ...(typeof patch === "function" ? patch(c) : patch) } : c)),
  };
}

export function patchMedia(p: Project, id: string, patch: Partial<MediaItem>): Project {
  return { ...p, media: p.media.map((m) => (m.id === id ? { ...m, ...patch } : m)) };
}

export function nextClipTitle(p: Project): string {
  return `Клип ${p.clips.length + 1}`;
}
