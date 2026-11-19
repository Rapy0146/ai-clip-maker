import { useEffect, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Home, Download, Scissors, Clapperboard, Upload, Settings as SettingsIcon, Undo2, Redo2, ListChecks, Check as CheckIcon, Sparkles, FileText, Captions, Stamp } from "lucide-react";
import { useUi, type Route, toast } from "./store/ui";
import { useProject } from "./store/project";
import { useJobs, activeJobs } from "./store/jobs";
import { importFiles, isVideoPath } from "./lib/importer";
import { errorText } from "./lib/api";
import { Toasts } from "./components/ui";
import { JobsPanel } from "./components/JobsPanel";
import { HomePage } from "./pages/Home";
import { ImportPage } from "./pages/Import";
import { ClipsPage } from "./pages/Clips";
import { EditorPage } from "./pages/Editor";
import { ExportPage } from "./pages/Export";
import { SettingsPage } from "./pages/Settings";
import { AnalysisPage } from "./pages/Analysis";
import { TranscriptPage } from "./pages/Transcript";
import { SubtitlesPage } from "./pages/Subtitles";
import { BrandingPage } from "./pages/Branding";

const NAV: { id: Route; label: string; icon: typeof Home; needsProject: boolean }[] = [
  { id: "home", label: "Главная", icon: Home, needsProject: false },
  { id: "import", label: "Импорт", icon: Download, needsProject: true },
  { id: "analysis", label: "AI-анализ", icon: Sparkles, needsProject: true },
  { id: "transcript", label: "Транскрипт", icon: FileText, needsProject: true },
  { id: "clips", label: "Клипы", icon: Scissors, needsProject: true },
  { id: "editor", label: "Редактор", icon: Clapperboard, needsProject: true },
  { id: "subtitles", label: "Субтитры", icon: Captions, needsProject: true },
  { id: "branding", label: "Брендинг", icon: Stamp, needsProject: true },
  { id: "export", label: "Экспорт", icon: Upload, needsProject: true },
];

export function App() {
  const route = useUi((s) => s.route);
  const go = useUi((s) => s.go);
  const project = useProject((s) => s.project);

  useEffect(() => {
    void useUi.getState().loadSettings();
    void useUi.getState().loadAppInfo();
    useJobs.getState().init().catch((e) => toast(`Очередь задач недоступна: ${errorText(e)}`, "error"));
  }, []);

  // Global shortcuts: undo/redo.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.metaKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) useProject.getState().redo();
        else useProject.getState().undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Drag & drop video files anywhere in the window.
  const [dragOver, setDragOver] = useState(false);
  useEffect(() => {
    const un = getCurrentWebview().onDragDropEvent((e) => {
      const p = e.payload;
      if (p.type === "enter" || p.type === "over") setDragOver(true);
      else if (p.type === "leave") setDragOver(false);
      else if (p.type === "drop") {
        setDragOver(false);
        const videos = p.paths.filter(isVideoPath);
        if (!useProject.getState().project) {
          toast("Сначала создайте или откройте проект", "info");
          return;
        }
        if (videos.length === 0) {
          toast("Перетащите видеофайлы (MP4, MOV, MKV, WebM…)", "info");
          return;
        }
        useUi.getState().go("import");
        importFiles(videos).catch((err) => toast(errorText(err), "error"));
      }
    });
    return () => { void un.then((f) => f()); };
  }, []);

  // Save before the window closes.
  useEffect(() => {
    const h = () => { void useProject.getState().flush(); };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, []);

  const page = !project && route !== "settings" ? <HomePage /> : {
    home: <HomePage />, import: <ImportPage />, analysis: <AnalysisPage />, transcript: <TranscriptPage />, clips: <ClipsPage />, editor: <EditorPage />, subtitles: <SubtitlesPage />, branding: <BrandingPage />, export: <ExportPage />, settings: <SettingsPage />,
  }[route];

  return (
    <div className="app">
      <aside className="sidebar" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region><img src="/icon.png" alt="" /> AI Clip Maker</div>
        <div className="nav-group">Проект</div>
        {NAV.map((n) => (
          <button key={n.id} className={`nav-item ${route === n.id || (n.id === "home" && !project && route !== "settings") ? "active" : ""}`} disabled={n.needsProject && !project} onClick={() => go(n.id)}>
            <n.icon size={16} /> {n.label}
            {n.id === "clips" && project && project.clips.length > 0 && <span className="badge">{project.clips.length}</span>}
          </button>
        ))}
        <div className="sidebar-footer">
          <button className={`nav-item ${route === "settings" ? "active" : ""}`} onClick={() => go("settings")}>
            <SettingsIcon size={16} /> Настройки
          </button>
        </div>
      </aside>
      <main className="main">
        <TopBar />
        {page}
      </main>
      <JobsPanel />
      <Toasts />
      {dragOver && project && (
        <div className="modal-bg" style={{ pointerEvents: "none" }}>
          <div className="dropzone over" style={{ background: "var(--panel)", padding: 50 }}>
            <Download size={32} /> <b>Отпустите, чтобы добавить видео в проект</b>
          </div>
        </div>
      )}
    </div>
  );
}

function TopBar() {
  const project = useProject((s) => s.project);
  const canUndo = useProject((s) => s.past.length > 0);
  const canRedo = useProject((s) => s.future.length > 0);
  const saving = useProject((s) => s.saving);
  const jobs = useJobs((s) => s.jobs);
  const running = activeJobs(jobs);
  const top = running.find((j) => j.status === "running");
  const toggleJobs = () => useUi.getState().setJobsOpen(!useUi.getState().jobsOpen);

  return (
    <header className="topbar" data-tauri-drag-region>
      {project ? (
        <>
          <span className="title" data-tauri-drag-region>{project.name}</span>
          <span className="sub row" data-tauri-drag-region>
            {saving ? <><div className="spinner" style={{ width: 10, height: 10 }} /> Сохранение…</> : <><CheckIcon size={12} /> Сохранено</>}
          </span>
        </>
      ) : (
        <span className="title" data-tauri-drag-region>AI Clip Maker</span>
      )}
      <div className="spacer" data-tauri-drag-region />
      {project && (
        <>
          <button className="btn icon sm ghost" title="Отменить (⌘Z)" disabled={!canUndo} onClick={() => useProject.getState().undo()}><Undo2 size={15} /></button>
          <button className="btn icon sm ghost" title="Повторить (⇧⌘Z)" disabled={!canRedo} onClick={() => useProject.getState().redo()}><Redo2 size={15} /></button>
        </>
      )}
      <button className={`btn sm ${running.length ? "on" : "ghost"}`} onClick={toggleJobs} title="Задачи">
        {top ? <div className="spinner" style={{ width: 12, height: 12 }} /> : <ListChecks size={14} />}
        {running.length ? `${running.length} ${top ? `· ${Math.round(top.progress * 100)}%` : ""}` : "Задачи"}
      </button>
    </header>
  );
}
