import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Play, Trash2, Copy, Pencil, ListPlus, Merge, ArrowRightToLine, ArrowLeftToLine, Film } from "lucide-react";
import { fileUrl } from "../lib/api";
import { playablePath } from "../lib/importer";
import { useProject, activeMedia, makeClip, nextClipTitle, patchClip, uid } from "../store/project";
import { useUi, toast } from "../store/ui";
import { formatTime, formatDuration, parseTimingList, segmentsDuration } from "../lib/time";
import { VideoPlayer, type PlayerHandle } from "../components/VideoPlayer";
import { Check, Seg } from "../components/ui";
import type { Clip } from "../lib/types";

export function ClipsPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const media = activeMedia(project);
  const player = useRef<PlayerHandle>(null);
  const [inP, setIn] = useState<number | null>(null);
  const [outP, setOut] = useState<number | null>(null);

  const clips = project.clips.filter((c) => c.mediaId === media?.id);
  const ranges = useMemo(
    () => clips.flatMap((c) => c.segments.map((s) => ({ ...s, id: c.id, selected: c.id === project.activeClipId }))),
    [clips, project.activeClipId],
  );

  const addFromInOut = () => {
    if (!media) return;
    if (inP == null || outP == null || outP <= inP) {
      toast("Отметьте начало (I) и конец (O) фрагмента", "info");
      return;
    }
    const clip = makeClip(media.id, [{ start: inP, end: outP }], nextClipTitle(project), "manual");
    update((p) => ({ ...p, clips: [...p.clips, clip], activeClipId: clip.id }));
    setIn(null);
    setOut(null);
  };

  // Keyboard: space, I, O, ←/→, Enter
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.metaKey) return;
      const p = player.current;
      if (!p) return;
      const k = e.key.toLowerCase();
      if (e.code === "Space") { e.preventDefault(); p.toggle(); }
      else if (k === "i" || k === "ш") setIn(p.currentTime());
      else if (k === "o" || k === "щ") setOut(p.currentTime());
      else if (e.key === "ArrowLeft") { e.preventDefault(); p.seek(p.currentTime() - (e.shiftKey ? 5 : 1)); }
      else if (e.key === "ArrowRight") { e.preventDefault(); p.seek(p.currentTime() + (e.shiftKey ? 5 : 1)); }
      else if (e.key === "Enter") addFromInOut();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  if (!media) {
    return (
      <div className="page"><div className="card empty"><Film size={30} /><h3>Нет видео</h3><div>Сначала добавьте видео в разделе «Импорт».</div>
        <button className="btn primary" onClick={() => useUi.getState().go("import")}>Перейти к импорту</button></div></div>
    );
  }

  return (
    <div className="page fill">
      <div className="split">
        <div className="left">
          <div className="row">
            <h1 style={{ margin: 0, fontSize: 19 }}>Клипы</h1>
            {project.media.length > 1 && (
              <select className="select" value={media.id} onChange={(e) => update((p) => ({ ...p, activeMediaId: e.target.value }), { silent: true })}>
                {project.media.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
              </select>
            )}
            <div className="grow" />
            <span className="faint small"><span className="kbd">Пробел</span> воспр. · <span className="kbd">I</span> начало · <span className="kbd">O</span> конец · <span className="kbd">Enter</span> добавить</span>
          </div>
          <VideoPlayer
            ref={player}
            src={fileUrl(playablePath(media))}
            duration={media.info.duration}
            ranges={ranges}
            inPoint={inP}
            outPoint={outP}
            className="grow"
            emptyText="Видео готовится к просмотру (см. «Задачи»)"
            extraControls={
              <>
                <button className="btn sm" title="Начало фрагмента (I)" onClick={() => setIn(player.current?.currentTime() ?? 0)}><ArrowRightToLine size={13} /> {inP != null ? formatTime(inP) : "Начало"}</button>
                <button className="btn sm" title="Конец фрагмента (O)" onClick={() => setOut(player.current?.currentTime() ?? 0)}><ArrowLeftToLine size={13} /> {outP != null ? formatTime(outP) : "Конец"}</button>
                {inP != null && outP != null && outP > inP && <span className="faint small">{formatDuration(outP - inP)}</span>}
                <button className="btn sm primary" onClick={addFromInOut} disabled={inP == null || outP == null || outP <= inP}><Plus size={13} /> Добавить клип</button>
              </>
            }
          />
        </div>
        <div className="right">
          <TimingsBox mediaId={media.id} duration={media.info.duration} />
          <div className="hr" />
          <ClipList clips={clips} onPreview={(c) => player.current?.playSegments(c.segments)} />
        </div>
      </div>
    </div>
  );
}

