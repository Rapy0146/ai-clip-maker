// 9:16 preview of a clip exactly as it will be exported:
// crop / tracking camera / split screen, subtitles (libass via JASSUB — the
// same renderer FFmpeg uses), banners and logos on top.
import { useEffect, useMemo, useRef, useState } from "react";
import JASSUB from "jassub";
import { Pause, Play } from "lucide-react";
import { fileUrl } from "../lib/api";
import { playablePath } from "../lib/importer";
import { cropRect, clamp } from "../lib/crop";
import { sampleAt } from "../lib/reframe";
import { buildAss } from "../lib/subtitles";
import { formatTime, segmentsDuration } from "../lib/time";
import { useProject } from "../store/project";
import type { Clip, MediaItem, Overlay } from "../lib/types";

const fontUrls = Object.values(
  import.meta.glob("../../src-tauri/resources/fonts/*.ttf", { query: "?url", import: "default", eager: true }) as Record<string, string>,
);

const TRACKING = ["smart", "face", "speaker"];

export function overlayVisible(o: Overlay, t: number, dur: number) {
  return t >= o.start && t <= (o.end ?? dur);
}

/** Opacity/offset of an overlay at time t (mirrors the export animation). */
export function overlayAnim(o: Overlay, t: number, dur: number): { opacity: number; dy: number; scale: number } {
  const end = o.end ?? dur;
  if (t < o.start || t > end) return { opacity: 0, dy: 0, scale: 1 };
  if (o.animation === "none") return { opacity: o.opacity, dy: 0, scale: 1 };
  const fi = o.fadeIn > 0 ? clamp((t - o.start) / o.fadeIn, 0, 1) : 1;
  const fo = o.fadeOut > 0 ? clamp((end - t) / o.fadeOut, 0, 1) : 1;
  return {
    opacity: o.opacity * Math.min(fi, fo),
    dy: o.animation === "slide" ? (1 - fi) * 160 : 0,
    scale: o.animation === "pop" ? 0.6 + 0.4 * fi : 1,
  };
}

interface Props {
  clip: Clip;
  media: MediaItem;
  /** What dragging inside the frame does. */
  dragMode?: "crop" | "overlay" | "none";
  selectedOverlay?: string | null;
  onSelectOverlay?: (id: string | null) => void;
  onMoveOverlay?: (id: string, x: number, y: number) => void;
  onCropMove?: (x: number, y: number) => void;
  /** Show subtitles/overlays (default true). */
  showSubs?: boolean;
  onTime?: (t: number) => void;
  seekRef?: React.MutableRefObject<((t: number) => void) | null>;
}

