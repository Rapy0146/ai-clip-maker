import { useEffect, useRef, useState } from "react";
import { open as openDialog, confirm } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { FilePlus2, Link2, Search, Download, Trash2, MonitorPlay, AlertTriangle, FolderSearch, Scissors } from "lucide-react";
import { api, errorText, fileUrl, needsFullDiskAccess } from "../lib/api";
import { importFiles, playablePath, startProxy, VIDEO_EXTENSIONS } from "../lib/importer";
import { useProject, activeMedia } from "../store/project";
import { useJobs, jobFor } from "../store/jobs";
import { useUi, toast } from "../store/ui";
import { formatBytes, formatDuration } from "../lib/time";
import { ProgressBar } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import { VideoPlayer } from "../components/VideoPlayer";
import type { MediaItem, YtInfo } from "../lib/types";

export function ImportPage() {
  const project = useProject((s) => s.project)!;
  const active = activeMedia(project);

  const pick = async () => {
    const sel = await openDialog({ multiple: true, title: "Выберите видео", filters: [{ name: "Видео", extensions: VIDEO_EXTENSIONS }] });
    if (!sel) return;
    const paths = Array.isArray(sel) ? sel : [sel];
    importFiles(paths).catch((e) => toast(errorText(e), "error"));
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Импорт</h1>
          <p>Добавьте видео с компьютера или по ссылке. Можно добавить несколько — они встанут в список проекта.</p>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", gap: 16, marginBottom: 20 }}>
        <div className="dropzone">
          <FilePlus2 size={30} className="faint" />
          <b>Перетащите видео в окно</b>
          <span className="faint small">MP4, MOV, MKV, WebM, AVI и другие</span>
          <button className="btn primary" onClick={pick}>Выбрать файлы…</button>
        </div>
        <YouTubeBox />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1.1fr) minmax(0,1fr)", gap: 16, alignItems: "start" }}>
        <div>
          <div className="section-title">Видео в проекте ({project.media.length})</div>
          {project.media.length === 0 ? (
            <div className="card empty"><span>Пока пусто. Добавьте первое видео.</span></div>
          ) : (
            <div className="media-list">
              {project.media.map((m) => <MediaRow key={m.id} m={m} active={m.id === active?.id} />)}
            </div>
          )}
        </div>
        <div style={{ position: "sticky", top: 0 }}>
          <div className="section-title">Просмотр</div>
          {active ? <Preview m={active} /> : <div className="card empty">Выберите видео</div>}
        </div>
      </div>
    </div>
  );
}

function Preview({ m }: { m: MediaItem }) {
  const path = playablePath(m);
  const job = jobFor(useJobs((s) => s.jobs), m.id, "proxy");
  return (
    <div className="col">
      <VideoPlayer
        key={m.id}
        src={fileUrl(path)}
        duration={m.info.duration}
        className=""
        emptyText={job?.status === "running" ? `Подготовка видео для просмотра… ${Math.round(job.progress * 100)}%` : "Видео готовится к просмотру"}
      />
      <div className="row">
        <div className="grow" />
        <button className="btn" onClick={() => useUi.getState().go("clips")}><Scissors size={14} /> Нарезать вручную</button>
        <button className="btn primary" onClick={() => useUi.getState().go("analysis")}>✦ Найти хайлайты</button>
      </div>
    </div>
  );
}

function MediaRow({ m, active }: { m: MediaItem; active: boolean }) {
  const jobs = useJobs((s) => s.jobs);
  const proxyJob = jobFor(jobs, m.id, "proxy");
  const [missing, setMissing] = useState(false);
  useEffect(() => { void api.pathExists(m.path).then((e) => setMissing(!e)); }, [m.path]);
  const clipsUsing = useProject((s) => s.project!.clips.filter((c) => c.mediaId === m.id).length);
  const i = m.info;

  const remove = async () => {
    if (clipsUsing > 0 && !(await confirm(`У этого видео ${clipsUsing} клип(ов). Убрать видео и его клипы из проекта? Сам файл останется на диске.`, { title: "Убрать видео?", kind: "warning", okLabel: "Убрать", cancelLabel: "Отмена" }))) return;
    useProject.getState().update((p) => {
      const media = p.media.filter((x) => x.id !== m.id);
      return { ...p, media, clips: p.clips.filter((c) => c.mediaId !== m.id), activeMediaId: p.activeMediaId === m.id ? media[0]?.id ?? null : p.activeMediaId };
    });
  };

  return (
    <div className={`media-row ${active ? "active" : ""}`} onClick={() => useProject.getState().update((p) => ({ ...p, activeMediaId: m.id }), { silent: true })}>
      <div className="thumb" style={m.thumbnail ? { backgroundImage: `url("${fileUrl(m.thumbnail)}")` } : undefined}>
        <span className="dur">{formatDuration(i.duration)}</span>
      </div>
      <div style={{ minWidth: 0 }}>
        <div className="row">
          {m.kind === "youtube" && <MonitorPlay size={14} color="#ff4e45" />}
          <b className="ellipsis" title={m.path}>{m.title}</b>
        </div>
        <div className="specs">
          <span>{i.width}×{i.height}</span>
          <span>{i.fps} fps</span>
          <span>{formatBytes(i.size)}</span>
          <span>{i.videoCodec.toUpperCase()}{i.audioCodec ? ` / ${i.audioCodec.toUpperCase()}` : " / без звука"}</span>
        </div>
        {missing && <div className="row small" style={{ color: "var(--red)", marginTop: 4 }}><AlertTriangle size={13} /> Файл перемещён или удалён</div>}
        {i.needsProxy && !m.proxyPath && proxyJob && ["queued", "running", "paused"].includes(proxyJob.status) && (
          <div className="col" style={{ gap: 4, marginTop: 6 }}>
            <div className="row small faint"><span className="grow">{proxyJob.status === "queued" ? "В очереди на подготовку" : proxyJob.message}</span><JobControls job={proxyJob} /></div>
            <ProgressBar value={proxyJob.progress} />
          </div>
        )}
        {i.needsProxy && !m.proxyPath && (!proxyJob || ["failed", "canceled"].includes(proxyJob.status)) && !missing && (
          <button className="btn sm" style={{ marginTop: 6 }} onClick={(e) => { e.stopPropagation(); startProxy(m); }}>Подготовить для просмотра</button>
        )}
      </div>
      <div className="row" onClick={(e) => e.stopPropagation()}>
        <button className="btn icon sm ghost" title="Показать в Finder" onClick={() => revealItemInDir(m.path).catch((e) => toast(errorText(e), "error"))}><FolderSearch size={14} /></button>
        <button className="btn icon sm ghost danger" title="Убрать из проекта" onClick={remove}><Trash2 size={14} /></button>
      </div>
    </div>
  );
}

