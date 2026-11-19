import type { ExportSettings } from "./types";

export interface ExportPreset {
  id: string;
  name: string;
  hint: string;
  settings: Omit<ExportSettings, "presetId" | "outputDir" | "numberFiles">;
}

// Platforms re-encode uploads anyway; these bitrates keep quality high
// without huge files.
export const EXPORT_PRESETS: ExportPreset[] = [
  {
    id: "tiktok",
    name: "TikTok",
    hint: "1080×1920 · 30 fps · H.264",
    settings: { width: 1080, height: 1920, fps: 30, codec: "h264", videoBitrateKbps: 12000, audioBitrateKbps: 192 },
  },
  {
    id: "reels",
    name: "Instagram Reels",
    hint: "1080×1920 · 30 fps · H.264",
    settings: { width: 1080, height: 1920, fps: 30, codec: "h264", videoBitrateKbps: 10000, audioBitrateKbps: 192 },
  },
  {
    id: "shorts",
    name: "YouTube Shorts",
    hint: "1080×1920 · 60 fps · H.264",
    settings: { width: 1080, height: 1920, fps: 60, codec: "h264", videoBitrateKbps: 16000, audioBitrateKbps: 256 },
  },
];

export const defaultExportSettings = (): ExportSettings => ({
  presetId: "tiktok",
  ...EXPORT_PRESETS[0].settings,
  outputDir: null,
  numberFiles: true,
});

export const PROXY_HEIGHT = { fast: 720, balanced: 1080, quality: 1440 } as const;
