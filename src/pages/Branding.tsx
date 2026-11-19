import { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { ImagePlus, Type, MousePointerClick, Trash2, Copy, Wand2, Save, LayoutTemplate, Layers } from "lucide-react";
import { api, errorText, fileUrl } from "../lib/api";
import { newOverlay, aiPlaceOverlay, loadTemplates, saveTemplate, applyTemplate, type BrandTemplate } from "../lib/clipfx";
import { missingModels, useModels } from "../lib/ai";
import { FONTS } from "../lib/subtitles";
import { segmentsDuration, formatTime } from "../lib/time";
import { useProject, patchClip, round3, uid } from "../store/project";
import { useJobs } from "../store/jobs";
import { toast } from "../store/ui";
import { ClipPreview } from "../components/ClipPreview";
import { Check, Modal, ProgressBar, Seg, TimeInput } from "../components/ui";
import { JobControls } from "../components/JobsPanel";
import { ClipList, NoClips, useActiveClip } from "./Editor";
import type { Clip, Overlay } from "../lib/types";

const POSITIONS: { label: string; x: number; y: number }[] = [
  { label: "↖", x: 0.18, y: 0.08 }, { label: "↑", x: 0.5, y: 0.08 }, { label: "↗", x: 0.82, y: 0.08 },
  { label: "←", x: 0.2, y: 0.5 }, { label: "•", x: 0.5, y: 0.5 }, { label: "→", x: 0.8, y: 0.5 },
  { label: "↙", x: 0.2, y: 0.86 }, { label: "↓", x: 0.5, y: 0.86 }, { label: "↘", x: 0.8, y: 0.86 },
];

export function BrandingPage() {
  const project = useProject((s) => s.project)!;
  const update = useProject((s) => s.update);
  const { clip, media } = useActiveClip();
  const [sel, setSel] = useState<string | null>(null);
  useEffect(() => { void useModels.getState().refresh(); }, []);
  if (!clip || !media) return <NoClips />;
  const overlays = clip.overlays ?? [];
  const selected = overlays.find((o) => o.id === sel) ?? null;
  const setOverlays = (fn: (list: Overlay[]) => Overlay[], key?: string) =>
    update((p) => patchClip(p, clip.id, (c) => ({ overlays: fn(c.overlays ?? []) })), key ? { coalesce: key } : undefined);

  const addImage = async () => {
    const f = await openDialog({ title: "Баннер, логотип или водяной знак", filters: [{ name: "Изображения", extensions: ["png", "jpg", "jpeg", "webp", "svg", "heic"] }] });
    if (typeof f !== "string") return;
    try {
      const r = await api.brandingImport(project.id, f);
      const o = newOverlay("image", { name: r.name, src: r.path, srcW: r.w, srcH: r.h, width: r.w / r.h > 2.5 ? 0.8 : 0.3 });
      setOverlays((l) => [...l, o]);
      setSel(o.id);
    } catch (e) {
      toast(errorText(e), "error");
    }
  };
  const add = (kind: "text" | "cta") => {
    const o = newOverlay(kind);
    setOverlays((l) => [...l, o]);
    setSel(o.id);
  };

  return (
    <div className="page fill">
      <div className="editor" style={{ gridTemplateColumns: "230px minmax(0,1fr) 360px" }}>
        <ClipList current={clip} />
        <ClipPreview key={clip.id} clip={clip} media={media} dragMode="overlay" selectedOverlay={sel} onSelectOverlay={setSel}
          onMoveOverlay={(id, x, y) => setOverlays((l) => l.map((o) => (o.id === id ? { ...o, x: round3(x), y: round3(y) } : o)), `mv-${id}`)} />
        <div className="inspector">
          <div className="section-title row"><Layers size={13} /> Элементы клипа</div>
          <div className="row wrap" style={{ marginBottom: 10 }}>
            <button className="btn sm" onClick={addImage}><ImagePlus size={13} /> Изображение</button>
            <button className="btn sm" onClick={() => add("text")}><Type size={13} /> Текст</button>
            <button className="btn sm" onClick={() => add("cta")}><MousePointerClick size={13} /> Кнопка CTA</button>
          </div>
          <div className="col" style={{ gap: 4 }}>
            {overlays.length === 0 && <div className="faint small">Добавьте баннер, логотип, водяной знак, надпись или кнопку призыва к действию. Элементы можно перетаскивать прямо в превью.</div>}
            {overlays.map((o) => (
              <div key={o.id} className={`ov-row ${sel === o.id ? "sel" : ""}`} onClick={() => setSel(o.id)}>
                {o.kind === "image" ? <img src={fileUrl(o.src)} alt="" /> : o.kind === "cta" ? <MousePointerClick size={16} /> : <Type size={16} />}
                <div className="grow ellipsis small">{o.kind === "image" ? o.name : o.text}</div>
                <span className="faint small mono">{formatTime(o.start, 0)}–{o.end == null ? "конец" : formatTime(o.end, 0)}</span>
                <button className="btn icon sm ghost" title="Дублировать" onClick={(e) => { e.stopPropagation(); setOverlays((l) => [...l, { ...o, id: uid(), y: Math.min(0.95, o.y + 0.05) }]); }}><Copy size={12} /></button>
                <button className="btn icon sm ghost danger" title="Удалить" onClick={(e) => { e.stopPropagation(); setOverlays((l) => l.filter((x) => x.id !== o.id)); if (sel === o.id) setSel(null); }}><Trash2 size={12} /></button>
              </div>
            ))}
          </div>
          {selected && (
            <>
              <div className="hr" />
              <OverlayEditor clip={clip} o={selected} set={(patch, key) => setOverlays((l) => l.map((x) => (x.id === selected.id ? { ...x, ...patch } : x)), key)} />
            </>
          )}
          <div className="hr" />
          <Templates clip={clip} />
        </div>
      </div>
    </div>
  );
}

function OverlayEditor({ clip, o, set }: { clip: Clip; o: Overlay; set: (p: Partial<Overlay>, key?: string) => void }) {
  const dur = segmentsDuration(clip.segments);
  const [cmd, setCmd] = useState("");
  const jobs = useJobs((s) => s.jobs);
  const job = Object.values(jobs).filter((j) => j.refId === clip.id && j.kind === "overlay").sort((a, b) => b.createdAt - a.createdAt)[0];
  const busy = job && ["queued", "running", "paused"].includes(job.status);
  const k = (n: string) => `${n}-${o.id}`;
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="section-title row" style={{ margin: 0 }}><Wand2 size={13} /> Сказать AI, куда поставить</div>
      <textarea className="textarea" style={{ minHeight: 56, fontFamily: "var(--font)", fontSize: 13 }} value={cmd} onChange={(e) => setCmd(e.target.value)}
        placeholder={o.kind === "image" ? "Например: добавь этот баннер в правый верхний угол на протяжении всего ролика" : "Например: покажи внизу видео с 5-й по 12-ю секунду"} />
      <button className="btn sm" disabled={!cmd.trim() || !!busy || !!missingModels("llm")} onClick={() => void aiPlaceOverlay(clip, o, cmd.trim())}><Wand2 size={12} /> Применить</button>
      {busy && job && (
        <div className="col" style={{ gap: 4 }}>
          <div className="row small faint"><span className="grow">{job.message}</span><JobControls job={job} /></div>
          <ProgressBar value={job.progress} indeterminate />
        </div>
      )}

      <div className="hr" style={{ margin: "4px 0" }} />
      {o.kind !== "image" && (
        <>
          <label className="field">Текст<input className="input" value={o.text ?? ""} onChange={(e) => set({ text: e.target.value }, k("text"))} /></label>
          <div className="row">
            <label className="field grow">Шрифт
              <select className="select" value={o.font} onChange={(e) => set({ font: e.target.value })}>{FONTS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}</select>
            </label>
            <label className="field">Цвет<input type="color" className="color-input" value={o.color ?? "#FFFFFF"} onChange={(e) => set({ color: e.target.value }, k("c"))} /></label>
          </div>
          <label className="field">Размер · {o.fontSize}<input type="range" min={24} max={140} value={o.fontSize ?? 64} onChange={(e) => set({ fontSize: Number(e.target.value) }, k("fs"))} /></label>
          <div className="row">
            <label className="field row" style={{ marginTop: 18 }}><Check on={!!o.bg} onChange={(v) => set({ bg: v })} /> Фон</label>
            {o.bg && <label className="field">Цвет фона<input type="color" className="color-input" value={o.bgColor ?? "#FF5A4E"} onChange={(e) => set({ bgColor: e.target.value }, k("bg"))} /></label>}
            <label className="field row" style={{ marginTop: 18 }}><Check on={!!o.uppercase} onChange={(v) => set({ uppercase: v })} /> ЗАГЛАВНЫЕ</label>
          </div>
        </>
      )}
      <label className="field">Положение
        <div className="pos-grid">{POSITIONS.map((p) => <button key={p.label} className="btn sm" onClick={() => set({ x: p.x, y: p.y })}>{p.label}</button>)}</div>
      </label>
      {o.kind === "image" && <label className="field">Размер · {Math.round(o.width * 100)}% ширины<input type="range" min={0.05} max={1} step={0.01} value={o.width} onChange={(e) => set({ width: Number(e.target.value) }, k("w"))} /></label>}
      <label className="field">Непрозрачность · {Math.round(o.opacity * 100)}%<input type="range" min={0.05} max={1} step={0.05} value={o.opacity} onChange={(e) => set({ opacity: Number(e.target.value) }, k("op"))} /></label>
      <div className="row">
        <label className="field grow">Появление<TimeInput value={o.start} max={dur} onChange={(v) => set({ start: v })} /></label>
        <label className="field grow">Исчезновение
          {o.end == null ? <button className="btn" onClick={() => set({ end: dur })}>до конца ролика</button> : <TimeInput value={o.end} min={o.start} max={dur} onChange={(v) => set({ end: v })} />}
        </label>
        {o.end != null && <button className="btn sm ghost" style={{ marginTop: 18 }} title="До конца ролика" onClick={() => set({ end: null })}>∞</button>}
      </div>
      <label className="field">Анимация
        <Seg value={o.animation} onChange={(v) => set({ animation: v })} options={[{ value: "none", label: "Нет" }, { value: "fade", label: "Плавно" }, { value: "slide", label: "Снизу" }, { value: "pop", label: "Поп" }]} />
      </label>
      {o.animation !== "none" && (
        <div className="row">
          <label className="field grow">Появление · {o.fadeIn.toFixed(1)} с<input type="range" min={0} max={2} step={0.1} value={o.fadeIn} onChange={(e) => set({ fadeIn: Number(e.target.value) }, k("fi"))} /></label>
          <label className="field grow">Исчезание · {o.fadeOut.toFixed(1)} с<input type="range" min={0} max={2} step={0.1} value={o.fadeOut} onChange={(e) => set({ fadeOut: Number(e.target.value) }, k("fo"))} /></label>
        </div>
      )}
    </div>
  );
}

