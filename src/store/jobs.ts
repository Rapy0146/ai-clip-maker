// Mirror of the Rust job queue + reactions to finished jobs (apply results
// to the project: downloaded file → import, proxy ready → attach, export → record).
import { create } from "zustand";
import { api, errorText } from "../lib/api";
import type { JobInfo } from "../lib/types";
import { useProject, patchMedia, patchClip } from "./project";
import { toast } from "./ui";
import { importFiles } from "../lib/importer";
import { onAiJobDone, useModels } from "../lib/ai";
import { onVisionDone, onOverlayAiDone } from "../lib/clipfx";

interface JobsState {
  jobs: Record<string, JobInfo>;
  init: () => Promise<void>;
  upsert: (j: JobInfo) => void;
}

let initialized = false;

export const useJobs = create<JobsState>((set, get) => ({
  jobs: {},
  async init() {
    if (initialized) return;
    initialized = true;
    await api.onJobUpdate((j) => get().upsert(j));
    const list = await api.jobsList();
    set({ jobs: Object.fromEntries(list.map((j) => [j.id, j])) });
  },
  upsert(j) {
    const prev = get().jobs[j.id];
    set({ jobs: { ...get().jobs, [j.id]: j } });
    if (prev?.status !== j.status) onStatusChange(j);
  },
}));

function onStatusChange(j: JobInfo) {
  const { project, update } = useProject.getState();
  const sameProject = project && j.projectId === project.id;

  if (j.kind === "model" && (j.status === "failed" || j.status === "canceled")) void useModels.getState().refresh();
  if (j.status === "failed") {
    toast(`${j.title}: ${errorText(j.error ?? "ошибка")}`, "error");
    return;
  }
  if (j.status !== "done") return;

  if (j.kind === "proxy" && sameProject && j.refId) {
    update((p) => patchMedia(p, j.refId!, { proxyPath: j.result.proxyPath }), { silent: true });
  } else if (j.kind === "download" && sameProject) {
    importFiles([j.result.path], { kind: "youtube", url: j.result.url }).catch((e) =>
      toast(`Не удалось импортировать загруженное видео: ${errorText(e)}`, "error"),
    );
  } else if (["transcribe", "highlights", "search", "texts"].includes(j.kind)) {
    void onAiJobDone(j.kind, j.projectId, j.refId, j.result);
  } else if (j.kind === "vision") {
    void onVisionDone(j.projectId, j.refId);
  } else if (j.kind === "overlay") {
    onOverlayAiDone(j.id, j.result);
  } else if (j.kind === "model") {
    void useModels.getState().refresh();
  } else if (j.kind === "export") {
    if (sameProject && j.refId) {
      update((p) => patchClip(p, j.refId!, { lastExport: { path: j.result.path, at: Date.now() } }), { silent: true });
    }
  }
}

export const activeJobs = (jobs: Record<string, JobInfo>) =>
  Object.values(jobs).filter((j) => j.status === "queued" || j.status === "running" || j.status === "paused");

/** Latest job for something (clip id, media id, url). */
export const jobFor = (jobs: Record<string, JobInfo>, refId: string, kind?: string) =>
  Object.values(jobs)
    .filter((j) => j.refId === refId && (!kind || j.kind === kind))
    .sort((a, b) => b.createdAt - a.createdAt)[0];
