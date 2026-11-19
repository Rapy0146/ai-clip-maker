import { useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, Mic, Play, Trash2, Plus, RotateCcw, Search, Film, Download, ChevronDown, ChevronUp, Wand2, Magnet } from "lucide-react";
import { fileUrl } from "../lib/api";
import { playablePath } from "../lib/importer";
import { useProject, activeMedia, makeClip, round3 } from "../store/project";
import { useJobs } from "../store/jobs";
import { useUi } from "../store/ui";
import { toast } from "../store/ui";
import {
  useModels, useTranscripts, startTranscribe, startHighlights, startSearch, missingModels, whisperModelId, llmModelId,
  LANGUAGES, CATEGORY_LABEL, DURATION_PRESETS, snapToSentence, clipText,
} from "../lib/ai";
import { formatTime, formatDuration } from "../lib/time";
import { VideoPlayer, type PlayerHandle } from "../components/VideoPlayer";
import { Check, ProgressBar, Seg, TimeInput } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import type { Clip, Highlight, MediaItem } from "../lib/types";
import { makeSubtitles, startVision } from "../lib/clipfx";

const ACTIVE = ["queued", "running", "paused"];

export function AnalysisPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const media = activeMedia(project);
  const player = useRef<PlayerHandle>(null);
  const transcript = useTranscripts((s) => (media ? s.byMedia[media.id] : undefined));
  const [sort, setSort] = useState<"score" | "time">("score");
  const models = useModels((s) => s.list);

  useEffect(() => { void useModels.getState().refresh(); }, []);
  useEffect(() => { if (media) void useTranscripts.getState().load(project.id, media.id); }, [media?.id]); // eslint-disable-line

  if (!media) {
    return (
      <div className="page"><div className="card empty"><Film size={30} /><h3>Нет видео</h3><div>Добавьте видео в разделе «Импорт».</div>
        <button className="btn primary" onClick={() => useUi.getState().go("import")}>К импорту</button></div></div>
    );
  }

  const hs = project.analysis[media.id]?.highlights ?? [];
  const sorted = [...hs].sort((a, b) => (sort === "score" ? b.score - a.score : a.start - b.start));
  const selected = hs.filter((h) => h.selected);
  const setH = (id: string, patch: Partial<Highlight>, coalesce?: string) =>
    update((p) => ({ ...p, analysis: { ...p.analysis, [media.id]: { ...p.analysis[media.id], highlights: p.analysis[media.id].highlights.map((h) => (h.id === id ? { ...h, ...patch } : h)) } } }), coalesce ? { coalesce } : undefined);

  const toClips = (list: Highlight[]) => {
    if (!list.length) return;
    // Automatic vertical framing (smart camera) + subtitles from the transcript.
    const clips: Clip[] = list.map((h) => {
      const c: Clip = {
        ...makeClip(media.id, [{ start: h.start, end: h.end }], h.clipTitle || h.title, "ai"),
        highlight: { id: h.id, description: h.description, reason: h.reason, score: h.score, category: h.category },
      };
      c.crop = { ...c.crop, mode: "smart" };
      c.subtitles = makeSubtitles(c) ?? undefined;
      return c;
    });
    update((p) => ({ ...p, clips: [...p.clips, ...clips], activeClipId: clips[0].id }));
    clips.forEach((c) => startVision(c));
    toast(`${clips.length === 1 ? "Клип создан" : `Создано клипов: ${clips.length}`}: умный кадр и субтитры добавлены автоматически`, "success");
  };

  return (
    <div className="page fill">
      <div className="split" style={{ gridTemplateColumns: "minmax(0,1fr) 380px" }}>
        <div className="left" style={{ overflow: "auto" }}>
          <div className="row">
            <h1 style={{ margin: 0, fontSize: 19 }}>AI-анализ</h1>
            {project.media.length > 1 && (
              <select className="select" value={media.id} onChange={(e) => update((p) => ({ ...p, activeMediaId: e.target.value }), { silent: true })}>
                {project.media.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
              </select>
            )}
          </div>
          <VideoPlayer
            ref={player}
            src={fileUrl(playablePath(media))}
            duration={media.info.duration}
            ranges={hs.map((h) => ({ id: h.id, start: h.start, end: h.end, selected: h.selected }))}
            className="fixed"
            emptyText="Видео готовится к просмотру"
          />
          <div className="row">
            <span className="section-title" style={{ margin: 0 }}>Хайлайты ({hs.length})</span>
            {hs.length > 0 && (
              <>
                <Check on={selected.length === hs.length} onChange={(v) => update((p) => ({ ...p, analysis: { ...p.analysis, [media.id]: { ...p.analysis[media.id], highlights: hs.map((h) => ({ ...h, selected: v })) } } }), { silent: true })} title="Выбрать все" />
                <Seg value={sort} onChange={setSort} options={[{ value: "score", label: "По оценке" }, { value: "time", label: "По времени" }]} />
              </>
            )}
            <div className="grow" />
            {selected.length > 0 && (
              <button className="btn primary sm" onClick={() => toClips(selected)}><Plus size={13} /> Создать клипы ({selected.length})</button>
            )}
          </div>
          {hs.length === 0 ? (
            <div className="card empty" style={{ padding: 28 }}>
              <Sparkles size={26} />
              <div>Нажмите «Найти хайлайты» справа — AI послушает видео и предложит интересные моменты.</div>
            </div>
          ) : (
            <div className="col" style={{ gap: 8 }}>
              {sorted.map((h) => (
                <HighlightCard key={h.id} h={h} media={media} onPlay={() => player.current?.playSegments([{ start: h.start, end: h.end }])} onChange={setH}
                  onDelete={() => update((p) => ({ ...p, analysis: { ...p.analysis, [media.id]: { ...p.analysis[media.id], highlights: hs.filter((x) => x.id !== h.id) } } }))}
                  onClip={() => toClips([h])} words={transcript?.words} />
              ))}
            </div>
          )}
        </div>
        <div className="right">
          <TranscribeCard media={media} hasTranscript={!!transcript} words={transcript?.words.length ?? 0} lang={transcript?.language} />
          <div className="hr" />
          <HighlightsCard media={media} hasTranscript={!!transcript} modelsReady={!!models} />
          <div className="hr" />
          <SearchCard media={media} hasTranscript={!!transcript} />
        </div>
      </div>
    </div>
  );
}

