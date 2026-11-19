import { useEffect } from "react";
import { RotateCcw, Plus, Trash2, Clapperboard, Upload, Sparkles, Copy, ScanFace, RefreshCw, Type } from "lucide-react";
import { startClipTexts, useTranscripts, missingModels, useModels } from "../lib/ai";
import { setCropMode, recomputeCamera, startVision, useVision, isAnalysisStale, syncSubtitleWords, newOverlay } from "../lib/clipfx";
import { useJobs } from "../store/jobs";
import { useProject, patchClip, mediaById, round3 } from "../store/project";
import { useUi, toast } from "../store/ui";
import { clamp } from "../lib/crop";
import { formatDuration, segmentsDuration } from "../lib/time";
import { ClipPreview } from "../components/ClipPreview";
import { ProgressBar, TimeInput } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import type { Clip, CropMode, MediaItem, Segment } from "../lib/types";

export function ClipList({ current }: { current: Clip }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  return (
    <div className="list">
      <div className="section-title" style={{ padding: "0 4px" }}>Клипы</div>
      {project.clips.map((c) => (
        <div key={c.id} className={`clip-row ${c.id === current.id ? "active" : ""}`} style={{ gridTemplateColumns: "1fr" }}
          onClick={() => update((p) => ({ ...p, activeClipId: c.id }), { silent: true })}>
          <div style={{ minWidth: 0 }}>
            <div className="t ellipsis">{c.title}</div>
            <div className="ranges">{formatDuration(segmentsDuration(c.segments))}{c.subtitles?.enabled ? " · субтитры" : ""}{c.lastExport ? " · экспортирован" : ""}</div>
          </div>
        </div>
      ))}
    </div>
  );
}

export function useActiveClip(): { clip?: Clip; media?: MediaItem } {
  const project = useProject((s) => s.project)!;
  const clip = project.clips.find((c) => c.id === project.activeClipId) ?? project.clips[0];
  return { clip, media: clip ? mediaById(project, clip.mediaId) : undefined };
}

export function NoClips() {
  return (
    <div className="page"><div className="card empty"><Clapperboard size={30} /><h3>Нет клипов</h3>
      <div>Создайте клипы в разделе «Клипы» или из хайлайтов в «AI-анализ».</div>
      <button className="btn primary" onClick={() => useUi.getState().go("clips")}>К клипам</button></div></div>
  );
}

export function EditorPage() {
  const update = useProject((s) => s.update);
  const { clip, media } = useActiveClip();
  if (!clip || !media) return <NoClips />;
  return (
    <div className="page fill">
      <div className="editor">
        <ClipList current={clip} />
        <ClipPreview key={clip.id} clip={clip} media={media} dragMode="crop"
          onCropMove={(x, y) => update((p) => patchClip(p, clip.id, { crop: { ...clip.crop, mode: "manual", x: round3(x), y: round3(y) } }), { coalesce: `drag-${clip.id}` })} />
        <Inspector clip={clip} media={media} />
      </div>
    </div>
  );
}

const MODES: { value: CropMode; label: string; hint: string }[] = [
  { value: "smart", label: "Умный", hint: "AI сам выбирает: за говорящим, за лицом или за главным объектом." },
  { value: "speaker", label: "Говорящий", hint: "Камера переключается на того, кто сейчас говорит (по движению губ)." },
  { value: "face", label: "Лицо", hint: "Камера плавно следует за выбранным человеком." },
  { value: "split", label: "Двое", hint: "Два человека друг над другом — верх и низ кадра." },
  { value: "center", label: "Центр", hint: "Обычное центральное кадрирование." },
  { value: "manual", label: "Вручную", hint: "Перетащите изображение в превью или используйте ползунки." },
  { value: "fit_blur", label: "Целиком", hint: "Видео целиком, сверху и снизу — размытый фон." },
];

function Inspector({ clip, media }: { clip: Clip; media: MediaItem }) {
  const update = useProject((s) => s.update);
  const dur = media.info.duration;
  const setSegs = (segs: Segment[], key?: string) =>
    update((p) => patchClip(p, clip.id, (c) => ({ segments: segs, subtitles: syncSubtitleWords({ ...c, segments: segs }) })), key ? { coalesce: key } : undefined);
  const changed = JSON.stringify(clip.segments) !== JSON.stringify(clip.originalSegments);

  const setSeg = (i: number, patch: Partial<Segment>) => {
    const segs = clip.segments.map((s, j) => (j === i ? { ...s, ...patch } : s));
    const s = segs[i];
    if (s.end - s.start < 0.2) return;
    setSegs(segs.map((x) => ({ start: round3(clamp(x.start, 0, dur)), end: round3(clamp(x.end, 0, dur)) })));
  };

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
      <CameraSection clip={clip} />

      <div className="hr" />
      <AiTexts clip={clip} />

      <div className="hr" />
      <button className="btn primary" style={{ width: "100%" }} onClick={() => useUi.getState().go("export")}><Upload size={14} /> К экспорту</button>
    </div>
  );
}

