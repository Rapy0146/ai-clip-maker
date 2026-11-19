import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Upload, FolderOpen, Play, FolderSearch, RotateCcw, X } from "lucide-react";
import { api, errorText, fileUrl } from "../lib/api";
import { buildExportSpec, isAnalysisStale } from "../lib/clipfx";
import { EXPORT_PRESETS } from "../lib/presets";
import { useProject } from "../store/project";
import { useJobs, jobFor } from "../store/jobs";
import { useUi, toast } from "../store/ui";
import { formatBytes, formatDuration, segmentsDuration } from "../lib/time";
import { Check, Modal, ProgressBar, Seg } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import type { Clip, ExportSettings, Project } from "../lib/types";

function outputDirFor(p: Project, exportsRoot: string, userDefault: string | null) {
  if (p.exportSettings.outputDir) return p.exportSettings.outputDir;
  const safe = p.name.replace(/[/:\\]/g, "-").trim() || "Проект";
  return `${userDefault ?? exportsRoot}/${safe}`;
}

export function ExportPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const jobs = useJobs((s) => s.jobs);
  const userDefault = useUi((s) => s.settings.defaultExportDir);
  const exportsRoot = useUi((s) => s.appInfo?.exportsDir ?? "");
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => { void useUi.getState().loadAppInfo(); }, []);

  const s = project.exportSettings;
  const setS = (patch: Partial<ExportSettings>, custom = true) =>
    update((p) => ({ ...p, exportSettings: { ...p.exportSettings, ...patch, ...(custom ? { presetId: "custom" } : {}) } }));
  const outDir = exportsRoot ? outputDirFor(project, exportsRoot, userDefault) : "";

  const selected = project.clips.filter((c) => c.selected);

  const exportClips = async (clips: Clip[]) => {
    if (!outDir) return;
    let n = 0;
    const stale = clips.filter(isAnalysisStale);
    if (stale.length) toast(`Границы клипа изменились после анализа лиц: ${stale.map((c) => c.title).join(", ")}. Откройте клип в Редакторе и нажмите «Пересчитать», иначе камера может смотреть не туда.`, "info");
    for (const c of clips) {
      const idx = project.clips.indexOf(c) + 1;
      const stem = s.numberFiles ? `${String(idx).padStart(2, "0")} ${c.title}` : c.title;
      try {
        await api.jobExport({ projectId: project.id, clipId: c.id, title: c.title, outputDir: outDir, fileStem: stem, spec: buildExportSpec(project, c) });
        n++;
      } catch (e) {
        toast(`${c.title}: ${errorText(e)}`, "error");
      }
    }
    if (n) toast(n === 1 ? "Экспорт добавлен в очередь" : `В очереди на экспорт: ${n}`, "success");
  };

  const cancelAll = () => {
    for (const c of project.clips) {
      const j = jobFor(jobs, c.id, "export");
      if (j && ["queued", "running", "paused"].includes(j.status)) void api.jobCancel(j.id);
    }
  };
  const anyActive = project.clips.some((c) => { const j = jobFor(jobs, c.id, "export"); return j && ["queued", "running", "paused"].includes(j.status); });

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Экспорт</h1><p>Готовые вертикальные ролики в MP4. Кодирование на аппаратном ускорителе Mac.</p></div>
        <div className="actions">
          {anyActive && <button className="btn" onClick={cancelAll}><X size={14} /> Отменить всё</button>}
          <button className="btn primary lg" disabled={selected.length === 0 || !outDir} onClick={() => exportClips(selected)}>
            <Upload size={16} /> Экспортировать выбранные ({selected.length})
          </button>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1.1fr)", gap: 16, alignItems: "start" }}>
        <div className="card pad">
          <h3>Пресет</h3>
          <div className="preset-grid">
            {EXPORT_PRESETS.map((pr) => (
              <button key={pr.id} className={`preset ${s.presetId === pr.id ? "active" : ""}`} onClick={() => setS({ ...pr.settings, presetId: pr.id }, false)}>
                <div className="n">{pr.name}</div>
                <div className="faint small">{pr.hint}</div>
              </button>
            ))}
          </div>
          <div className="hr" />
          <h3>Параметры {s.presetId === "custom" && <span className="badge">свои</span>}</h3>
          <div className="form-grid">
            <label className="field">Разрешение
              <select className="select" value={`${s.width}x${s.height}`} onChange={(e) => { const [w, h] = e.target.value.split("x").map(Number); setS({ width: w, height: h }); }}>
                <option value="1080x1920">1080 × 1920</option>
                <option value="720x1280">720 × 1280</option>
              </select>
            </label>
            <label className="field">Частота кадров
              <select className="select" value={s.fps} onChange={(e) => setS({ fps: Number(e.target.value) })}>
                {[24, 25, 30, 50, 60].map((f) => <option key={f} value={f}>{f} fps</option>)}
              </select>
            </label>
            <label className="field">Кодек
              <Seg value={s.codec} onChange={(v) => setS({ codec: v })} options={[{ value: "h264", label: "H.264" }, { value: "hevc", label: "H.265" }]} />
            </label>
            <label className="field">Битрейт видео · {(s.videoBitrateKbps / 1000).toFixed(1)} Мбит/с
              <input type="range" min={2000} max={30000} step={500} value={s.videoBitrateKbps} onChange={(e) => setS({ videoBitrateKbps: Number(e.target.value) })} />
            </label>
            <label className="field">Звук (AAC)
              <select className="select" value={s.audioBitrateKbps} onChange={(e) => setS({ audioBitrateKbps: Number(e.target.value) })}>
                {[128, 160, 192, 256, 320].map((b) => <option key={b} value={b}>{b} кбит/с</option>)}
              </select>
            </label>
            <label className="field">Имена файлов
              <span className="row" style={{ height: 30 }}><Check on={s.numberFiles} onChange={(v) => setS({ numberFiles: v }, false)} /> Нумеровать (01, 02…)</span>
            </label>
          </div>
          <div className="hr" />
          <h3>Папка сохранения</h3>
          <div className="row">
            <div className="input grow mono ellipsis" style={{ display: "flex", alignItems: "center" }} title={outDir}>{outDir}</div>
            <button className="btn" onClick={async () => {
              const d = await openDialog({ directory: true, title: "Папка для готовых роликов" });
              if (typeof d === "string") setS({ outputDir: d }, false);
            }}><FolderOpen size={14} /> Выбрать</button>
            {s.outputDir && <button className="btn icon ghost" title="По умолчанию" onClick={() => setS({ outputDir: null }, false)}><RotateCcw size={14} /></button>}
          </div>
        </div>

        <div className="card pad">
          <div className="row" style={{ marginBottom: 10 }}>
            <Check on={project.clips.length > 0 && selected.length === project.clips.length} onChange={(v) => update((p) => ({ ...p, clips: p.clips.map((c) => ({ ...c, selected: v })) }), { silent: true })} />
            <h3 style={{ margin: 0 }}>Клипы ({project.clips.length})</h3>
          </div>
          {project.clips.length === 0 && <div className="faint">Нет клипов. Создайте их в разделе «Клипы».</div>}
          {project.clips.map((c) => <ExportRow key={c.id} clip={c} canExport={!!outDir} onExport={() => exportClips([c])} onPreview={setPreview} />)}
        </div>
      </div>

      {preview && (
        <Modal onClose={() => setPreview(null)}>
          <div className="row" style={{ marginBottom: 10 }}><b className="grow ellipsis">{preview.split("/").pop()}</b><button className="btn icon sm ghost" onClick={() => setPreview(null)}><X size={14} /></button></div>
          <video src={fileUrl(preview)} controls autoPlay style={{ width: "100%", maxHeight: "72vh", background: "#000", borderRadius: 8 }} />
        </Modal>
      )}
    </div>
  );
}

