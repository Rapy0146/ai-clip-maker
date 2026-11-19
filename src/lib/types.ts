// Project document schema. Saved as project.json by the Rust side.
// Bump PROJECT_VERSION and add a migration in lib/project.ts when changing it.

export const PROJECT_VERSION = 1;

export interface MediaInfo {
  path: string;
  fileName: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  size: number;
  bitrate: number;
  videoCodec: string;
  audioCodec: string | null;
  hasAudio: boolean;
  container: string;
  rotation: number;
  needsProxy: boolean;
}

export interface MediaItem {
  id: string;
  kind: "file" | "youtube";
  title: string;
  /** Original file (user's file, or the downloaded one inside the project). */
  path: string;
  url?: string;
  info: MediaInfo;
  /** H.264 copy for playback when the original can't be played in the app. */
  proxyPath?: string;
  thumbnail?: string;
  addedAt: number;
}

export interface Segment {
  start: number;
  end: number;
}

export type CropMode = "center" | "manual" | "fit_blur";

export interface CropSettings {
  mode: CropMode;
  /** Center of the crop window, 0..1 */
  x: number;
  y: number;
  zoom: number;
}

export type ClipSource = "manual" | "timings" | "ai";

export interface Clip {
  id: string;
  mediaId: string;
  title: string;
  segments: Segment[];
  /** Timings as first created — "reset" restores these. */
  originalSegments: Segment[];
  source: ClipSource;
  crop: CropSettings;
  selected: boolean;
  createdAt: number;
  lastExport?: { path: string; at: number };
  /** Set when the clip came from an AI highlight. */
  highlight?: { id: string; description: string; reason: string; score: number; category: string };
  /** AI-generated titles / description / hashtags / hooks. */
  texts?: ClipTexts;
}

export interface Word {
  t: string;
  s: number;
  e: number;
  p: number;
}

export interface Transcript {
  version: number;
  mediaId: string;
  language: string;
  model: string;
  createdAt: number;
  words: Word[];
  edited: boolean;
}

export type HighlightCategory = "funny" | "story" | "insight" | "conflict" | "emotion" | "advice" | "twist" | "quote" | "search";

export interface Highlight {
  id: string;
  start: number;
  end: number;
  title: string;
  description: string;
  reason: string;
  score: number;
  clipTitle: string;
  category: HighlightCategory;
  firstSentence: number;
  lastSentence: number;
  /** Original AI boundaries (user edits keep them for reset). */
  aiStart?: number;
  aiEnd?: number;
  selected?: boolean;
  /** Natural-language request that produced it. */
  query?: string;
}

export interface MediaAnalysis {
  highlights: Highlight[];
  createdAt: number;
  options?: { minDuration: number; maxDuration: number; count: number };
}

export interface ClipTexts {
  titles: string[];
  description: string;
  hashtags: string[];
  hooks: { type: "provocative" | "question" | "fact" | "quote"; text: string }[];
}

export interface ModelStatus {
  id: string;
  kind: "whisper" | "vad" | "llm";
  name: string;
  description: string;
  fileName: string;
  size: number;
  ramMb: number;
  license: string;
  installed: boolean;
  partial: number;
}

export type Codec = "h264" | "hevc";

export interface ExportSettings {
  presetId: string;
  width: number;
  height: number;
  fps: number;
  codec: Codec;
  videoBitrateKbps: number;
  audioBitrateKbps: number;
  /** null → default folder ~/Movies/AI Clip Maker/Exports/<project> */
  outputDir: string | null;
  numberFiles: boolean;
}

export interface Project {
  version: number;
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  media: MediaItem[];
  activeMediaId: string | null;
  clips: Clip[];
  activeClipId: string | null;
  exportSettings: ExportSettings;
  /** AI results per media id. */
  analysis: Record<string, MediaAnalysis>;
  /** Highlight search settings last used. */
  highlightPrefs: { minDuration: number; maxDuration: number; count: number; preset: string; language: string };
}

export interface ProjectSummary {
  id: string;
  name: string;
  updatedAt: number;
  createdAt: number;
  mediaCount: number;
  clipCount: number;
  thumbnail: string | null;
}

export type JobStatus = "queued" | "running" | "paused" | "done" | "failed" | "canceled";

export interface JobInfo {
  id: string;
  kind: "proxy" | "download" | "export" | string;
  title: string;
  projectId: string | null;
  refId: string | null;
  lane: "heavy" | "network";
  status: JobStatus;
  progress: number;
  message: string;
  result: any;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export interface YtInfo {
  id: string;
  title: string;
  duration: number;
  uploader: string | null;
  thumbnail: string | null;
  webpageUrl: string;
  heights: number[];
  h264Heights: number[];
}

export interface ToolStatus {
  name: string;
  path: string | null;
  version: string | null;
}

export interface AppInfo {
  version: string;
  appRoot: string;
  projectsDir: string;
  exportsDir: string;
  libraryDir: string;
  capabilities: { tools: ToolStatus[]; h264Hw: boolean; hevcHw: boolean; aacAt: boolean };
}

export type PerformanceMode = "fast" | "balanced" | "quality";

export interface AppSettings {
  performanceMode: PerformanceMode;
  defaultExportDir: string | null;
  lastProjectId: string | null;
  /** Opt-in: let yt-dlp use the YouTube login from this browser. */
  ytCookiesBrowser: string | null;
  /** Explicit model choice; null = pick by performance mode. */
  whisperModel: string | null;
  llmModel: string | null;
  /** "local" = model on this Mac (default); "openai" = OpenAI-compatible cloud API (optional). */
  aiProvider: "local" | "openai";
  cloudBaseUrl: string;
  cloudModel: string;
}
