//! Background job queue.
//!
//! * Heavy jobs (encoding, proxies, later AI models) run strictly one at a time
//!   — a MacBook Air has 8 GB RAM and no fan.
//! * Network jobs (downloads) run in their own lane, so a download doesn't wait
//!   for an export.
//! * Each external process is started in its own process group, which lets us
//!   pause it (SIGSTOP), resume it (SIGCONT) or cancel it (SIGKILL) together with
//!   any helper processes it spawned (yt-dlp → ffmpeg).

use anyhow::{bail, Result};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::Semaphore;

#[derive(Clone, Copy, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Queued,
    Running,
    Paused,
    Done,
    Failed,
    Canceled,
}

#[derive(Clone, Copy, Serialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Lane {
    Heavy,
    Network,
}

#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JobInfo {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub project_id: Option<String>,
    /// What the job works on (clip id, media id…), so the UI can show status inline.
    pub ref_id: Option<String>,
    pub lane: Lane,
    pub status: JobStatus,
    pub progress: f64,
    pub message: String,
    pub result: Option<Value>,
    pub error: Option<String>,
    pub created_at: i64,
    pub finished_at: Option<i64>,
}

pub struct JobSpec {
    pub kind: &'static str,
    pub title: String,
    pub project_id: Option<String>,
    pub ref_id: Option<String>,
    pub lane: Lane,
}

#[derive(Debug, thiserror::Error)]
#[error("Отменено пользователем")]
pub struct Cancelled;

#[derive(Default)]
struct Control {
    cancelled: AtomicBool,
    pgid: Mutex<Option<i32>>,
}

struct Entry {
    info: JobInfo,
    ctl: Arc<Control>,
    last_emit: Instant,
}

