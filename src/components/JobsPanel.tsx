import { Pause, Play, X, Trash2, ListChecks } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useJobs } from "../store/jobs";
import { useUi, toast } from "../store/ui";
import { ProgressBar } from "./ui";
import type { JobInfo } from "../lib/types";

const STATUS: Record<JobInfo["status"], { label: string; cls: string }> = {
  queued: { label: "В очереди", cls: "" },
  running: { label: "Выполняется", cls: "blue" },
  paused: { label: "Пауза", cls: "yellow" },
  done: { label: "Готово", cls: "green" },
  failed: { label: "Ошибка", cls: "red" },
  canceled: { label: "Отменено", cls: "" },
};

const act = (p: Promise<unknown>) => p.catch((e) => toast(errorText(e), "error"));

export function JobControls({ job }: { job: JobInfo }) {
  return (
    <div className="row">
      {job.status === "running" && (
        <button className="btn icon sm ghost" title="Пауза" onClick={() => act(api.jobPause(job.id))}><Pause size={13} /></button>
      )}
      {job.status === "paused" && (
        <button className="btn icon sm ghost" title="Продолжить" onClick={() => act(api.jobResume(job.id))}><Play size={13} /></button>
      )}
      {(job.status === "running" || job.status === "paused" || job.status === "queued") && (
        <button className="btn icon sm ghost danger" title="Отменить" onClick={() => act(api.jobCancel(job.id))}><X size={14} /></button>
      )}
    </div>
  );
}

export function JobsPanel() {
  const jobs = useJobs((s) => s.jobs);
  const open = useUi((s) => s.jobsOpen);
  const setOpen = useUi((s) => s.setJobsOpen);
  if (!open) return null;
  const list = Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt);
  return (
    <>
      <div style={{ position: "fixed", inset: 0, zIndex: 39 }} onClick={() => setOpen(false)} />
      <div className="jobs-panel">
        <div className="row" style={{ marginBottom: 10 }}>
          <ListChecks size={16} />
          <b>Задачи</b>
          <span className="faint small">тяжёлые задачи выполняются по одной</span>
          <div className="grow" />
          <button className="btn sm ghost" title="Убрать завершённые" onClick={async () => { await api.jobsClearFinished(); useJobs.setState({ jobs: Object.fromEntries(Object.entries(jobs).filter(([, j]) => ["queued", "running", "paused"].includes(j.status))) }); }}>
            <Trash2 size={13} /> Очистить
          </button>
        </div>
        {list.length === 0 && <div className="faint small" style={{ padding: 12 }}>Пока нет задач</div>}
        {list.map((j) => (
          <div key={j.id} className="job">
            <div className="row">
              <div className="grow ellipsis" title={j.title}>{j.title}</div>
              <span className={`badge ${STATUS[j.status].cls}`}>{STATUS[j.status].label}</span>
              <JobControls job={j} />
            </div>
            {(j.status === "running" || j.status === "paused" || j.status === "queued") && (
              <>
                <ProgressBar value={j.progress} indeterminate={j.status === "running" && j.progress === 0} />
                <div className="faint small">{j.message} {j.progress > 0 && `· ${Math.round(j.progress * 100)}%`}</div>
              </>
            )}
            {j.status === "failed" && <div className="err">{errorText(j.error ?? "")}</div>}
          </div>
        ))}
      </div>
    </>
  );
}