function TimingsBox({ mediaId, duration }: { mediaId: string; duration: number }) {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<"separate" | "merge">("separate");
  const parsed = useMemo(() => parseTimingList(text, duration), [text, duration]);

  const create = () => {
    const { segments } = parsed;
    if (!segments.length) return;
    useProject.getState().update((p) => {
      let n = p.clips.length;
      const newClips: Clip[] =
        mode === "merge"
          ? [makeClip(mediaId, segments, `Клип ${++n}`, "timings")]
          : segments.map((s) => makeClip(mediaId, [s], `Клип ${++n}`, "timings"));
      return { ...p, clips: [...p.clips, ...newClips], activeClipId: newClips[0].id };
    });
    toast(mode === "merge" ? "Создан 1 клип из нескольких фрагментов" : `Создано клипов: ${segments.length}`, "success");
    setText("");
  };

  return (
    <div>
      <div className="section-title row"><ListPlus size={13} /> Список таймингов</div>
      <textarea
        className="textarea"
        style={{ width: "100%", minHeight: 96 }}
        placeholder={"00:12:35 — 00:13:42\n00:25:10 — 00:26:05\n48:20 - 49:30"}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      {parsed.errors.map((er) => (
        <div key={er.line} className="small" style={{ color: "var(--red)" }}>Строка {er.line}: {er.reason}</div>
      ))}
      <div className="row" style={{ marginTop: 8 }}>
        <Seg value={mode} onChange={setMode} options={[{ value: "separate", label: "Отдельные ролики" }, { value: "merge", label: "Один ролик" }]} />
        <div className="grow" />
        <button className="btn primary sm" disabled={!parsed.segments.length} onClick={create}>
          Создать{parsed.segments.length ? ` (${parsed.segments.length})` : ""}
        </button>
      </div>
    </div>
  );
}

function ClipList({ clips, onPreview }: { clips: Clip[]; onPreview: (c: Clip) => void }) {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const selected = clips.filter((c) => c.selected);
  const allSel = clips.length > 0 && selected.length === clips.length;

  const merge = () => {
    if (selected.length < 2) return;
    const segs = selected.flatMap((c) => c.segments);
    const clip = makeClip(selected[0].mediaId, segs, `${selected[0].title} + ещё ${selected.length - 1}`, "manual");
    update((p) => ({ ...p, clips: [...p.clips.map((c) => ({ ...c, selected: false })), clip], activeClipId: clip.id }));
    toast("Создан объединённый клип. Исходные клипы сохранены.", "success");
  };

  return (
    <div>
      <div className="row" style={{ marginBottom: 8 }}>
        <Check on={allSel} onChange={(v) => update((p) => ({ ...p, clips: p.clips.map((c) => (clips.some((x) => x.id === c.id) ? { ...c, selected: v } : c)) }))} title="Выбрать все" />
        <span className="section-title" style={{ margin: 0 }}>Клипы ({clips.length})</span>
        <div className="grow" />
        {selected.length >= 2 && <button className="btn sm" onClick={merge} title="Объединить выбранные в один ролик"><Merge size={13} /> Объединить</button>}
        {selected.length > 0 && (
          <button className="btn sm danger" onClick={() => update((p) => ({ ...p, clips: p.clips.filter((c) => !selected.some((s) => s.id === c.id)) }))}>
            <Trash2 size={13} /> {selected.length}
          </button>
        )}
      </div>
      {clips.length === 0 && <div className="faint small" style={{ padding: "8px 2px" }}>Отметьте фрагмент на таймлайне или вставьте тайминги выше.</div>}
      {clips.map((c) => (
        <div
          key={c.id}
          className={`clip-row ${c.id === project.activeClipId ? "active" : ""}`}
          onClick={() => update((p) => ({ ...p, activeClipId: c.id }), { silent: true })}
          onDoubleClick={() => { update((p) => ({ ...p, activeClipId: c.id }), { silent: true }); useUi.getState().go("editor"); }}
        >
          <Check on={c.selected} onChange={(v) => update((p) => patchClip(p, c.id, { selected: v }), { silent: true })} />
          <div style={{ minWidth: 0 }}>
            <div className="t ellipsis">{c.source === "ai" && <span className="badge accent" style={{ marginRight: 6 }} title={c.highlight?.reason}>AI {c.highlight?.score}</span>}{c.title}</div>
            <div className="ranges ellipsis">
              {c.segments.map((s) => `${formatTime(s.start)}–${formatTime(s.end)}`).join(" + ")} · {formatDuration(segmentsDuration(c.segments))}
            </div>
          </div>
          <div className="acts" onClick={(e) => e.stopPropagation()}>
            <button className="btn icon sm ghost" title="Просмотр" onClick={() => onPreview(c)}><Play size={13} /></button>
            <button className="btn icon sm ghost" title="Редактировать" onClick={() => { update((p) => ({ ...p, activeClipId: c.id }), { silent: true }); useUi.getState().go("editor"); }}><Pencil size={13} /></button>
            <button className="btn icon sm ghost" title="Дублировать" onClick={() => update((p) => ({ ...p, clips: [...p.clips, { ...c, id: uid(), title: `${c.title} (копия)`, createdAt: Date.now() }] }))}><Copy size={13} /></button>
            <button className="btn icon sm ghost danger" title="Удалить" onClick={() => update((p) => ({ ...p, clips: p.clips.filter((x) => x.id !== c.id) }))}><Trash2 size={13} /></button>
          </div>
        </div>
      ))}
    </div>
  );
}