pub struct JobManager {
    app: Option<AppHandle>,
    jobs: Mutex<HashMap<String, Entry>>,
    heavy: Arc<Semaphore>,
    network: Arc<Semaphore>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl JobManager {
    pub fn new(app: Option<AppHandle>) -> Arc<Self> {
        Arc::new(Self {
            app,
            jobs: Mutex::new(HashMap::new()),
            heavy: Arc::new(Semaphore::new(1)),
            network: Arc::new(Semaphore::new(2)),
        })
    }

    fn emit(&self, info: &JobInfo) {
        if let Some(app) = &self.app {
            let _ = app.emit("job-update", info);
        }
    }

    fn with_entry<T>(&self, id: &str, f: impl FnOnce(&mut Entry) -> T) -> Option<T> {
        let mut jobs = self.jobs.lock().unwrap();
        jobs.get_mut(id).map(f)
    }

    fn set_status(&self, id: &str, status: JobStatus, f: impl FnOnce(&mut JobInfo)) {
        let info = self.with_entry(id, |e| {
            e.info.status = status;
            f(&mut e.info);
            e.last_emit = Instant::now();
            e.info.clone()
        });
        if let Some(info) = info {
            self.emit(&info);
        }
    }

    pub fn list(&self) -> Vec<JobInfo> {
        let jobs = self.jobs.lock().unwrap();
        let mut v: Vec<JobInfo> = jobs.values().map(|e| e.info.clone()).collect();
        v.sort_by_key(|j| j.created_at);
        v
    }

    pub fn clear_finished(&self) {
        let mut jobs = self.jobs.lock().unwrap();
        jobs.retain(|_, e| matches!(e.info.status, JobStatus::Queued | JobStatus::Running | JobStatus::Paused));
    }

    fn register(&self, spec: JobSpec) -> (String, Arc<Control>) {
        let id = uuid::Uuid::new_v4().to_string();
        let ctl = Arc::new(Control::default());
        let info = JobInfo {
            id: id.clone(),
            kind: spec.kind.into(),
            title: spec.title,
            project_id: spec.project_id,
            ref_id: spec.ref_id,
            lane: spec.lane,
            status: JobStatus::Queued,
            progress: 0.0,
            message: "В очереди".into(),
            result: None,
            error: None,
            created_at: now_ms(),
            finished_at: None,
        };
        self.emit(&info);
        self.jobs.lock().unwrap().insert(id.clone(), Entry { info, ctl: ctl.clone(), last_emit: Instant::now() });
        (id, ctl)
    }

    /// Queue a job. `f` receives a [`JobCtx`] for progress reporting and for
    /// running external processes in a pausable/cancellable way.
    pub fn submit<F, Fut>(self: &Arc<Self>, spec: JobSpec, f: F) -> String
    where
        F: FnOnce(JobCtx) -> Fut + Send + 'static,
        Fut: Future<Output = Result<Value>> + Send + 'static,
    {
        let sem = match spec.lane {
            Lane::Heavy => self.heavy.clone(),
            Lane::Network => self.network.clone(),
        };
        let (id, ctl) = self.register(spec);
        let mgr = self.clone();
        let job_id = id.clone();
        tauri::async_runtime::spawn(async move {
            let _permit = sem.acquire_owned().await;
            if ctl.cancelled.load(Ordering::SeqCst) {
                return; // canceled while queued; status already set
            }
            mgr.set_status(&job_id, JobStatus::Running, |i| i.message = "Запуск…".into());
            let started = Instant::now();
            let ctx = JobCtx { id: job_id.clone(), mgr: mgr.clone(), ctl: ctl.clone() };
            let result = f(ctx).await;
            let cancelled = ctl.cancelled.load(Ordering::SeqCst);
            let secs = started.elapsed().as_secs_f64();
            let title = mgr.with_entry(&job_id, |e| e.info.title.clone()).unwrap_or_default();
            match &result {
                Ok(_) if !cancelled => crate::applog::info(format!("job done in {secs:.1}s: {title}")),
                Err(e) if !cancelled => crate::applog::error(format!("job failed after {secs:.1}s: {title}: {e:#}")),
                _ => crate::applog::info(format!("job canceled: {title}")),
            }
            match result {
                Ok(value) if !cancelled => mgr.set_status(&job_id, JobStatus::Done, |i| {
                    i.progress = 1.0;
                    i.message = "Готово".into();
                    i.result = Some(value);
                    i.finished_at = Some(now_ms());
                }),
                Err(e) if !cancelled && e.downcast_ref::<Cancelled>().is_none() => {
                    mgr.set_status(&job_id, JobStatus::Failed, |i| {
                        i.message = "Ошибка".into();
                        i.error = Some(format!("{e:#}"));
                        i.finished_at = Some(now_ms());
                    })
                }
                _ => mgr.set_status(&job_id, JobStatus::Canceled, |i| {
                    i.message = "Отменено".into();
                    i.finished_at = Some(now_ms());
                }),
            }
        });
        id
    }

    pub fn pause(&self, id: &str) -> Result<()> {
        let pgid = self.with_entry(id, |e| (e.info.status, *e.ctl.pgid.lock().unwrap()));
        match pgid {
            Some((JobStatus::Running, Some(pg))) => {
                unsafe { libc::killpg(pg, libc::SIGSTOP) };
                self.set_status(id, JobStatus::Paused, |i| i.message = "Пауза".into());
                Ok(())
            }
            Some((JobStatus::Running, None)) => bail!("Эту задачу сейчас нельзя приостановить"),
            Some(_) => bail!("Задача не выполняется"),
            None => bail!("Задача не найдена"),
        }
    }

    pub fn resume(&self, id: &str) -> Result<()> {
        let pgid = self.with_entry(id, |e| (e.info.status, *e.ctl.pgid.lock().unwrap()));
        match pgid {
            Some((JobStatus::Paused, pg)) => {
                if let Some(pg) = pg {
                    unsafe { libc::killpg(pg, libc::SIGCONT) };
                }
                self.set_status(id, JobStatus::Running, |i| i.message = "Продолжение…".into());
                Ok(())
            }
            Some(_) => bail!("Задача не на паузе"),
            None => bail!("Задача не найдена"),
        }
    }

    pub fn cancel(&self, id: &str) -> Result<()> {
        let found = self.with_entry(id, |e| {
            e.ctl.cancelled.store(true, Ordering::SeqCst);
            if let Some(pg) = *e.ctl.pgid.lock().unwrap() {
                unsafe {
                    libc::killpg(pg, libc::SIGCONT);
                    libc::killpg(pg, libc::SIGKILL);
                }
            }
            e.info.status
        });
        match found {
            Some(JobStatus::Queued) => {
                self.set_status(id, JobStatus::Canceled, |i| {
                    i.message = "Отменено".into();
                    i.finished_at = Some(now_ms());
                });
                Ok(())
            }
            Some(_) => Ok(()),
            None => bail!("Задача не найдена"),
        }
    }

    /// Called on app exit: never leave orphaned ffmpeg processes behind.
    pub fn kill_all(&self) {
        let jobs = self.jobs.lock().unwrap();
        for e in jobs.values() {
            e.ctl.cancelled.store(true, Ordering::SeqCst);
            if let Some(pg) = *e.ctl.pgid.lock().unwrap() {
                unsafe {
                    libc::killpg(pg, libc::SIGCONT);
                    libc::killpg(pg, libc::SIGKILL);
                }
            }
        }
    }

    fn report(&self, id: &str, progress: f64, message: Option<String>) {
        let info = self.with_entry(id, |e| {
            if e.info.status != JobStatus::Running {
                return None;
            }
            e.info.progress = progress.clamp(0.0, 1.0);
            if let Some(m) = message {
                e.info.message = m;
            }
            if e.last_emit.elapsed().as_millis() >= 150 {
                e.last_emit = Instant::now();
                Some(e.info.clone())
            } else {
                None
            }
        });
        if let Some(Some(info)) = info {
            self.emit(&info);
        }
    }

    /// A context for running job code outside the queue (tests, CLI).
    #[cfg(test)]
    pub fn detached_ctx(self: &Arc<Self>) -> JobCtx {
        let (id, ctl) = self.register(JobSpec { kind: "test", title: "test".into(), project_id: None, ref_id: None, lane: Lane::Heavy });
        self.set_status(&id, JobStatus::Running, |_| {});
        JobCtx { id, mgr: self.clone(), ctl }
    }
}

#[derive(Clone)]
pub struct JobCtx {
    pub id: String,
    mgr: Arc<JobManager>,
    ctl: Arc<Control>,
}

impl JobCtx {
    pub fn progress(&self, p: f64) {
        self.mgr.report(&self.id, p, None);
    }

