import { useEffect, useRef, useState } from "react";
import { Play, Pause, RotateCcw, Plus, Trash2, Clapperboard, Upload, Sparkles, Copy } from "lucide-react";
import { useEffect as useEffect2 } from "react";
import { startClipTexts, useTranscripts, missingModels, useModels } from "../lib/ai";
import { useJobs } from "../store/jobs";
import { ProgressBar } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import { toast } from "../store/ui";
import { fileUrl } from "../lib/api";
import { playablePath } from "../lib/importer";
import { useProject, patchClip, mediaById, round3 } from "../store/project";
import { useUi } from "../store/ui";
import { cropRect, clamp } from "../lib/crop";
import { formatTime, formatDuration, segmentsDuration } from "../lib/time";
import { TimeInput, Seg } from "../components/ui";
import type { Clip, CropMode, MediaItem, Segment } from "../lib/types";

export function EditorPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const clip = project.clips.find((c) => c.id === project.activeClipId) ?? project.clips[0];
  const media = clip ? mediaById(project, clip.mediaId) : undefined;

  if (!clip || !media) {
    return (
      <div className="page"><div className="card empty"><Clapperboard size={30} /><h3>Нет клипов для редактирования</h3>
        <div>Создайте клип в разделе «Клипы».</div>
        <button className="btn primary" onClick={() => useUi.getState().go("clips")}>К клипам</button></div></div>
    );
  }

  return (
    <div className="page fill">
      <div className="editor">
        <div className="list">
          <div className="section-title" style={{ padding: "0 4px" }}>Клипы</div>
          {project.clips.map((c) => (
            <div key={c.id} className={`clip-row ${c.id === clip.id ? "active" : ""}`} style={{ gridTemplateColumns: "1fr" }}
              onClick={() => update((p) => ({ ...p, activeClipId: c.id }), { silent: true })}>
              <div style={{ minWidth: 0 }}>
                <div className="t ellipsis">{c.title}</div>
                <div className="ranges">{formatDuration(segmentsDuration(c.segments))}{c.lastExport ? " · экспортирован" : ""}</div>
              </div>
            </div>
          ))}
        </div>
        <VerticalStage key={clip.id} clip={clip} media={media} />
        <Inspector clip={clip} media={media} />
      </div>
    </div>
  );
}

