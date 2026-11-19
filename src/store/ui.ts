import { create } from "zustand";
import type { AppInfo, AppSettings } from "../lib/types";
import { api } from "../lib/api";

export type Route = "home" | "import" | "analysis" | "transcript" | "clips" | "editor" | "subtitles" | "branding" | "export" | "settings";

export interface Toast {
  id: number;
  text: string;
  kind: "info" | "success" | "error";
}

interface UiState {
  route: Route;
  toasts: Toast[];
  jobsOpen: boolean;
  settings: AppSettings;
  appInfo: AppInfo | null;
  loadAppInfo: (force?: boolean) => Promise<AppInfo | null>;
  go: (r: Route) => void;
  setJobsOpen: (v: boolean) => void;
  pushToast: (text: string, kind?: Toast["kind"]) => void;
  dismissToast: (id: number) => void;
  loadSettings: () => Promise<void>;
  setSettings: (patch: Partial<AppSettings>) => void;
}

const defaultSettings: AppSettings = { performanceMode: "balanced", defaultExportDir: null, lastProjectId: null, ytCookiesBrowser: null, whisperModel: null, llmModel: null, aiProvider: "local", cloudBaseUrl: "https://api.openai.com/v1", cloudModel: "" };
let toastId = 1;

export const useUi = create<UiState>((set, get) => ({
  route: "home",
  toasts: [],
  jobsOpen: false,
  settings: defaultSettings,
  appInfo: null,
  async loadAppInfo(force = false) {
    if (get().appInfo && !force) return get().appInfo;
    try {
      const appInfo = await api.appInfo();
      set({ appInfo });
      return appInfo;
    } catch {
      return null;
    }
  },
  go: (route) => set({ route }),
  setJobsOpen: (jobsOpen) => set({ jobsOpen }),
  pushToast(text, kind = "info") {
    const id = toastId++;
    set({ toasts: [...get().toasts, { id, text, kind }] });
    setTimeout(() => get().dismissToast(id), kind === "error" ? 9000 : 4500);
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
  async loadSettings() {
    const raw = await api.settingsLoad().catch(() => ({}));
    set({ settings: { ...defaultSettings, ...(raw as Partial<AppSettings>) } });
  },
  setSettings(patch) {
    const settings = { ...get().settings, ...patch };
    set({ settings });
    void api.settingsSave(settings);
  },
}));

export const toast = (text: string, kind: Toast["kind"] = "info") => useUi.getState().pushToast(text, kind);