function Templates({ clip }: { clip: Clip }) {
  const project = useProject((s) => s.project)!;
  const [list, setList] = useState<BrandTemplate[]>([]);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  useEffect(() => { void loadTemplates().then(setList); }, []);
  return (
    <div>
      <div className="section-title row"><LayoutTemplate size={13} /> Рекламные шаблоны</div>
      <div className="col" style={{ gap: 4 }}>
        {list.length === 0 && <div className="faint small">Сохраните набор элементов как шаблон, чтобы добавлять его в другие ролики одним кликом.</div>}
        {list.map((t) => (
          <div key={t.id} className="ov-row">
            <div className="grow ellipsis small">{t.name} <span className="faint">· {t.overlays.length} эл.</span></div>
            <button className="btn sm" onClick={() => { applyTemplate([clip.id], t); toast("Шаблон добавлен к клипу", "success"); }}>К клипу</button>
            <button className="btn sm" onClick={() => { applyTemplate(project.clips.map((c) => c.id), t); toast("Шаблон добавлен ко всем клипам", "success"); }}>Ко всем</button>
            <button className="btn icon sm ghost danger" title="Удалить шаблон" onClick={async () => { const l = list.filter((x) => x.id !== t.id); await api.librarySet("branding-templates", l); setList(l); }}><Trash2 size={12} /></button>
          </div>
        ))}
      </div>
      <button className="btn sm" style={{ marginTop: 8 }} disabled={!(clip.overlays ?? []).length} onClick={() => setSaving(true)}><Save size={12} /> Сохранить элементы клипа как шаблон</button>
      {saving && (
        <Modal onClose={() => setSaving(false)}>
          <h2>Новый рекламный шаблон</h2>
          <p className="muted">Все элементы этого клипа (с позициями, временем и анимацией) будут доступны во всех проектах.</p>
          <input className="input" style={{ width: "100%" }} autoFocus placeholder="Например: Спонсор — Интеграция" value={name} onChange={(e) => setName(e.target.value)} />
          <div className="actions">
            <button className="btn" onClick={() => setSaving(false)}>Отмена</button>
            <button className="btn primary" disabled={!name.trim()} onClick={async () => {
              try { setList(await saveTemplate(name.trim(), clip.overlays ?? [])); setSaving(false); setName(""); toast("Шаблон сохранён", "success"); } catch (e) { toast(errorText(e), "error"); }
            }}>Сохранить</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
