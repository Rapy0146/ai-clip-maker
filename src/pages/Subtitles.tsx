import { useEffect, useRef, useState } from "react";
import { Captions, RefreshCw, Save, Star, Trash2, Copy } from "lucide-react";
import { useTranscripts } from "../lib/ai";
import { makeSubtitles, loadStyleLibrary, saveStyleToLibrary } from "../lib/clipfx";
import { FONTS, PRESETS, fontById } from "../lib/subtitles";
import { useProject, patchClip, round3 } from "../store/project";
import { useUi, toast } from "../store/ui";
import { ClipPreview } from "../components/ClipPreview";
import { Check, Modal, Seg, TimeInput } from "../components/ui";
import { ClipList, NoClips, useActiveClip } from "./Editor";
import type { Clip, SubtitleStyle, SubWord } from "../lib/types";

export function SubtitlesPage() {
  const project = useProject((s) => s.project)!;
  const { clip, media } = useActiveClip();
  const seek = useRef<((t: number) => void) | null>(null);
  const [time, setTime] = useState(0);
  const hasTranscript = useTranscripts((s) => (clip ? s.byMedia[clip.mediaId] != null : false));
  useEffect(() => { if (clip) void useTranscripts.getState().load(project.id, clip.mediaId); }, [clip?.mediaId]); // eslint-disable-line

  if (!clip || !media) return <NoClips />;
  return (
    <div className="page fill">
      <div className="editor" style={{ gridTemplateColumns: "230px minmax(0,1fr) 360px" }}>
        <ClipList current={clip} />
        <ClipPreview key={clip.id} clip={clip} media={media} onTime={setTime} seekRef={seek} />
        <div className="inspector">
          {!clip.subtitles ? (
            <div className="empty" style={{ padding: 20 }}>
              <Captions size={28} />
              <h3>Субтитров пока нет</h3>
              {hasTranscript ? (
                <button className="btn primary" onClick={() => {
                  const s = makeSubtitles(clip);
                  if (s) useProject.getState().update((p) => patchClip(p, clip.id, { subtitles: s }));
                }}>Создать субтитры</button>
              ) : (
                <>
                  <div>Сначала распознайте речь в этом видео.</div>
                  <button className="btn" onClick={() => useUi.getState().go("analysis")}>К AI-анализу</button>
                </>
              )}
            </div>
          ) : (
            <SubtitleInspector clip={clip} time={time} seek={(t) => seek.current?.(t)} hasTranscript={hasTranscript} />
          )}
        </div>
      </div>
    </div>
  );
}