/** 9:16 preview that reproduces exactly what the export will contain. */
function VerticalStage({ clip, media }: { clip: Clip; media: MediaItem }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const frame = useRef<HTMLDivElement>(null);
  const vid = useRef<HTMLVideoElement>(null);
  const bg = useRef<HTMLVideoElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0); // time inside the clip
  const [dragging, setDragging] = useState(false);
  const segIdx = useRef(0);
  const src = fileUrl(playablePath(media));
  const { width: ow, height: oh } = project.exportSettings;
  const total = segmentsDuration(clip.segments);
  const sw = media.info.width, sh = media.info.height;

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // clip time ↔ source time
  const toSource = (ct: number): { i: number; st: number } => {
    let acc = 0;
    for (let i = 0; i < clip.segments.length; i++) {
      const s = clip.segments[i];
      const d = s.end - s.start;
      if (ct < acc + d || i === clip.segments.length - 1) return { i, st: s.start + Math.min(d, Math.max(0, ct - acc)) };
      acc += d;
    }
    return { i: 0, st: clip.segments[0].start };
  };
  const toClip = (i: number, st: number) => clip.segments.slice(0, i).reduce((a, s) => a + s.end - s.start, 0) + (st - clip.segments[i].start);

  const seekClip = (ct: number) => {
    const { i, st } = toSource(clamp(ct, 0, total));
    segIdx.current = i;
    if (vid.current) vid.current.currentTime = st;
    if (bg.current) bg.current.currentTime = st;
    setT(clamp(ct, 0, total));
  };

  useEffect(() => { seekClip(0); }, [clip.segments.map((s) => `${s.start}-${s.end}`).join()]); // eslint-disable-line

  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const v = vid.current;
      if (v && !v.paused) {
        const seg = clip.segments[segIdx.current];
        if (seg && v.currentTime >= seg.end - 0.02) {
          if (segIdx.current < clip.segments.length - 1) {
            segIdx.current++;
            v.currentTime = clip.segments[segIdx.current].start;
            if (bg.current) bg.current.currentTime = v.currentTime;
          } else {
            v.pause();
            bg.current?.pause();
          }
        }
        if (bg.current && Math.abs(bg.current.currentTime - v.currentTime) > 0.25) bg.current.currentTime = v.currentTime;
        setT(toClip(segIdx.current, v.currentTime));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  });

  const toggle = () => {
    const v = vid.current;
    if (!v) return;
    if (v.paused) {
      if (t >= total - 0.05) seekClip(0);
      void v.play();
      void bg.current?.play();
    } else {
      v.pause();
      bg.current?.pause();
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "Space") { e.preventDefault(); toggle(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Position the source video inside the frame so the visible part == crop rect.
  let style: React.CSSProperties = { inset: 0, width: "100%", height: "100%", objectFit: "contain" };
  if (clip.crop.mode !== "fit_blur" && size.w > 0) {
    const r = cropRect(sw, sh, ow, oh, clip.crop);
    const scale = size.w / r.w;
    style = { left: -r.x * scale, top: -r.y * scale, width: sw * scale, height: sh * scale, objectFit: "fill" };
  }

  // Drag the frame to reposition (switches to manual mode).
  const dragStart = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    if (clip.crop.mode === "fit_blur") return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    dragStart.current = { x: e.clientX, y: e.clientY, cx: clip.crop.x, cy: clip.crop.y };
    setDragging(true);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragStart.current;
    if (!d || size.w === 0) return;
    const r = cropRect(sw, sh, ow, oh, clip.crop);
    const scale = size.w / r.w;
    const nx = clamp(d.cx - (e.clientX - d.x) / scale / sw, 0, 1);
    const ny = clamp(d.cy - (e.clientY - d.y) / scale / sh, 0, 1);
    update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode: "manual", x: round3(nx), y: round3(ny) } }), { coalesce: `drag-${clip.id}` });
  };
  const onPointerUp = () => { dragStart.current = null; setDragging(false); };

  return (
    <div className="stage">
      <div
        ref={frame}
        className={`vframe ${clip.crop.mode !== "fit_blur" ? "drag" : ""} ${dragging ? "dragging" : ""}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onDoubleClick={toggle}
        title={clip.crop.mode !== "fit_blur" ? "Перетащите, чтобы сдвинуть кадр" : undefined}
      >
        {src ? (
          <>
            {clip.crop.mode === "fit_blur" && <video ref={bg} className="bgvid" src={src} muted playsInline preload="auto" />}
            <video ref={vid} src={src} style={style} playsInline preload="auto" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
          </>
        ) : (
          <div className="empty" style={{ height: "100%" }}><div className="spinner" /> Видео готовится</div>
        )}
      </div>
      <div className="row" style={{ width: "min(100%, 520px)" }}>
        <button className="btn icon" onClick={toggle} title="Пробел">{playing ? <Pause size={15} /> : <Play size={15} />}</button>
        <input type="range" className="grow" min={0} max={total} step={0.01} value={t} onChange={(e) => seekClip(Number(e.target.value))} />
        <span className="timecode" style={{ minWidth: 110, textAlign: "right" }}>{formatTime(t)} / {formatTime(total)}</span>
      </div>
      <div className="faint small">Предпросмотр {ow}×{oh} — так ролик будет выглядеть после экспорта</div>
    </div>
  );
}

function Inspector({ clip, media }: { clip: Clip; media: MediaItem }) {
  const update = useProject((s) => s.update);
  const dur = media.info.duration;
  const setSegs = (segs: Segment[], key?: string) => update((p) => patchClip(p, clip.id, { segments: segs }), key ? { coalesce: key } : undefined);
  const changed = JSON.stringify(clip.segments) !== JSON.stringify(clip.originalSegments);

  const setSeg = (i: number, patch: Partial<Segment>) => {
    const segs = clip.segments.map((s, j) => (j === i ? { ...s, ...patch } : s));
    const s = segs[i];
    if (s.end - s.start < 0.2) return;
    setSegs(segs.map((x) => ({ start: round3(clamp(x.start, 0, dur)), end: round3(clamp(x.end, 0, dur)) })));
  };

  const setMode = (mode: CropMode) => update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode, ...(mode === "center" ? { x: 0.5, y: 0.5 } : {}) } }));

  return (
    <div className="inspector">
      <div className="section-title">Название</div>
      <input className="input" style={{ width: "100%" }} value={clip.title} onChange={(e) => update((p) => patchClip(p, clip.id, { title: e.target.value }), { coalesce: `title-${clip.id}` })} />

      <div className="hr" />
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="section-title" style={{ margin: 0 }}>Фрагменты</span>
        <div className="grow" />
        {changed && <button className="btn sm ghost" title="Вернуть исходные тайминги" onClick={() => setSegs(clip.originalSegments.map((s) => ({ ...s })))}><RotateCcw size={12} /> Исходные</button>}
      </div>
      {clip.segments.map((s, i) => (
        <div key={i} style={{ marginBottom: 10 }}>
          <div className="seg-edit">
            <TimeInput value={s.start} max={dur} onChange={(v) => setSeg(i, { start: v })} />
            <TimeInput value={s.end} max={dur} onChange={(v) => setSeg(i, { end: v })} />
            <button className="btn icon sm ghost danger" title="Удалить фрагмент" disabled={clip.segments.length === 1} onClick={() => setSegs(clip.segments.filter((_, j) => j !== i))}><Trash2 size={13} /></button>
          </div>
          <div className="row small faint" style={{ marginTop: 4 }}>
            <div className="nudge">
              <button className="btn sm ghost" onClick={() => setSeg(i, { start: s.start - 0.5 })}>−0.5</button>
              <button className="btn sm ghost" onClick={() => setSeg(i, { start: s.start + 0.5 })}>+0.5</button>
            </div>
            <div className="grow" style={{ textAlign: "center" }}>{formatDuration(s.end - s.start)}</div>
            <div className="nudge">
              <button className="btn sm ghost" onClick={() => setSeg(i, { end: s.end - 0.5 })}>−0.5</button>
              <button className="btn sm ghost" onClick={() => setSeg(i, { end: s.end + 0.5 })}>+0.5</button>
            </div>
          </div>
        </div>
      ))}
      <button className="btn sm" onClick={() => {
        const last = clip.segments[clip.segments.length - 1];
        const start = Math.min(last.end + 1, dur - 1);
        setSegs([...clip.segments, { start: round3(start), end: round3(Math.min(start + 10, dur)) }]);
      }}><Plus size={13} /> Добавить фрагмент</button>
      <div className="faint small" style={{ marginTop: 6 }}>Итого: {formatDuration(segmentsDuration(clip.segments))}. Исходные тайминги сохраняются, их можно вернуть.</div>

      <div className="hr" />
      <div className="section-title">Вертикальный кадр 9:16</div>
      <Seg<CropMode>
        value={clip.crop.mode}
        onChange={setMode}
        options={[{ value: "center", label: "По центру" }, { value: "manual", label: "Вручную" }, { value: "fit_blur", label: "Целиком + фон" }]}
      />
      <div className="faint small" style={{ margin: "8px 0" }}>
        {clip.crop.mode === "fit_blur" ? "Видео целиком, сверху и снизу — размытый фон." : "Перетащите изображение в превью или используйте ползунки."}
      </div>
      {clip.crop.mode !== "fit_blur" && (
        <div className="col">
          <label className="field">Горизонталь
            <input type="range" min={0} max={1} step={0.001} value={clip.crop.x} onChange={(e) => update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode: "manual", x: Number(e.target.value) } }), { coalesce: `cx-${clip.id}` })} />
          </label>
          <label className="field">Масштаб · {clip.crop.zoom.toFixed(2)}×
            <input type="range" min={1} max={3} step={0.01} value={clip.crop.zoom} onChange={(e) => update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode: "manual", zoom: Number(e.target.value) } }), { coalesce: `cz-${clip.id}` })} />
          </label>
          {clip.crop.zoom > 1 && (
            <label className="field">Вертикаль
              <input type="range" min={0} max={1} step={0.001} value={clip.crop.y} onChange={(e) => update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode: "manual", y: Number(e.target.value) } }), { coalesce: `cy-${clip.id}` })} />
            </label>
          )}
        </div>
      )}

      <div className="hr" />
      <AiTexts clip={clip} />

      <div className="hr" />
      <button className="btn primary" style={{ width: "100%" }} onClick={() => useUi.getState().go("export")}><Upload size={14} /> К экспорту</button>
    </div>
  );
}

const HOOK_LABEL: Record<string, string> = { provocative: "Провокация", question: "Вопрос", fact: "Факт", quote: "Цитата" };

function CopyItem({ text, label }: { text: string; label?: string }) {
  return (
    <div className="ai-item">
      {label && <span className="badge" style={{ flex: "0 0 auto" }}>{label}</span>}
      <span className="grow">{text}</span>
      <button className="btn icon sm ghost" title="Скопировать" onClick={() => { void navigator.clipboard.writeText(text); toast("Скопировано", "success"); }}><Copy size={12} /></button>
    </div>
  );
}

function AiTexts({ clip }: { clip: Clip }) {
  const project = useProject((s) => s.project)!;
  const jobs = useJobs((s) => s.jobs);
  const job = Object.values(jobs).filter((j) => j.refId === clip.id && j.kind === "texts").sort((a, b) => b.createdAt - a.createdAt)[0];
  const busy = job && ["queued", "running", "paused"].includes(job.status);
  const hasTranscript = useTranscripts((s) => s.byMedia[clip.mediaId] != null);
  useEffect2(() => { void useTranscripts.getState().load(project.id, clip.mediaId); void useModels.getState().refresh(); }, [clip.mediaId]); // eslint-disable-line
  const t = clip.texts;
  return (
    <div>
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="section-title" style={{ margin: 0 }}>AI-тексты</span>
        <div className="grow" />
        <button className="btn sm" disabled={!!busy || !hasTranscript || !!missingModels("llm")} onClick={() => startClipTexts(clip)}>
          <Sparkles size={12} /> {t ? "Заново" : "Сгенерировать"}
        </button>
      </div>
      {!hasTranscript && <div className="faint small">Нужен транскрипт: распознайте речь в разделе «AI-анализ».</div>}
      {busy && job && (
        <div className="col" style={{ gap: 4 }}>
          <div className="row small faint"><span className="grow">{job.message}</span><JobControls job={job} /></div>
          <ProgressBar value={job.progress} indeterminate />
        </div>
      )}
      {clip.highlight && (
        <div className="small" style={{ marginBottom: 8 }}><span className="faint">AI выбрал этот момент: </span>{clip.highlight.reason}</div>
      )}
      {t && (
        <div className="col" style={{ gap: 10 }}>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Заголовки</div><div className="ai-list">{t.titles.map((x, i) => <CopyItem key={i} text={x} />)}</div></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Описание</div><CopyItem text={t.description} /></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Хештеги</div><CopyItem text={t.hashtags.join(" ")} /></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Хуки для начала ролика</div><div className="ai-list">{t.hooks.map((h, i) => <CopyItem key={i} label={HOOK_LABEL[h.type] ?? h.type} text={h.text} />)}</div>
            <div className="faint small" style={{ marginTop: 4 }}>Добавление хука текстом на видео появится вместе с субтитрами (этап 4). Исходная речь не меняется.</div></div>
        </div>
      )}
    </div>
  );
}