function YouTubeBox() {
  const project = useProject((s) => s.project)!;
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState<YtInfo | null>(null);
  const [height, setHeight] = useState<number>(1080);
  const [err, setErr] = useState<string | null>(null);
  const [needFda, setNeedFda] = useState(false);
  const jobs = useJobs((s) => s.jobs);
  const dl = info ? jobFor(jobs, url.trim()) : undefined;
  const inputRef = useRef<HTMLInputElement>(null);

  const fetchInfo = async () => {
    setErr(null);
    setNeedFda(false);
    setInfo(null);
    setLoading(true);
    try {
      const i = await api.ytInfo(url.trim(), useUi.getState().settings.ytCookiesBrowser);
      setInfo(i);
      const pref = i.heights.find((h) => h <= 1080) ?? i.heights[i.heights.length - 1];
      setHeight(pref);
    } catch (e) {
      setErr(errorText(e));
      setNeedFda(needsFullDiskAccess(e));
    } finally {
      setLoading(false);
    }
  };

  const download = async () => {
    if (!info) return;
    try {
      await api.jobYtDownload(project.id, url.trim(), height, info.title, useUi.getState().settings.ytCookiesBrowser);
    } catch (e) {
      toast(errorText(e), "error");
    }
  };

  const busy = dl && ["queued", "running", "paused"].includes(dl.status);

  return (
    <div className="card pad">
      <h3><Link2 size={15} /> Ссылка на видео <span className="faint small" style={{ fontWeight: 400 }}>YouTube и другие сайты</span></h3>
      <div className="row">
        <input ref={inputRef} className="input grow" placeholder="https://www.youtube.com/watch?v=…" value={url} onChange={(e) => { setUrl(e.target.value); setInfo(null); setErr(null); }} onKeyDown={(e) => e.key === "Enter" && url.trim() && fetchInfo()} />
        <button className="btn" disabled={!url.trim() || loading} onClick={fetchInfo}>{loading ? <div className="spinner" /> : <Search size={14} />} Получить</button>
      </div>
      <div className="faint small" style={{ marginTop: 6 }}>Загружайте только видео, которые вам разрешено сохранять и обрабатывать.</div>
      {err && <div className="small" style={{ color: "var(--red)", marginTop: 8, whiteSpace: "pre-wrap" }}>{err}</div>}
      {needFda && <button className="btn sm" style={{ marginTop: 8 }} onClick={() => api.openPrivacySettings()}>Открыть настройки «Полный доступ к диску»</button>}
      {info && (
        <div className="yt-card">
          {info.thumbnail ? <img src={info.thumbnail} alt="" /> : <div />}
          <div className="col" style={{ minWidth: 0, gap: 6 }}>
            <b className="ellipsis" title={info.title}>{info.title}</b>
            <span className="faint small">{info.uploader ?? ""} · {formatDuration(info.duration)}</span>
            <div className="row">
              <select className="select" value={height} onChange={(e) => setHeight(Number(e.target.value))} disabled={!!busy}>
                {info.heights.map((h) => (
                  <option key={h} value={h}>{h}p{info.h264Heights.includes(h) ? "" : " (будет конвертировано)"}</option>
                ))}
              </select>
              {!busy && <button className="btn primary" onClick={download}><Download size={14} /> Загрузить</button>}
            </div>
            {dl && busy && (
              <div className="col" style={{ gap: 4 }}>
                <div className="row small faint"><span className="grow ellipsis">{dl.message}</span><JobControls job={dl} /></div>
                <ProgressBar value={dl.progress} indeterminate={dl.progress === 0} />
              </div>
            )}
            {dl?.status === "done" && <span className="badge green">Загружено и добавлено в проект</span>}
            {dl?.status === "failed" && <div className="small" style={{ color: "var(--red)", whiteSpace: "pre-wrap" }}>{errorText(dl.error ?? "")}</div>}
          </div>
        </div>
      )}
    </div>
  );
}