function CameraSection({ clip }: { clip: Clip }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const jobs = useJobs((s) => s.jobs);
  const job = Object.values(jobs).filter((j) => j.refId === clip.id && j.kind === "vision").sort((a, b) => b.createdAt - a.createdAt)[0];
  const busy = job && ["queued", "running", "paused"].includes(job.status);
  const result = useVision((s) => s.results[clip.id]);
  const tracking = ["smart", "face", "speaker", "split"].includes(clip.crop.mode);
  const stale = isAnalysisStale(clip);

  // Restore tracking info (person list) when the page opens.
  useEffect(() => {
    if (tracking && !result && !stale) void useVision.getState().load(project.id, clip.id).then((d) => d && recomputeCamera(clip.id));
  }, [clip.id]); // eslint-disable-line

  const setCrop = (patch: Partial<Clip["crop"]>, key?: string, recompute = false) => {
    update((p) => patchClip(p, clip.id, (c) => ({ crop: { ...c.crop, ...patch } })), key ? { coalesce: key } : undefined);
    if (recompute) setTimeout(() => recomputeCamera(clip.id), 0);
  };
  const mode = MODES.find((m) => m.value === clip.crop.mode) ?? MODES[4];

  return (
    <div>
      <div className="section-title row"><ScanFace size={13} /> Вертикальный кадр 9:16</div>
      <div className="seg" style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)" }}>
        {MODES.map((m) => (
          <button key={m.value} className={clip.crop.mode === m.value ? "active" : ""} onClick={() => void setCropMode(clip, m.value)}>{m.label}</button>
        ))}
      </div>
      <div className="faint small" style={{ margin: "8px 0" }}>{mode.hint}</div>
      {busy && job && (
        <div className="col" style={{ gap: 4, marginBottom: 8 }}>
          <div className="row small faint"><span className="grow">{job.status === "queued" ? "В очереди…" : job.message}</span><JobControls job={job} /></div>
          <ProgressBar value={job.progress} />
        </div>
      )}
      {tracking && stale && !busy && (
        <div className="small" style={{ color: "var(--yellow)", marginBottom: 8 }}>
          Границы клипа изменились после анализа. <button className="btn sm" onClick={() => startVision(clip)}><RefreshCw size={12} /> Пересчитать</button>
        </div>
      )}
      {tracking && result && !busy && (
        <div className="col" style={{ gap: 8 }}>
          <div className="faint small">Найдено людей: {result.tracks.length}{clip.crop.mode === "smart" && result.usedMode !== "smart" ? ` · режим: ${result.usedMode === "speaker" ? "за говорящим" : "за лицом"}` : ""}</div>
          {clip.crop.mode === "face" && result.tracks.length > 1 && (
            <label className="field">За кем следить
              <div className="row wrap">
                {result.tracks.map((t) => (
                  <button key={t.id} className={`btn sm ${(clip.crop.trackId ?? result.tracks[0].id) === t.id ? "on" : ""}`} onClick={() => setCrop({ trackId: t.id }, undefined, true)}>
                    Человек {t.id} · {t.cx < 0.4 ? "слева" : t.cx > 0.6 ? "справа" : "в центре"}
                  </button>
                ))}
              </div>
            </label>
          )}
          {clip.crop.mode !== "split" && (
            <label className="field">Плавность движения · {Math.round((clip.crop.smoothness ?? 0.5) * 100)}%
              <input type="range" min={0} max={1} step={0.05} value={clip.crop.smoothness ?? 0.5}
                onChange={(e) => setCrop({ smoothness: Number(e.target.value) }, `sm-${clip.id}`)} onMouseUp={() => recomputeCamera(clip.id)} onTouchEnd={() => recomputeCamera(clip.id)} />
            </label>
          )}
          {clip.crop.mode === "split" && clip.crop.split && (
            <label className="field">Приближение лиц · {clip.crop.split.zoom.toFixed(2)}×
              <input type="range" min={1} max={2.5} step={0.05} value={clip.crop.split.zoom} onChange={(e) => setCrop({ split: { ...clip.crop.split!, zoom: Number(e.target.value) } }, `sz-${clip.id}`)} />
            </label>
          )}
          <button className="btn sm ghost" onClick={() => startVision(clip)}><RefreshCw size={12} /> Проанализировать заново</button>
        </div>
      )}
      {!tracking && clip.crop.mode !== "fit_blur" && (
        <div className="col">
          <label className="field">Горизонталь
            <input type="range" min={0} max={1} step={0.001} value={clip.crop.x} onChange={(e) => setCrop({ mode: "manual", x: Number(e.target.value) }, `cx-${clip.id}`)} />
          </label>
          <label className="field">Масштаб · {clip.crop.zoom.toFixed(2)}×
            <input type="range" min={1} max={3} step={0.01} value={clip.crop.zoom} onChange={(e) => setCrop({ mode: "manual", zoom: Number(e.target.value) }, `cz-${clip.id}`)} />
          </label>
          {clip.crop.zoom > 1 && (
            <label className="field">Вертикаль
              <input type="range" min={0} max={1} step={0.001} value={clip.crop.y} onChange={(e) => setCrop({ mode: "manual", y: Number(e.target.value) }, `cy-${clip.id}`)} />
            </label>
          )}
        </div>
      )}
    </div>
  );
}