    pub fn progress_msg(&self, p: f64, msg: impl Into<String>) {
        self.mgr.report(&self.id, p, Some(msg.into()));
    }

    /// Let pause/resume/cancel act on a process the job doesn't own directly
    /// (the local AI model server while it answers this job's request).
    pub fn attach_process_group(&self, pgid: i32) {
        if pgid > 0 {
            *self.ctl.pgid.lock().unwrap() = Some(pgid);
        }
    }

    pub fn detach_process_group(&self) {
        *self.ctl.pgid.lock().unwrap() = None;
    }

    /// Change the status text, keep the progress.
    pub fn set_message(&self, msg: impl Into<String>) {
        let p = self.mgr.with_entry(&self.id, |e| e.info.progress).unwrap_or(0.0);
        self.mgr.report(&self.id, p, Some(msg.into()));
    }

    pub fn is_cancelled(&self) -> bool {
        self.ctl.cancelled.load(Ordering::SeqCst)
    }

    pub fn check(&self) -> Result<()> {
        if self.is_cancelled() {
            return Err(Cancelled.into());
        }
        Ok(())
    }

    /// Run an external program. Every stdout line goes to `on_line`; the last
    /// stderr lines are kept for a readable error message.
    pub async fn run(&self, cmd: Command, on_line: impl FnMut(&str) + Send) -> Result<()> {
        self.run_full(cmd, on_line, |_| {}).await
    }

    /// Like [`run`], but stderr lines are also passed to `on_err` (whisper
    /// reports progress on stderr).
    pub async fn run_full(
        &self,
        mut cmd: Command,
        mut on_line: impl FnMut(&str) + Send,
        mut on_err: impl FnMut(&str) + Send + 'static,
    ) -> Result<()> {
        self.check()?;
        let program = cmd.as_std().get_program().to_string_lossy().rsplit('/').next().unwrap_or("").to_string();
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let mut child = cmd.spawn().map_err(|e| anyhow::anyhow!("Не удалось запустить {program}: {e}"))?;
        if let Some(pid) = child.id() {
            *self.ctl.pgid.lock().unwrap() = Some(pid as i32);
        }
        // If a cancel arrived between check() and spawn, honor it now.
        if self.is_cancelled() {
            let _ = child.start_kill();
        }

        let stderr = child.stderr.take().unwrap();
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        let tail_w = tail.clone();
        let err_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                on_err(&line);
                let mut t = tail_w.lock().unwrap();
                t.push_back(line);
                if t.len() > 25 {
                    t.pop_front();
                }
            }
        });

        let stdout = child.stdout.take().unwrap();
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            on_line(&line);
        }
        let status = child.wait().await?;
        let _ = err_task.await;
        *self.ctl.pgid.lock().unwrap() = None;

        if self.is_cancelled() {
            return Err(Cancelled.into());
        }
        if !status.success() {
            let t = tail.lock().unwrap();
            let msg: Vec<&str> = t.iter().map(|s| s.as_str()).filter(|s| !s.trim().is_empty()).collect();
            let last = msg.iter().rev().take(6).rev().cloned().collect::<Vec<_>>().join("\n");
            bail!("{program} завершился с ошибкой ({status}).\n{last}");
        }
        Ok(())
    }
}

/// Parse ffmpeg `-progress pipe:1` output. Returns processed seconds.
pub fn ffmpeg_progress_seconds(line: &str) -> Option<f64> {
    let (k, v) = line.split_once('=')?;
    match k {
        // out_time_ms is (despite the name) in microseconds as well.
        "out_time_us" | "out_time_ms" => v.trim().parse::<f64>().ok().map(|us| us / 1_000_000.0).filter(|s| *s >= 0.0),
        _ => None,
    }
}
