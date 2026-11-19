import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { Pause, Play, SkipBack, Volume2, VolumeX } from "lucide-react";
import { formatTime } from "../lib/time";
import type { Segment } from "../lib/types";

export interface PlayerHandle {
  seek: (t: number) => void;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  currentTime: () => number;
  /** Play only these ranges, in order, then stop. */
  playSegments: (segs: Segment[]) => void;
  video: () => HTMLVideoElement | null;
}

export interface TimelineRange extends Segment {
  id: string;
  selected?: boolean;
}

interface Props {
  src?: string;
  duration: number;
  ranges?: TimelineRange[];
  inPoint?: number | null;
  outPoint?: number | null;
  onRangeClick?: (id: string) => void;
  onTime?: (t: number) => void;
  /** Zoom the timeline to this window (seconds). */
  view?: Segment;
  emptyText?: string;
  className?: string;
  extraControls?: React.ReactNode;
}

export const VideoPlayer = forwardRef<PlayerHandle, Props>(function VideoPlayer(
  { src, duration, ranges = [], inPoint, outPoint, onRangeClick, onTime, view, emptyText, className, extraControls },
  ref,
) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const queue = useRef<Segment[] | null>(null);

  const seek = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = Math.max(0, Math.min(duration || v.duration || 0, t));
    setTime(v.currentTime);
  }, [duration]);

  const playSegments = useCallback((segs: Segment[]) => {
    const v = videoRef.current;
    if (!v || segs.length === 0) return;
    queue.current = segs.map((s) => ({ ...s }));
    v.currentTime = segs[0].start;
    void v.play();
  }, []);

  useImperativeHandle(ref, () => ({
    seek: (t) => { queue.current = null; seek(t); },
    play: () => void videoRef.current?.play(),
    pause: () => videoRef.current?.pause(),
    toggle: () => {
      const v = videoRef.current;
      if (!v) return;
      if (v.paused) void v.play();
      else { v.pause(); queue.current = null; }
    },
    currentTime: () => videoRef.current?.currentTime ?? 0,
    playSegments,
    video: () => videoRef.current,
  }), [seek, playSegments]);

  // Precise segment playback: check on every frame, not just timeupdate (~4 Hz).
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const v = videoRef.current;
      if (v) {
        const q = queue.current;
        if (q && q.length && !v.paused && v.currentTime >= q[0].end - 0.02) {
          q.shift();
          if (q.length) v.currentTime = q[0].start;
          else { v.pause(); queue.current = null; }
        }
        if (!v.paused) {
          setTime(v.currentTime);
          onTime?.(v.currentTime);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [onTime]);

  useEffect(() => { setTime(0); setPlaying(false); queue.current = null; }, [src]);

  return (
    <div className={`player ${className ?? ""}`}>
      <div className="screen">
        {src ? (
          <video
            ref={videoRef}
            src={src}
            muted={muted}
            preload="auto"
            playsInline
            onPlay={() => setPlaying(true)}
            onPause={(e) => { setPlaying(false); setTime(e.currentTarget.currentTime); onTime?.(e.currentTarget.currentTime); }}
            onSeeked={(e) => { setTime(e.currentTarget.currentTime); onTime?.(e.currentTarget.currentTime); }}
            onClick={() => { const v = videoRef.current; if (v) v.paused ? void v.play() : v.pause(); }}
          />
        ) : (
          <div className="empty"><div className="spinner" /> <span>{emptyText ?? "Нет видео"}</span></div>
        )}
      </div>
      <Timeline
        duration={duration}
        time={time}
        ranges={ranges}
        inPoint={inPoint}
        outPoint={outPoint}
        view={view}
        onSeek={(t) => { queue.current = null; seek(t); }}
        onRangeClick={onRangeClick}
      />
      <div className="controls">
        <button className="btn icon sm ghost" title="В начало" onClick={() => seek(view?.start ?? 0)}><SkipBack size={15} /></button>
        <button className="btn icon sm" title="Воспроизведение (пробел)" onClick={() => { const v = videoRef.current; if (v) v.paused ? void v.play() : (v.pause(), (queue.current = null)); }} disabled={!src}>
          {playing ? <Pause size={15} /> : <Play size={15} />}
        </button>
        <span className="timecode">{formatTime(time, 2)} / {formatTime(duration, 2)}</span>
        <button className="btn icon sm ghost" title={muted ? "Включить звук" : "Выключить звук"} onClick={() => setMuted(!muted)}>
          {muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
        </button>
        <div className="grow" />
        {extraControls}
      </div>
    </div>
  );
});

function Timeline({ duration, time, ranges, inPoint, outPoint, view, onSeek, onRangeClick }: {
  duration: number;
  time: number;
  ranges: TimelineRange[];
  inPoint?: number | null;
  outPoint?: number | null;
  view?: Segment;
  onSeek: (t: number) => void;
  onRangeClick?: (id: string) => void;
}) {
  const el = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const v0 = view?.start ?? 0;
  const v1 = view?.end ?? duration;
  const span = Math.max(0.001, v1 - v0);
  const pct = (t: number) => `${((Math.min(v1, Math.max(v0, t)) - v0) / span) * 100}%`;
  const tAt = (clientX: number) => {
    const r = el.current!.getBoundingClientRect();
    return v0 + Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * span;
  };
  const dragging = useRef(false);

  return (
    <div
      ref={el}
      className="timeline"
      onPointerDown={(e) => {
        dragging.current = true;
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        const t = tAt(e.clientX);
        const hit = ranges.find((r) => t >= r.start && t <= r.end);
        if (hit && onRangeClick && e.altKey) onRangeClick(hit.id);
        onSeek(t);
      }}
      onPointerMove={(e) => {
        setHover(tAt(e.clientX));
        if (dragging.current) onSeek(tAt(e.clientX));
      }}
      onPointerUp={() => (dragging.current = false)}
      onPointerLeave={() => setHover(null)}
    >
      <div className="track" />
      {ranges.filter((r) => r.end > v0 && r.start < v1).map((r) => (
        <div key={r.id + r.start} className={`range ${r.selected ? "sel" : ""}`} style={{ left: pct(r.start), width: `calc(${pct(r.end)} - ${pct(r.start)})` }} />
      ))}
      {inPoint != null && (
        <div className="inout" style={{ left: pct(inPoint), width: outPoint != null && outPoint > inPoint ? `calc(${pct(outPoint)} - ${pct(inPoint)})` : "2px" }} />
      )}
      <div className="head" style={{ left: `calc(${pct(time)} - 1px)` }} />
      {hover != null && <div className="hover-t" style={{ left: pct(hover) }}>{formatTime(hover, 1)}</div>}
    </div>
  );
}