const HOOK_LABEL: Record<string, string> = { provocative: "Провокация", question: "Вопрос", fact: "Факт", quote: "Цитата" };

function CopyItem({ text, label, onAdd }: { text: string; label?: string; onAdd?: () => void }) {
  return (
    <div className="ai-item">
      {label && <span className="badge" style={{ flex: "0 0 auto" }}>{label}</span>}
      <span className="grow">{text}</span>
      {onAdd && <button className="btn icon sm ghost" title="Добавить на видео в начало ролика" onClick={onAdd}><Type size={12} /></button>}
      <button className="btn icon sm ghost" title="Скопировать" onClick={() => { void navigator.clipboard.writeText(text); toast("Скопировано", "success"); }}><Copy size={12} /></button>
    </div>
  );
}

function AiTexts({ clip }: { clip: Clip }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const jobs = useJobs((s) => s.jobs);
  const job = Object.values(jobs).filter((j) => j.refId === clip.id && j.kind === "texts").sort((a, b) => b.createdAt - a.createdAt)[0];
  const busy = job && ["queued", "running", "paused"].includes(job.status);
  const hasTranscript = useTranscripts((s) => s.byMedia[clip.mediaId] != null);
  useEffect(() => { void useTranscripts.getState().load(project.id, clip.mediaId); void useModels.getState().refresh(); }, [clip.mediaId]); // eslint-disable-line
  const t = clip.texts;
  const addHook = (text: string) => {
    const o = newOverlay("text", { name: "Хук", text, y: 0.16, start: 0, end: Math.min(3.5, segmentsDuration(clip.segments)), fontSize: 70, bg: true, bgColor: "#000000", bgOpacity: 0.55, animation: "pop" });
    update((p) => patchClip(p, clip.id, (c) => ({ overlays: [...(c.overlays ?? []), o] })));
    toast("Хук добавлен текстом на первые секунды ролика (раздел «Брендинг» — настроить). Речь не изменена.", "success");
  };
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
      {clip.highlight && <div className="small" style={{ marginBottom: 8 }}><span className="faint">AI выбрал этот момент: </span>{clip.highlight.reason}</div>}
      {t && (
        <div className="col" style={{ gap: 10 }}>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Заголовки</div><div className="ai-list">{t.titles.map((x, i) => <CopyItem key={i} text={x} />)}</div></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Описание</div><CopyItem text={t.description} /></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Хештеги</div><CopyItem text={t.hashtags.join(" ")} /></div>
          <div><div className="faint small" style={{ marginBottom: 4 }}>Хуки для начала ролика</div>
            <div className="ai-list">{t.hooks.map((h, i) => <CopyItem key={i} label={HOOK_LABEL[h.type] ?? h.type} text={h.text} onAdd={() => addHook(h.text)} />)}</div>
            <div className="faint small" style={{ marginTop: 4 }}>Кнопка «T» добавляет хук текстом поверх видео в первые секунды. Исходная речь не меняется.</div></div>
        </div>
      )}
    </div>
  );
}