function JobProgress({ refId, kinds }: { refId: string; kinds: string[] }) {
  const jobs = useJobs((s) => s.jobs);
  const j = Object.values(jobs).filter((x) => x.refId === refId && kinds.includes(x.kind) && ACTIVE.includes(x.status)).sort((a, b) => b.createdAt - a.createdAt)[0];
  if (!j) return null;
  return (
    <div className="col" style={{ gap: 4, marginTop: 10 }}>
      <div className="row small"><span className="grow ellipsis faint">{j.status === "queued" ? "В очереди…" : j.status === "paused" ? "Пауза" : j.message}</span><JobControls job={j} /></div>
      <ProgressBar value={j.progress} indeterminate={j.status === "running" && j.progress < 0.01} />
    </div>
  );
}

function ModelHint({ kind }: { kind: "whisper" | "llm" }) {
  const list = useModels((s) => s.list);
  if (!list) return null;
  const m = missingModels(kind);
  if (!m) return null;
  return (
    <div className="small" style={{ marginTop: 8, color: "var(--yellow)" }}>
      Нужна модель «{m.name}» ({(m.size / 1e9).toFixed(1)} ГБ).{" "}
      <button className="btn sm" onClick={() => useUi.getState().go("settings")}><Download size={12} /> Загрузить в Настройках</button>
    </div>
  );
}

function TranscribeCard({ media, hasTranscript, words, lang }: { media: MediaItem; hasTranscript: boolean; words: number; lang?: string }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const jobs = useJobs((s) => s.jobs);
  const busy = Object.values(jobs).some((j) => j.refId === media.id && j.kind === "transcribe" && ACTIVE.includes(j.status));
  const language = project.highlightPrefs.language;
  const modelName = useModels((s) => s.list?.find((m) => m.id === whisperModelId())?.name);
  return (
    <div>
      <div className="section-title row"><Mic size={13} /> Распознавание речи</div>
      <label className="field">Язык видео
        <select className="select" value={language} onChange={(e) => update((p) => ({ ...p, highlightPrefs: { ...p.highlightPrefs, language: e.target.value } }))}>
          {LANGUAGES.map((l) => <option key={l.value} value={l.value}>{l.label}</option>)}
        </select>
      </label>
      <div className="row" style={{ marginTop: 10 }}>
        {hasTranscript ? (
          <span className="badge green">Готово · {words} слов{lang ? ` · ${lang.toUpperCase()}` : ""}</span>
        ) : (
          <span className="faint small">Модель: {modelName ?? "…"}</span>
        )}
        <div className="grow" />
        {hasTranscript && <button className="btn sm ghost" onClick={() => useUi.getState().go("transcript")}>Открыть текст</button>}
        <button className="btn sm" disabled={busy || !!missingModels("whisper")} onClick={() => startTranscribe(media, language)}>
          {hasTranscript ? <><RotateCcw size={12} /> Заново</> : <><Mic size={12} /> Распознать</>}
        </button>
      </div>
      <ModelHint kind="whisper" />
      <JobProgress refId={media.id} kinds={["transcribe"]} />
    </div>
  );
}

