// Adding media to the open project: probe → thumbnail → proxy (if needed).
import { api, errorText } from "./api";
import { useProject, uid, patchMedia } from "../store/project";
import { useUi, toast } from "../store/ui";
import { PROXY_HEIGHT } from "./presets";
import type { MediaItem } from "./types";

export const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "mkv", "webm", "avi", "mts", "m2ts", "ts", "flv", "wmv", "mpg", "mpeg", "3gp"];

export function isVideoPath(p: string) {
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXTENSIONS.includes(ext);
}

export async function importFiles(paths: string[], origin: { kind: "file" | "youtube"; url?: string } = { kind: "file" }) {
  const state = useProject.getState();
  const project = state.project;
  if (!project) throw new Error("Сначала откройте или создайте проект");

  let added = 0;
  for (const path of paths) {
    if (project.media.some((m) => m.path === path) || useProject.getState().project?.media.some((m) => m.path === path)) {
      toast(`Уже в проекте: ${path.split("/").pop()}`, "info");
      continue;
    }
    try {
      const info = await api.mediaProbe(path);
      const id = uid();
      let thumbnail: string | undefined;
      try {
        thumbnail = await api.mediaThumbnail(project.id, id, path, Math.min(info.duration * 0.1, 30));
      } catch {
        /* thumbnail is optional */
      }
      const item: MediaItem = {
        id,
        kind: origin.kind,
        title: cleanTitle(info.fileName, origin.kind),
        path,
        url: origin.url,
        info,
        thumbnail,
        addedAt: Date.now(),
      };
      useProject.getState().update((p) => ({ ...p, media: [...p.media, item], activeMediaId: p.activeMediaId ?? id }));
      added++;
      if (info.needsProxy) startProxy(item);
    } catch (e) {
      toast(`${path.split("/").pop()}: ${errorText(e)}`, "error");
    }
  }
  if (added) toast(added === 1 ? "Видео добавлено" : `Добавлено видео: ${added}`, "success");
}

/** "My video [dQw4w9WgXcQ].mp4" → "My video" for downloaded files. */
export function cleanTitle(fileName: string, kind: "file" | "youtube") {
  const base = fileName.replace(/\.[^.]+$/, "");
  return kind === "youtube" ? base.replace(/\s*\[[^\]]+\]$/, "") || base : base;
}

export function startProxy(item: MediaItem) {
  const project = useProject.getState().project;
  if (!project) return;
  const mode = useUi.getState().settings.performanceMode;
  api.jobProxy(project.id, item.id, item.title, item.info, PROXY_HEIGHT[mode]).catch((e) => toast(errorText(e), "error"));
}

/**
 * After opening a project: re-create missing thumbnails/proxies (e.g. after
 * the cache was cleared) and flag originals that were moved or deleted.
 */
export async function ensureMediaReady() {
  const project = useProject.getState().project;
  if (!project) return;
  for (const m of project.media) {
    const exists = await api.pathExists(m.path);
    if (!exists) continue;
    if (m.thumbnail && !(await api.pathExists(m.thumbnail))) {
      try {
        const t = await api.mediaThumbnail(project.id, m.id, m.path, Math.min(m.info.duration * 0.1, 30));
        useProject.getState().update((p) => patchMedia(p, m.id, { thumbnail: t }), { silent: true });
      } catch {
        /* ignore */
      }
    }
    if (m.info.needsProxy && (!m.proxyPath || !(await api.pathExists(m.proxyPath)))) {
      useProject.getState().update((p) => patchMedia(p, m.id, { proxyPath: undefined }), { silent: true });
      startProxy(m);
    }
  }
}

/** The file the in-app player should load. */
export function playablePath(m: MediaItem): string | null {
  if (!m.info.needsProxy) return m.path;
  return m.proxyPath ?? null;
}