export function ClipPreview({ clip, media, dragMode = "none", selectedOverlay, onSelectOverlay, onMoveOverlay, onCropMove, showSubs = true, onTime, seekRef }: Props) {
  const project = useProject((s) => s.project)!;
  const frame = useRef<HTMLDivElement>(null);
  const vid = useRef<HTMLVideoElement>(null);
  const vid2 = useRef<HTMLVideoElement>(null); // split bottom or blurred background
  const canvas = useRef<HTMLCanvasElement>(null);
  const jassub = useRef<JASSUB | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [playing, setPlaying] = useState(false);
  const [t, setT] = useState(0);
  const segIdx = useRef(0);
  const src = fileUrl(playablePath(media));
  const { width: ow, height: oh } = project.exportSettings;
  const total = segmentsDuration(clip.segments);
  const sw = media.info.width, sh = media.info.height;
  const mode = clip.crop.mode;
  const overlays = clip.overlays ?? [];

  const ass = useMemo(() => {
    const subs = clip.subtitles?.enabled ? clip.subtitles : null;
    return buildAss(subs?.words ?? null, subs?.style ?? null, overlays, total);
  }, [clip.subtitles, overlays, total]);

  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // libass renderer (one per preview).
  useEffect(() => {
    if (!canvas.current || !showSubs) return;
    let inst: JASSUB | null = null;
    try {
      inst = new JASSUB({ canvas: canvas.current, subContent: ass, fonts: fontUrls, defaultFont: "montserrat extrabold", queryFonts: false });
      jassub.current = inst;
    } catch (e) {
      console.error("subtitle renderer failed", e);
    }
    return () => {
      jassub.current = null;
      void inst?.destroy();
    };
  }, [showSubs]); // eslint-disable-line

  useEffect(() => {
    const j = jassub.current;
    if (!j) return;
    void j.ready.then(() => j.renderer.setTrack(ass)).then(() => render(t, true));
  }, [ass]); // eslint-disable-line

  const render = (ct: number, repaint = false) => {
    const j = jassub.current;
    const c = canvas.current;
    if (!j || !c || !size.w) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    void j.ready.then(() => j.manualRender({ mediaTime: ct, width: Math.round(size.w * dpr), height: Math.round(size.h * dpr), expectedDisplayTime: performance.now() }, repaint)).catch(() => {});
  };
  useEffect(() => render(t, true), [size.w, size.h]); // eslint-disable-line

  // clip time ↔ source time
  const toSource = (ct: number) => {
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
    const c = clamp(ct, 0, total);
    const { i, st } = toSource(c);
    segIdx.current = i;
    if (vid.current) vid.current.currentTime = st;
    if (vid2.current) vid2.current.currentTime = st;
    setT(c);
    onTime?.(c);
    render(c, true);
  };
  if (seekRef) seekRef.current = seekClip;

  useEffect(() => { seekClip(0); }, [clip.id, clip.segments.map((s) => `${s.start}-${s.end}`).join()]); // eslint-disable-line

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
          } else {
            v.pause();
            vid2.current?.pause();
          }
        }
        if (vid2.current && Math.abs(vid2.current.currentTime - v.currentTime) > 0.2) vid2.current.currentTime = v.currentTime;
        const ct = toClip(segIdx.current, v.currentTime);
        setT(ct);
        onTime?.(ct);
        render(ct);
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
      void vid2.current?.play();
    } else {
      v.pause();
      vid2.current?.pause();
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

  // ---- video placement
  const place = (fw: number, fh: number, cx: number, cy: number, zoom: number): React.CSSProperties => {
    const r = cropRect(sw, sh, ow, oh * (fh / Math.max(1, size.h) || 1), { mode: "manual", x: cx, y: cy, zoom });
    const scale = fw / r.w;
    return { left: -r.x * scale, top: -r.y * scale, width: sw * scale, height: sh * scale, objectFit: "fill" };
  };
  let main: React.CSSProperties = { inset: 0, width: "100%", height: "100%", objectFit: "contain" };
  let second: React.CSSProperties | null = null;
  if (size.w > 0) {
    if (mode === "fit_blur") {
      second = { inset: "-6%", width: "112%", height: "112%", objectFit: "cover", filter: "blur(22px) brightness(.88)" };
    } else if (mode === "split" && clip.crop.split) {
      const half = size.h / 2;
      const r = (p: { x: number; y: number }) => {
        const rr = cropRect(sw, sh, ow, Math.round(oh / 2), { mode: "manual", x: p.x, y: p.y, zoom: clip.crop.split!.zoom });
        const scale = size.w / rr.w;
        return { rr, scale };
      };
      const a = r(clip.crop.split.top);
      const b = r(clip.crop.split.bottom);
      main = { left: -a.rr.x * a.scale, top: -a.rr.y * a.scale, width: sw * a.scale, height: sh * a.scale, objectFit: "fill", clipPath: `inset(${a.rr.y * a.scale}px 0 ${Math.max(0, sh * a.scale - a.rr.y * a.scale - half)}px 0)` };
      second = { left: -b.rr.x * b.scale, top: half - b.rr.y * b.scale, width: sw * b.scale, height: sh * b.scale, objectFit: "fill", clipPath: `inset(${b.rr.y * b.scale}px 0 ${Math.max(0, sh * b.scale - b.rr.y * b.scale - half)}px 0)` };
    } else {
      const c = TRACKING.includes(mode) ? sampleAt(clip.crop.path, t, { x: clip.crop.x, y: clip.crop.y }) : { x: clip.crop.x, y: clip.crop.y };
      main = place(size.w, size.h, c.x, c.y, clip.crop.zoom);
    }
  }

  // ---- dragging (crop or overlay)
  const drag = useRef<{ kind: "crop" | "overlay"; id?: string; x: number; y: number; ox: number; oy: number } | null>(null);
  const onDown = (e: React.PointerEvent, ov?: Overlay) => {
    if (dragMode === "overlay" && ov) {
      e.stopPropagation();
      onSelectOverlay?.(ov.id);
      drag.current = { kind: "overlay", id: ov.id, x: e.clientX, y: e.clientY, ox: ov.x, oy: ov.y };
    } else if (dragMode === "crop" && !["fit_blur", "split", ...TRACKING].includes(mode)) {
      drag.current = { kind: "crop", x: e.clientX, y: e.clientY, ox: clip.crop.x, oy: clip.crop.y };
    } else if (dragMode === "overlay") {
      onSelectOverlay?.(null);
      return;
    } else return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d || !size.w) return;
    if (d.kind === "overlay" && d.id) {
      onMoveOverlay?.(d.id, clamp(d.ox + (e.clientX - d.x) / size.w, 0, 1), clamp(d.oy + (e.clientY - d.y) / size.h, 0, 1));
    } else if (d.kind === "crop") {
      const r = cropRect(sw, sh, ow, oh, clip.crop);
      const scale = size.w / r.w;
      onCropMove?.(clamp(d.ox - (e.clientX - d.x) / scale / sw, 0, 1), clamp(d.oy - (e.clientY - d.y) / scale / sh, 0, 1));
    }
  };
  const onUp = () => { drag.current = null; };

  const k = size.w / 1080; // preview px per output px

  return (
    <div className="stage">
      <div ref={frame} className={`vframe ${dragMode === "crop" && !["fit_blur", "split", ...TRACKING].includes(mode) ? "drag" : ""}`}
        onPointerDown={(e) => onDown(e)} onPointerMove={onMove} onPointerUp={onUp} onDoubleClick={toggle}>
        {src ? (
          <>
            {mode === "fit_blur" && <video ref={vid2} className="pv" src={src} muted playsInline preload="auto" style={second ?? undefined} />}
            <video ref={vid} className="pv" src={src} style={main} playsInline preload="auto" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} />
            {mode === "split" && second && <video ref={vid2} className="pv" src={src} muted playsInline preload="auto" style={second} />}
          </>
        ) : (
          <div className="empty" style={{ height: "100%" }}><div className="spinner" /> Видео готовится</div>
        )}
        {showSubs && overlays.filter((o) => o.kind === "image" && o.src).map((o) => {
          const a = overlayAnim(o, t, total);
          const w = o.width * size.w;
          const h = o.srcW && o.srcH ? (w * o.srcH) / o.srcW : w;
          return (
            <img key={o.id} src={fileUrl(o.src)} alt="" draggable={false} className={`ovl ${selectedOverlay === o.id ? "sel" : ""}`}
              onPointerDown={(e) => onDown(e, o)}
              style={{ left: o.x * size.w - w / 2, top: o.y * size.h - h / 2 + a.dy * k, width: w, height: h, opacity: a.opacity, transform: `scale(${a.scale})`, pointerEvents: dragMode === "overlay" ? "auto" : "none", visibility: overlayVisible(o, t, total) || selectedOverlay === o.id ? "visible" : "hidden" }} />
          );
        })}
        {showSubs && <canvas ref={canvas} className="subs-canvas" />}
        {dragMode === "overlay" && overlays.filter((o) => o.kind !== "image").map((o) => (
          <div key={o.id} className={`ovl-handle ${selectedOverlay === o.id ? "sel" : ""}`} onPointerDown={(e) => onDown(e, o)}
            style={{ left: o.x * size.w - 60 * k * 4 / 2, top: o.y * size.h - 40 * k, width: 60 * k * 4, height: 80 * k }} title={o.name} />
        ))}
        {mode === "split" && <div className="split-line" />}
      </div>
      <div className="row" style={{ width: "min(100%, 520px)" }}>
        <button className="btn icon" onClick={toggle} title="Пробел">{playing ? <Pause size={15} /> : <Play size={15} />}</button>
        <input type="range" className="grow" min={0} max={total} step={0.01} value={t} onChange={(e) => seekClip(Number(e.target.value))} />
        <span className="timecode" style={{ minWidth: 110, textAlign: "right" }}>{formatTime(t)} / {formatTime(total)}</span>
      </div>
    </div>
  );
}
