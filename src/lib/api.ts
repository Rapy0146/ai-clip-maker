// Thin typed wrappers around the Rust commands (src-tauri/src/commands.rs).
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AppInfo, JobInfo, MediaInfo, ModelStatus, ProjectSummary, Segment, CropSettings, Transcript, YtInfo } from "./types";

export interface AiConfig {
  provider: "local" | "openai";
  llmModel: string;
  baseUrl?: string;
  cloudModel?: string;
}

export interface ExportSpec {
  sourcePath: string;
  sourceWidth: number;
  sourceHeight: number;
  hasAudio: boolean;
  segments: Segment[];
  crop: CropSettings;
  ass?: string | null;
  overlays?: { path: string; x: number; y: number; width: number; opacity: number; start: number; end: number; fadeIn: number; fadeOut: number; animation: string }[];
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
  openPrivacySettings: () => invoke<void>("open_privacy_settings"),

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

  modelsStatus: () => invoke<ModelStatus[]>("models_status"),
  jobModelDownload: (id: string) => invoke<string>("job_model_download", { id }),
  modelDelete: (id: string) => invoke<void>("model_delete", { id }),

  jobTranscribe: (a: { projectId: string; mediaId: string; title: string; sourcePath: string; duration: number; language: string; modelId: string }) =>
    invoke<string>("job_transcribe", a),
  transcriptLoad: (projectId: string, mediaId: string) => invoke<Transcript | null>("transcript_load", { projectId, mediaId }),
  transcriptSave: (projectId: string, transcript: Transcript) => invoke<void>("transcript_save", { projectId, transcript }),
  jobHighlights: (a: { projectId: string; mediaId: string; title: string; options: { minDuration: number; maxDuration: number; count: number; language: string }; ai: AiConfig }) =>
    invoke<string>("job_highlights", a),
  jobSearchMoment: (a: { projectId: string; mediaId: string; query: string; duration: number; defaultRange: [number, number]; ai: AiConfig }) =>
    invoke<string>("job_search_moment", a),
  jobClipTexts: (a: { projectId: string; clipId: string; title: string; text: string; language: string; ai: AiConfig }) => invoke<string>("job_clip_texts", a),
  llmUnload: () => invoke<void>("llm_unload"),
  secretSet: (key: string) => invoke<void>("secret_set", { key }),
  secretExists: () => invoke<boolean>("secret_exists"),
  secretDelete: () => invoke<void>("secret_delete"),
  aiTest: (ai: AiConfig) => invoke<string>("ai_test", { ai }),
  saveTextFile: (path: string, content: string) => invoke<void>("save_text_file", { path, content }),

  jobVision: (a: { projectId: string; clipId: string; title: string; videoPath: string; segments: Segment[]; fps: number }) => invoke<string>("job_vision", a),
  visionLoad: (projectId: string, clipId: string) => invoke<any | null>("vision_load", { projectId, clipId }),
  brandingImport: (projectId: string, path: string) => invoke<{ path: string; w: number; h: number; name: string }>("branding_import", { projectId, path }),
  libraryGet: <T = any>(key: string) => invoke<T | null>("library_get", { key }),
  librarySet: (key: string, value: unknown) => invoke<void>("library_set", { key, value }),
  libraryStoreImage: (path: string) => invoke<string>("library_store_image", { path }),
  jobOverlayAi: (a: { projectId: string; clipId: string; command: string; kind: string; clipDuration: number; ai: AiConfig }) => invoke<string>("job_overlay_ai", a),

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

const FDA = "NEED_FULL_DISK_ACCESS: ";

export function errorText(e: unknown): string {
  const t = typeof e === "string" ? e : e instanceof Error ? e.message : JSON.stringify(e);
  return t.replace(FDA, "");
}

/** The error means macOS must grant Full Disk Access (Safari login). */
export const needsFullDiskAccess = (e: unknown) => (typeof e === "string" ? e : String((e as any)?.message ?? e)).includes(FDA);