function HighlightsCard({ media, hasTranscript }: { media: MediaItem; hasTranscript: boolean; modelsReady: boolean }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const prefs = project.highlightPrefs;
  const jobs = useJobs((s) => s.jobs);
  const busy = Object.values(jobs).some((j) => j.refId === media.id && ["transcribe", "highlights"].includes(j.kind) && ACTIVE.includes(j.status));
  const set = (patch: Partial<typeof prefs>) => update((p) => ({ ...p, highlightPrefs: { ...p.highlightPrefs, ...patch } }));
  const llmName = useModels((s) => s.list?.find((m) => m.id === llmModelId())?.name);
  return (
    <div>
      <div className="section-title row"><Sparkles size={13} /> Поиск хайлайтов</div>
      <label className="field">Длительность роликов
        <div className="seg" style={{ display: "flex" }}>
          {DURATION_PRESETS.map((d) => (
            <button key={d.id} style={{ flex: 1, padding: "0 4px" }} className={prefs.preset === d.id ? "active" : ""}
              onClick={() => set(d.id === "custom" ? { preset: "custom" } : { preset: d.id, minDuration: d.min, maxDuration: d.max })}>{d.label}</button>
          ))}
        </div>
      </label>
      {prefs.preset === "custom" && (
        <div className="row" style={{ marginTop: 8 }}>
          <label className="field grow">От, с<input className="input" type="number" min={5} max={600} value={prefs.minDuration} onChange={(e) => set({ minDuration: Math.max(5, Number(e.target.value) || 5) })} /></label>
          <label className="field grow">До, с<input className="input" type="number" min={5} max={600} value={prefs.maxDuration} onChange={(e) => set({ maxDuration: Math.max(prefs.minDuration + 2, Number(e.target.value) || 10) })} /></label>
        </div>
      )}
      <label className="field" style={{ marginTop: 10 }}>Сколько найти · {prefs.count}
        <input type="range" min={1} max={30} value={prefs.count} onChange={(e) => set({ count: Number(e.target.value) })} />
      </label>
      <button className="btn primary" style={{ width: "100%", marginTop: 12 }} disabled={busy || !!missingModels("llm")} onClick={() => startHighlights(media)}>
        <Sparkles size={14} /> Найти хайлайты
      </button>
      <div className="faint small" style={{ marginTop: 6 }}>
        {hasTranscript ? `AI-модель: ${llmName ?? "…"}.` : "Сначала будет распознана речь, затем AI найдёт моменты."} Границы роликов ставятся по концам предложений.
      </div>
      <ModelHint kind="llm" />
      <JobProgress refId={media.id} kinds={["highlights"]} />
    </div>
  );
}

function SearchCard({ media, hasTranscript }: { media: MediaItem; hasTranscript: boolean }) {
  const [q, setQ] = useState("");
  const jobs = useJobs((s) => s.jobs);
  const busy = Object.values(jobs).some((j) => j.refId === media.id && j.kind === "search" && ACTIVE.includes(j.status));
  return (
    <div>
      <div className="section-title row"><Wand2 size={13} /> Найти момент по описанию</div>
      <textarea className="textarea" style={{ width: "100%", minHeight: 80, fontFamily: "var(--font)", fontSize: 13 }} value={q} onChange={(e) => setQ(e.target.value)}
        placeholder="Например: найди момент, где человек рассказывает про свой первый заработок, примерно после 20-й минуты. Сделай ролик на 45 секунд." />
      <button className="btn" style={{ width: "100%", marginTop: 8 }} disabled={busy || !q.trim() || !hasTranscript || !!missingModels("llm")} onClick={() => startSearch(media, q.trim())}>
        <Search size={14} /> Найти
      </button>
      {!hasTranscript && <div className="faint small" style={{ marginTop: 6 }}>Доступно после распознавания речи.</div>}
      <JobProgress refId={media.id} kinds={["search"]} />
    </div>
  );
}