const CROP_LABEL: Record<string, string> = { center: "по центру", manual: "кадр вручную", fit_blur: "целиком + фон", smart: "умный кадр", face: "за лицом", speaker: "за говорящим", split: "разделённый экран" };

function ExportRow({ clip, onExport, onPreview, canExport }: { clip: Clip; onExport: () => void; onPreview: (p: string) => void; canExport: boolean }) {
  const update = useProject((s) => s.update);
  const job = jobFor(useJobs((s) => s.jobs), clip.id, "export");
  const active = job && ["queued", "running", "paused"].includes(job.status);
  const done = job?.status === "done" ? job.result : null;
  const lastPath = done?.path ?? clip.lastExport?.path;
  const [exists, setExists] = useState(false);
  useEffect(() => { if (lastPath) void api.pathExists(lastPath).then(setExists); else setExists(false); }, [lastPath]);

  return (
    <div className="export-row">
      <Check on={clip.selected} onChange={(v) => update((p) => ({ ...p, clips: p.clips.map((c) => (c.id === clip.id ? { ...c, selected: v } : c)) }), { silent: true })} />
      <div style={{ minWidth: 0 }}>
        <div className="ellipsis" style={{ fontWeight: 560 }}>{clip.title}</div>
        <div className="faint small">{formatDuration(segmentsDuration(clip.segments))} · {clip.segments.length > 1 ? `${clip.segments.length} фрагмента · ` : ""}{CROP_LABEL[clip.crop.mode] ?? clip.crop.mode}{clip.subtitles?.enabled ? " · субтитры" : ""}{clip.overlays?.length ? ` · элементов: ${clip.overlays.length}` : ""}</div>
      </div>
      <div>
        {active && job ? (
          <div className="col" style={{ gap: 4 }}>
            <ProgressBar value={job.progress} indeterminate={job.status === "running" && job.progress === 0} />
            <div className="row small faint"><span className="grow ellipsis">{job.status === "queued" ? "В очереди" : job.status === "paused" ? "Пауза" : `${Math.round(job.progress * 100)}%`}</span><JobControls job={job} /></div>
          </div>
        ) : job?.status === "failed" ? (
          <span className="badge red" title={job.error ?? ""}>Ошибка — см. «Задачи»</span>
        ) : lastPath && exists ? (
          <span className="badge green">Готово{done?.size ? ` · ${formatBytes(done.size)}` : ""}</span>
        ) : job?.status === "canceled" ? (
          <span className="badge">Отменено</span>
        ) : null}
      </div>
      <div className="row">
        {lastPath && exists && !active && (
          <>
            <button className="btn icon sm ghost" title="Просмотр результата" onClick={() => onPreview(lastPath)}><Play size={13} /></button>
            <button className="btn icon sm ghost" title="Показать в Finder" onClick={() => revealItemInDir(lastPath).catch((e) => toast(errorText(e), "error"))}><FolderSearch size={13} /></button>
          </>
        )}
        <button className="btn sm" disabled={!!active || !canExport} onClick={onExport}><Upload size={13} /> Экспорт</button>
      </div>
    </div>
  );
}
