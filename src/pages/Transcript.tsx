import { useEffect, useMemo, useRef, useState } from "react";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { FileText, Search, Download, Mic } from "lucide-react";
import { api, errorText, fileUrl } from "../lib/api";
import { playablePath } from "../lib/importer";
import { useProject, activeMedia } from "../store/project";
import { useUi, toast } from "../store/ui";
import { useTranscripts, sentences, toSrt, toVtt, toTxt } from "../lib/ai";
import { formatTime } from "../lib/time";
import { VideoPlayer, type PlayerHandle } from "../components/VideoPlayer";
import type { Transcript } from "../lib/types";

export function TranscriptPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const media = activeMedia(project);
  const t = useTranscripts((s) => (media ? s.byMedia[media.id] : undefined));
  const player = useRef<PlayerHandle>(null);
  const [time, setTime] = useState(0);
  const [q, setQ] = useState("");
  const [hit, setHit] = useState(0);
  const [editing, setEditing] = useState<number | null>(null);

  useEffect(() => { if (media) void useTranscripts.getState().load(project.id, media.id); }, [media?.id]); // eslint-disable-line

  const words = t?.words ?? [];
  const paras = useMemo(() => {
    // Paragraph = sentences until a pause > 2 s or ~600 chars.
    const ss = sentences(words);
    const out: { s: number; w0: number; w1: number }[] = [];
    let chars = 0;
    for (const s of ss) {
      const prev = out[out.length - 1];
      const len = words.slice(s.w0, s.w1).reduce((a, w) => a + w.t.length + 1, 0);
      if (!prev || s.s - words[prev.w1 - 1].e > 2 || chars + len > 600) {
        out.push({ s: s.s, w0: s.w0, w1: s.w1 });
        chars = len;
      } else {
        prev.w1 = s.w1;
        chars += len;
      }
    }
    return out;
  }, [words]);

  const matches = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (needle.length < 2) return [] as number[];
    const res: number[] = [];
    const parts = needle.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      if (parts.every((p, k) => words[i + k]?.t.toLowerCase().includes(p))) res.push(i);
    }
    return res;
  }, [q, words]);
  const matchSet = useMemo(() => {
    const n = q.trim().split(/\s+/).length;
    return new Set(matches.flatMap((i) => Array.from({ length: n }, (_, k) => i + k)));
  }, [matches, q]);

  useEffect(() => {
    if (!matches.length) return;
    const i = matches[Math.min(hit, matches.length - 1)];
    document.getElementById(`w${i}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [hit, matches]);

  if (!media) return <div className="page"><div className="card empty">Нет видео</div></div>;
  if (t === undefined) return <div className="page"><div className="row muted"><div className="spinner" /> Загрузка…</div></div>;
  if (t === null) {
    return (
      <div className="page"><div className="card empty"><Mic size={30} /><h3>Речь ещё не распознана</h3>
        <div>Распознайте речь в разделе «AI-анализ».</div>
        <button className="btn primary" onClick={() => useUi.getState().go("analysis")}>К AI-анализу</button></div></div>
    );
  }

  const current = words.findIndex((w) => time >= w.s && time < w.e + 0.05);

  const saveWord = (i: number, text: string) => {
    setEditing(null);
    const v = text.trim();
    if (!v || v === words[i].t) return;
    const next: Transcript = { ...t, edited: true, words: words.map((w, k) => (k === i ? { ...w, t: v } : w)) };
    useTranscripts.getState().set(next);
    api.transcriptSave(project.id, next).catch((e) => toast(errorText(e), "error"));
  };

  const exportAs = async (fmt: "txt" | "srt" | "vtt") => {
    const path = await saveDialog({ title: "Экспорт транскрипта", defaultPath: `${media.title}.${fmt}`, filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }] });
    if (!path) return;
    const content = fmt === "srt" ? toSrt(words) : fmt === "vtt" ? toVtt(words) : toTxt(words);
    try {
      await api.saveTextFile(path, content);
      toast(`Сохранено: ${path.split("/").pop()}`, "success");
    } catch (e) {
      toast(errorText(e), "error");
    }
  };

  return (
    <div className="page fill">
      <div className="split" style={{ gridTemplateColumns: "minmax(0,1fr) 420px" }}>
        <div className="left" style={{ overflow: "auto" }}>
          <div className="row">
            <h1 style={{ margin: 0, fontSize: 19 }}><FileText size={18} style={{ verticalAlign: -3 }} /> Транскрипт</h1>
            {project.media.length > 1 && (
              <select className="select" value={media.id} onChange={(e) => update((p) => ({ ...p, activeMediaId: e.target.value }), { silent: true })}>
                {project.media.map((m) => <option key={m.id} value={m.id}>{m.title}</option>)}
              </select>
            )}
            <span className="faint small">{words.length} слов · {t.language.toUpperCase()}{t.edited ? " · исправлен вручную" : ""}</span>
          </div>
          <div className="row" style={{ position: "sticky", top: -18, zIndex: 2, background: "var(--bg)", padding: "8px 0" }}>
            <div className="row grow" style={{ position: "relative" }}>
              <Search size={14} style={{ position: "absolute", left: 9, color: "var(--text-3)" }} />
              <input className="input grow" style={{ paddingLeft: 28 }} placeholder="Поиск по тексту…" value={q} onChange={(e) => { setQ(e.target.value); setHit(0); }}
                onKeyDown={(e) => { if (e.key === "Enter" && matches.length) setHit((hit + (e.shiftKey ? matches.length - 1 : 1)) % matches.length); }} />
            </div>
            {q.trim().length >= 2 && <span className="faint small" style={{ minWidth: 70 }}>{matches.length ? `${Math.min(hit, matches.length - 1) + 1} из ${matches.length}` : "нет"}</span>}
          </div>
          <div className="card pad transcript" style={{ lineHeight: 1.85, fontSize: 14.5 }}>
            {paras.map((p, pi) => (
              <p key={pi} style={{ margin: "0 0 14px" }}>
                <span className="mono faint" style={{ fontSize: 11, marginRight: 8, cursor: "pointer" }} onClick={() => player.current?.seek(p.s)}>{formatTime(p.s, 0)}</span>
                {words.slice(p.w0, p.w1).map((w, k) => {
                  const i = p.w0 + k;
                  if (editing === i) {
                    return <input key={i} autoFocus className="input" defaultValue={w.t} style={{ height: 24, width: Math.max(60, w.t.length * 10) }}
                      onBlur={(e) => saveWord(i, e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") saveWord(i, (e.target as HTMLInputElement).value); if (e.key === "Escape") setEditing(null); e.stopPropagation(); }} />;
                  }
                  const cls = [i === current ? "w-cur" : "", matchSet.has(i) ? "w-hit" : "", w.p < 0.4 ? "w-low" : ""].join(" ");
                  return (
                    <span key={i} id={`w${i}`} className={`w ${cls}`} title={`${formatTime(w.s, 2)} · уверенность ${Math.round(w.p * 100)}%`}
                      onClick={() => player.current?.seek(w.s)} onDoubleClick={() => setEditing(i)}>{w.t} </span>
                  );
                })}
              </p>
            ))}
          </div>
        </div>
        <div className="right">
          <VideoPlayer ref={player} className="fixed" src={fileUrl(playablePath(media))} duration={media.info.duration} onTime={setTime} emptyText="Видео готовится" />
          <div className="faint small" style={{ margin: "10px 0" }}>Клик по слову — перейти к нему в видео. Двойной клик — исправить слово. Слова, в которых модель не уверена, подчёркнуты.</div>
          <div className="hr" />
          <div className="section-title row"><Download size={13} /> Экспорт текста</div>
          <div className="row">
            <button className="btn" onClick={() => exportAs("txt")}>TXT</button>
            <button className="btn" onClick={() => exportAs("srt")}>SRT</button>
            <button className="btn" onClick={() => exportAs("vtt")}>VTT</button>
          </div>
        </div>
      </div>
    </div>
  );
}