function HighlightCard({ h, media, onPlay, onChange, onDelete, onClip, words }: {
  h: Highlight; media: MediaItem; words?: { t: string; s: number; e: number; p: number }[];
  onPlay: () => void; onChange: (id: string, patch: Partial<Highlight>, coalesce?: string) => void; onDelete: () => void; onClip: () => void;
}) {
  const [open, setOpen] = useState(false);
  const color = h.score >= 75 ? "green" : h.score >= 50 ? "yellow" : "";
  const changed = h.aiStart != null && (Math.abs(h.start - h.aiStart) > 0.01 || Math.abs(h.end - (h.aiEnd ?? h.end)) > 0.01);
  const preview = useMemo(() => (words && open ? clipText(words, { segments: [{ start: h.start, end: h.end }] }) : ""), [words, open, h.start, h.end]);
  const setT = (patch: Partial<Highlight>) => {
    const s = patch.start ?? h.start, e = patch.end ?? h.end;
    if (e - s < 1) return;
    onChange(h.id, { start: round3(Math.max(0, s)), end: round3(Math.min(media.info.duration, e)) });
  };
  return (
    <div className="card" style={{ padding: 12, borderColor: h.selected ? "rgba(255,90,78,.45)" : undefined }}>
      <div className="row" style={{ alignItems: "flex-start" }}>
        <Check on={!!h.selected} onChange={(v) => onChange(h.id, { selected: v })} />
        <div className="grow" style={{ minWidth: 0 }}>
          <div className="row wrap">
            <span className={`badge ${color}`} title="Оценка привлекательности">{h.score}</span>
            <b className="ellipsis" style={{ maxWidth: "100%" }}>{h.title}</b>
            <span className="badge">{CATEGORY_LABEL[h.category] ?? h.category}</span>
          </div>
          <div className="faint small mono" style={{ marginTop: 3 }}>{formatTime(h.start)} – {formatTime(h.end)} · {formatDuration(h.end - h.start)}</div>
          <div className="small" style={{ marginTop: 4 }}>{h.description}</div>
          {h.query && <div className="faint small" style={{ marginTop: 2 }}>Запрос: «{h.query}»</div>}
        </div>
        <div className="row">
          <button className="btn icon sm ghost" title="Прослушать" onClick={onPlay}><Play size={13} /></button>
          <button className="btn icon sm ghost" title={open ? "Свернуть" : "Подробнее и границы"} onClick={() => setOpen(!open)}>{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</button>
          <button className="btn icon sm ghost danger" title="Удалить" onClick={onDelete}><Trash2 size={13} /></button>
          <button className="btn sm" onClick={onClip}><Plus size={12} /> Клип</button>
        </div>
      </div>
      {open && (
        <div style={{ marginTop: 10, paddingLeft: 26 }}>
          <div className="small"><span className="faint">Почему выбран: </span>{h.reason}</div>
          <div className="small" style={{ marginTop: 4 }}><span className="faint">Заголовок ролика: </span>{h.clipTitle}</div>
          <div className="row" style={{ marginTop: 10 }}>
            <TimeInput value={h.start} max={media.info.duration} onChange={(v) => setT({ start: v })} />
            <TimeInput value={h.end} max={media.info.duration} onChange={(v) => setT({ end: v })} />
            {words && (
              <button className="btn sm ghost" title="Притянуть границы к ближайшим предложениям" onClick={() => setT({ start: snapToSentence(words, h.start, "start"), end: snapToSentence(words, h.end, "end") })}>
                <Magnet size={12} /> К предложениям
              </button>
            )}
            {changed && <button className="btn sm ghost" title="Вернуть границы AI" onClick={() => setT({ start: h.aiStart!, end: h.aiEnd! })}><RotateCcw size={12} /></button>}
          </div>
          {preview && <div className="small faint" style={{ marginTop: 8, maxHeight: 120, overflow: "auto", userSelect: "text", WebkitUserSelect: "text" }}>{preview}</div>}
        </div>
      )}
    </div>
  );
}
