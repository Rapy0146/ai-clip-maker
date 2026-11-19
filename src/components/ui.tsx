import { useEffect, useState } from "react";
import { Check as CheckIcon, CheckCircle2, AlertCircle, Info, X } from "lucide-react";
import { useUi } from "../store/ui";
import { formatTime, parseTime } from "../lib/time";

export function Check({ on, onChange, title }: { on: boolean; onChange: (v: boolean) => void; title?: string }) {
  return (
    <span
      role="checkbox"
      aria-checked={on}
      title={title}
      className={`check ${on ? "on" : ""}`}
      onClick={(e) => { e.stopPropagation(); onChange(!on); }}
    >
      {on && <CheckIcon strokeWidth={3} />}
    </span>
  );
}

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  const dismiss = useUi((s) => s.dismissToast);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === "success" ? <CheckCircle2 size={17} /> : t.kind === "error" ? <AlertCircle size={17} /> : <Info size={17} />}
          <div className="grow">{t.text}</div>
          <button className="btn icon sm ghost" onClick={() => dismiss(t.id)}><X size={13} /></button>
        </div>
      ))}
    </div>
  );
}

export function Modal({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">{children}</div>
    </div>
  );
}

export function ProgressBar({ value, indeterminate }: { value: number; indeterminate?: boolean }) {
  return (
    <div className={`progress ${indeterminate ? "indeterminate" : ""}`}>
      <div style={{ width: `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` }} />
    </div>
  );
}

/** Text field for a timecode; commits on Enter/blur, reverts if invalid. */
export function TimeInput({ value, onChange, min = 0, max, className }: { value: number; onChange: (v: number) => void; min?: number; max?: number; className?: string }) {
  const [text, setText] = useState(formatTime(value, 2));
  const [bad, setBad] = useState(false);
  useEffect(() => { setText(formatTime(value, 2)); setBad(false); }, [value]);
  const commit = () => {
    const t = parseTime(text);
    if (t == null || t < min || (max != null && t > max)) {
      setBad(true);
      setTimeout(() => { setText(formatTime(value, 2)); setBad(false); }, 900);
      return;
    }
    if (Math.abs(t - value) > 0.0005) onChange(t);
  };
  return (
    <input
      className={`input mono ${bad ? "invalid" : ""} ${className ?? ""}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setText(formatTime(value, 2)); e.stopPropagation(); }}
    />
  );
}

export function Seg<T extends string | number>({ value, options, onChange }: { value: T; options: { value: T; label: React.ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={String(o.value)} className={o.value === value ? "active" : ""} onClick={() => onChange(o.value)}>{o.label}</button>
      ))}
    </div>
  );
}