function SubtitleInspector({ clip, time, seek, hasTranscript }: { clip: Clip; time: number; seek: (t: number) => void; hasTranscript: boolean }) {
  const update = useProject((s) => s.update);
  const subs = clip.subtitles!;
  const st = subs.style;
  const [tab, setTab] = useState<"style" | "words">("style");
  const [library, setLibrary] = useState<{ id: string; name: string; style: SubtitleStyle }[]>([]);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => { void loadStyleLibrary().then(setLibrary); }, []);

  const setSubs = (patch: Partial<typeof subs>, key?: string) => update((p) => patchClip(p, clip.id, (c) => ({ subtitles: { ...c.subtitles!, ...patch } })), key ? { coalesce: key } : undefined);
  const setStyle = (patch: Partial<SubtitleStyle>, key?: string) => setSubs({ style: { ...st, ...patch }, presetId: "custom" }, key);

  const applyToAll = () => {
    update((p) => ({
      ...p,
      clips: p.clips.map((c) => {
        if (c.id === clip.id) return c;
        const s = c.subtitles ?? makeSubtitles(c);
        return s ? { ...c, subtitles: { ...s, enabled: true, style: { ...st }, presetId: subs.presetId } } : c;
      }),
    }));
    toast("Стиль применён ко всем клипам (у клипов без транскрипта субтитры не созданы)", "success");
  };

  return (
    <div>
      <div className="row" style={{ marginBottom: 10 }}>
        <Check on={subs.enabled} onChange={(v) => setSubs({ enabled: v })} />
        <b>Субтитры в ролике</b>
        <div className="grow" />
        <Seg value={tab} onChange={setTab} options={[{ value: "style", label: "Стиль" }, { value: "words", label: "Текст" }]} />
      </div>

      {tab === "style" ? (
        <>
          <div className="section-title">Готовые стили</div>
          <div className="style-grid">
            {PRESETS.map((p) => (
              <PresetCard key={p.id} name={p.name} style={p.style} active={subs.presetId === p.id} onClick={() => setSubs({ presetId: p.id, style: { ...p.style } })} />
            ))}
          </div>
          {library.length > 0 && (
            <>
              <div className="section-title" style={{ marginTop: 12 }}>Мои стили</div>
              <div className="style-grid">
                {library.map((p) => (
                  <PresetCard key={p.id} name={p.name} style={p.style} active={false} onClick={() => setSubs({ presetId: p.id, style: { ...p.style } })} />
                ))}
              </div>
            </>
          )}
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn sm" onClick={() => setSaving(true)}><Save size={12} /> Сохранить стиль</button>
            <button className="btn sm" onClick={applyToAll}><Copy size={12} /> Ко всем клипам</button>
          </div>

          <div className="hr" />
          <StyleControls st={st} setStyle={setStyle} clipId={clip.id} />
        </>
      ) : (
        <WordsEditor clip={clip} time={time} seek={seek} hasTranscript={hasTranscript} />
      )}

      {saving && (
        <Modal onClose={() => setSaving(false)}>
          <h2>Сохранить стиль</h2>
          <p className="muted">Стиль будет доступен во всех проектах.</p>
          <input className="input" style={{ width: "100%" }} autoFocus placeholder="Название стиля" value={name} onChange={(e) => setName(e.target.value)} />
          <div className="actions">
            <button className="btn" onClick={() => setSaving(false)}>Отмена</button>
            <button className="btn primary" disabled={!name.trim()} onClick={async () => { setLibrary(await saveStyleToLibrary(name.trim(), st)); setSaving(false); setName(""); toast("Стиль сохранён", "success"); }}>Сохранить</button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function PresetCard({ name, style, active, onClick }: { name: string; style: SubtitleStyle; active: boolean; onClick: () => void }) {
  const f = fontById(style.font);
  const sample = style.uppercase ? "ТАК ВЫГЛЯДИТ" : "Так выглядит";
  return (
    <div className={`style-card ${active ? "active" : ""}`} onClick={onClick}>
      <span style={{
        fontFamily: `"${f.family}"`, fontWeight: f.bold ? 700 : 400, fontSize: 15, color: style.color,
        WebkitTextStroke: style.outline && !style.box ? `${Math.min(2, style.outline / 3)}px ${style.outlineColor}` : undefined,
        background: style.box ? hexA(style.boxColor, style.boxOpacity) : undefined, padding: style.box ? "1px 5px" : undefined,
        textShadow: style.shadow ? `0 2px 3px ${style.shadowColor}` : undefined,
      }}>
        {sample.split(" ")[0]} <span style={{ color: style.highlightMode === "none" ? style.color : style.highlightMode === "keywords" ? style.keywordColor : style.highlightColor }}>{sample.split(" ")[1]}</span>
      </span>
      <span className="lbl">{name}</span>
    </div>
  );
}

const hexA = (hex: string, a: number) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

function Color({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <input type="color" className="color-input" value={value} onChange={(e) => onChange(e.target.value.toUpperCase())} />;
}

function StyleControls({ st, setStyle, clipId }: { st: SubtitleStyle; setStyle: (p: Partial<SubtitleStyle>, key?: string) => void; clipId: string }) {
  const k = (n: string) => `${n}-${clipId}`;
  return (
    <div className="col" style={{ gap: 10 }}>
      <label className="field">Шрифт
        <select className="select" value={st.font} onChange={(e) => setStyle({ font: e.target.value })}>
          {FONTS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
        </select>
      </label>
      <div className="row">
        <label className="field grow">Размер · {st.size}<input type="range" min={36} max={140} value={st.size} onChange={(e) => setStyle({ size: Number(e.target.value) }, k("size"))} /></label>
        <label className="field">Цвет<Color value={st.color} onChange={(v) => setStyle({ color: v }, k("color"))} /></label>
      </div>
      <label className="field">Выделение
        <select className="select" value={st.highlightMode} onChange={(e) => setStyle({ highlightMode: e.target.value as SubtitleStyle["highlightMode"] })}>
          <option value="none">Без выделения</option>
          <option value="color">Цветом текущее слово</option>
          <option value="karaoke">Караоке (заливка по мере речи)</option>
          <option value="box">Плашкой текущее слово</option>
          <option value="keywords">Ключевые слова цветом</option>
        </select>
      </label>
      <div className="row">
        {st.highlightMode !== "none" && st.highlightMode !== "keywords" && <label className="field">Цвет выделения<Color value={st.highlightColor} onChange={(v) => setStyle({ highlightColor: v }, k("hc"))} /></label>}
        {st.highlightMode === "keywords" && <label className="field">Цвет ключевых слов<Color value={st.keywordColor} onChange={(v) => setStyle({ keywordColor: v }, k("kc"))} /></label>}
        <label className="field row" style={{ marginTop: 18 }}><Check on={st.uppercase} onChange={(v) => setStyle({ uppercase: v })} /> ЗАГЛАВНЫЕ</label>
      </div>
      <div className="row">
        <label className="field grow">Обводка · {st.outline}<input type="range" min={0} max={12} value={st.outline} disabled={st.box} onChange={(e) => setStyle({ outline: Number(e.target.value) }, k("ol"))} /></label>
        <label className="field">Цвет<Color value={st.outlineColor} onChange={(v) => setStyle({ outlineColor: v }, k("olc"))} /></label>
      </div>
      <div className="row">
        <label className="field grow">Тень · {st.shadow}<input type="range" min={0} max={12} value={st.shadow} disabled={st.box} onChange={(e) => setStyle({ shadow: Number(e.target.value) }, k("sh"))} /></label>
        <label className="field">Цвет<Color value={st.shadowColor} onChange={(v) => setStyle({ shadowColor: v }, k("shc"))} /></label>
      </div>
      <div className="row">
        <label className="field row" style={{ marginTop: 18 }}><Check on={st.box} onChange={(v) => setStyle({ box: v })} /> Плашка</label>
        {st.box && <>
          <label className="field">Цвет<Color value={st.boxColor} onChange={(v) => setStyle({ boxColor: v }, k("bc"))} /></label>
          <label className="field grow">Прозрачность · {Math.round(st.boxOpacity * 100)}%<input type="range" min={0.1} max={1} step={0.05} value={st.boxOpacity} onChange={(e) => setStyle({ boxOpacity: Number(e.target.value) }, k("bo"))} /></label>
        </>}
      </div>
      <label className="field">Положение по высоте · {Math.round(st.position * 100)}%
        <input type="range" min={0.08} max={0.92} step={0.01} value={st.position} onChange={(e) => setStyle({ position: Number(e.target.value) }, k("pos"))} />
      </label>
      <div className="row">
        <label className="field grow">Слов в строке · {st.maxWordsPerLine}<input type="range" min={1} max={8} value={st.maxWordsPerLine} onChange={(e) => setStyle({ maxWordsPerLine: Number(e.target.value) }, k("wpl"))} /></label>
        <label className="field grow">Строк · {st.maxLines}<input type="range" min={1} max={3} value={st.maxLines} onChange={(e) => setStyle({ maxLines: Number(e.target.value) }, k("ml"))} /></label>
      </div>
      <label className="field">Межстрочное расстояние · {st.lineSpacing}
        <input type="range" min={-20} max={60} value={st.lineSpacing} onChange={(e) => setStyle({ lineSpacing: Number(e.target.value) }, k("ls"))} />
      </label>
      <div className="row">
        <label className="field grow">Анимация
          <select className="select" value={st.animation} onChange={(e) => setStyle({ animation: e.target.value as SubtitleStyle["animation"] })}>
            <option value="none">Нет</option>
            <option value="fade">Плавное появление</option>
            <option value="pop">«Поп» слова</option>
            <option value="bounce">Пружина</option>
          </select>
        </label>
        <label className="field grow">Появление
          <select className="select" value={st.reveal} onChange={(e) => setStyle({ reveal: e.target.value as SubtitleStyle["reveal"] })}>
            <option value="page">Фразой</option>
            <option value="word">По одному слову</option>
          </select>
        </label>
      </div>
      <label className="field">Скорость анимации · {st.revealMs} мс
        <input type="range" min={40} max={400} step={10} value={st.revealMs} onChange={(e) => setStyle({ revealMs: Number(e.target.value) }, k("rm"))} />
      </label>
    </div>
  );
}

function WordsEditor({ clip, time, seek, hasTranscript }: { clip: Clip; time: number; seek: (t: number) => void; hasTranscript: boolean }) {
  const update = useProject((s) => s.update);
  const subs = clip.subtitles!;
  const words = subs.words;
  const list = useRef<HTMLDivElement>(null);
  const cur = words.findIndex((w) => time >= w.s && time < w.e + 0.05);
  useEffect(() => {
    if (cur >= 0) list.current?.querySelector(`[data-i="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);

  const setWords = (ws: SubWord[], key?: string) => update((p) => patchClip(p, clip.id, (c) => ({ subtitles: { ...c.subtitles!, words: ws, edited: true } })), key ? { coalesce: key } : undefined);
  const setWord = (i: number, patch: Partial<SubWord>, key?: string) => setWords(words.map((w, j) => (j === i ? { ...w, ...patch } : w)), key);

  return (
    <div>
      <div className="row" style={{ marginBottom: 8 }}>
        <span className="faint small grow">{words.length} слов{subs.edited ? " · исправлено вручную" : ""}. ★ — ключевое слово.</span>
        {hasTranscript && (
          <button className="btn sm ghost" title="Заново взять текст из транскрипта (ручные правки будут потеряны)" onClick={() => {
            const s = makeSubtitles(clip, subs.style, subs.presetId);
            if (s) update((p) => patchClip(p, clip.id, { subtitles: { ...s, enabled: subs.enabled } }));
          }}><RefreshCw size={12} /> Из транскрипта</button>
        )}
      </div>
      <div className="word-list" ref={list}>
        {words.map((w, i) => (
          <div key={i} data-i={i} className={`word-row ${i === cur ? "cur" : ""}`} onFocus={() => seek(w.s)}>
            <input className="input" value={w.t} onChange={(e) => setWord(i, { t: e.target.value }, `wt-${clip.id}-${i}`)} />
            <TimeInput value={w.s} max={w.e} onChange={(v) => setWord(i, { s: round3(v) })} />
            <TimeInput value={w.e} min={w.s} onChange={(v) => setWord(i, { e: round3(v) })} />
            <div className="row" style={{ gap: 0 }}>
              <button className={`btn icon sm ghost`} title="Ключевое слово" onClick={() => setWord(i, { k: !w.k })}><Star size={12} fill={w.k ? "currentColor" : "none"} color={w.k ? "var(--yellow)" : undefined} /></button>
            </div>
          </div>
        ))}
      </div>
      <div className="row" style={{ marginTop: 8 }}>
        <span className="faint small grow">Правка слова не требует повторного распознавания — ролик просто экспортируется заново.</span>
        {cur >= 0 && <button className="btn sm ghost danger" title="Удалить текущее слово" onClick={() => setWords(words.filter((_, j) => j !== cur))}><Trash2 size={12} /></button>}
      </div>
    </div>
  );
}
