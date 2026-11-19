// Thin typed wrappers around the Rust commands (src-tauri/src/commands.rs).
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AppInfo, JobInfo, MediaInfo, ProjectSummary, Segment, CropSettings, YtInfo } from "./types";

export interface ExportSpec {
  sourcePath: string;
  sourceWidth: number;
  sourceHeight: number;
  hasAudio: boolean;
  segments: Segment[];
  crop: CropSettings;
  output: {
    width: number;
    height: number;
    fps: number;
    codec: string;
    videoBitrateKbps: number;
    audioBitrateKbps: number;
  };
}

export const api = {
  appInfo: () => invoke<AppInfo>("app_info"),
  settingsLoad: () => invoke<Record<string, unknown>>("settings_load"),
  settingsSave: (data: unknown) => invoke<void>("settings_save", { data }),

  projectList: () => invoke<ProjectSummary[]>("project_list"),
  projectLoad: (id: string) => invoke<{ data: any; recovered: boolean }>("project_load", { id }),
  projectSave: (id: string, data: unknown) => invoke<void>("project_save", { id, data }),
  projectClose: (id: string) => invoke<void>("project_close", { id }),
  projectTrash: (id: string) => invoke<void>("project_trash", { id }),
  cacheSize: (projectId: string | null) => invoke<number>("cache_size", { projectId }),
  cacheClear: (projectId: string | null) => invoke<void>("cache_clear", { projectId }),

  mediaProbe: (path: string) => invoke<MediaInfo>("media_probe", { path }),
  mediaThumbnail: (projectId: string, mediaId: string, path: string, at: number) =>
    invoke<string>("media_thumbnail", { projectId, mediaId, path, at }),
  pathExists: (path: string) => invoke<boolean>("path_exists", { path }),
  jobProxy: (projectId: string, mediaId: string, title: string, info: MediaInfo, maxHeight: number) =>
    invoke<string>("job_proxy", { projectId, mediaId, title, info, maxHeight }),

  ytInfo: (url: string, cookiesBrowser: string | null) => invoke<YtInfo>("yt_info", { url, cookiesBrowser }),
  jobYtDownload: (projectId: string, url: string, height: number, title: string, cookiesBrowser: string | null) =>
    invoke<string>("job_yt_download", { projectId, url, height, title, cookiesBrowser }),

  jobExport: (args: { projectId: string; clipId: string; title: string; outputDir: string; fileStem: string; spec: ExportSpec }) =>
    invoke<string>("job_export", args),

  jobsList: () => invoke<JobInfo[]>("jobs_list"),
  jobPause: (id: string) => invoke<void>("job_pause", { id }),
  jobResume: (id: string) => invoke<void>("job_resume", { id }),
  jobCancel: (id: string) => invoke<void>("job_cancel", { id }),
  jobsClearFinished: () => invoke<void>("jobs_clear_finished"),

  onJobUpdate: (cb: (job: JobInfo) => void): Promise<UnlistenFn> => listen<JobInfo>("job-update", (e) => cb(e.payload)),
};

/** URL the WebView can load a local file from (video, image). */
export function fileUrl(path: string | null | undefined): string | undefined {
  return path ? convertFileSrc(path) : undefined;
}

export function errorText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return JSON.stringify(e);
}
