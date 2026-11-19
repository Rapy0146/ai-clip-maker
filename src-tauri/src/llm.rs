//! Language model access.
//!
//! Default: a local llama.cpp server (Metal GPU), started on demand on
//! 127.0.0.1 with a random port and stopped after 2 minutes of inactivity, so
//! it never sits in RAM while you edit or while whisper runs.
//! Optional: any OpenAI-compatible cloud API with the user's own key.
//!
//! All calls request JSON that must match a JSON Schema — the local server
//! enforces it with a grammar, so the model can't return malformed output.

use crate::jobs::JobCtx;
use crate::{models, tools};
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio::process::Child;
use tokio::sync::Mutex;

const IDLE_SHUTDOWN: Duration = Duration::from_secs(120);
const CTX_SIZE: u32 = 8192;

struct Server {
    child: Child,
    port: u16,
    model_id: String,
    last_used: Instant,
}

static SERVER: Mutex<Option<Server>> = Mutex::const_new(None);
/// Requests currently being answered — the idle watcher must not stop the
/// server while one is in flight (a long analysis can take minutes).
static IN_FLIGHT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct InFlight;
impl InFlight {
    fn new() -> Self {
        IN_FLIGHT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        InFlight
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        IN_FLIGHT.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .expect("http client")
}

fn pid_file() -> std::path::PathBuf {
    crate::paths::app_root().join("logs").join("llm-server.pid")
}

/// Kill a model server left behind by a crash or force-quit (it would hold
/// 2–3 GB of RAM and make the next start fail with "Compute error").
pub fn kill_orphan() {
    let Ok(text) = std::fs::read_to_string(pid_file()) else { return };
    let Ok(pid) = text.trim().parse::<i32>() else { return };
    // Only kill it if that pid really is our llama-server.
    let out = std::process::Command::new("ps").args(["-o", "comm=", "-p", &pid.to_string()]).output();
    if let Ok(o) = out {
        if String::from_utf8_lossy(&o.stdout).contains("llama-server") {
            unsafe { libc::kill(pid, libc::SIGKILL) };
            crate::applog::info(format!("killed orphaned llm server pid {pid}"));
        }
    }
    let _ = std::fs::remove_file(pid_file());
}

fn free_port() -> Result<u16> {
    let l = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(l.local_addr()?.port())
}

/// Stop the local model server (frees ~2–3 GB of RAM).
pub async fn shutdown() {
    let mut g = SERVER.lock().await;
    if let Some(mut s) = g.take() {
        let _ = s.child.start_kill();
        let _ = s.child.wait().await;
        let _ = std::fs::remove_file(pid_file());
        crate::applog::info(format!("llm server stopped ({})", s.model_id));
    }
}

/// Synchronous kill for app exit.
pub fn kill_now() {
    if let Ok(mut g) = SERVER.try_lock() {
        if let Some(s) = g.as_mut() {
            let _ = s.child.start_kill();
        }
        *g = None;
    }
}

fn spawn_idle_watcher() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                let busy = IN_FLIGHT.load(std::sync::atomic::Ordering::SeqCst) > 0;
                let idle = !busy && { SERVER.lock().await.as_ref().map(|s| s.last_used.elapsed() > IDLE_SHUTDOWN).unwrap_or(false) };
                if idle {
                    shutdown().await;
                }
            }
        });
    });
}

/// Make sure the local server runs `model_id`; returns its port and pid.
async fn ensure_local(ctx: Option<&JobCtx>, model_id: &str) -> Result<(u16, u32)> {
    spawn_idle_watcher();
    let mut g = SERVER.lock().await;
    if let Some(s) = g.as_mut() {
        let alive = s.child.try_wait().ok().flatten().is_none();
        if alive && s.model_id == model_id {
            s.last_used = Instant::now();
            return Ok((s.port, s.child.id().unwrap_or(0)));
        }
        let _ = s.child.start_kill();
        let _ = s.child.wait().await;
        *g = None;
    }
    let bin = tools::require("llama-server")?;
    let model = models::require(model_id)?;
    let port = free_port()?;
    if let Some(c) = ctx {
        c.progress_msg(0.0, "Загрузка AI-модели в память…");
    }
    let mut cmd = tokio::process::Command::new(bin);
    cmd.arg("-m")
        .arg(&model)
        .args(["--host", "127.0.0.1", "--port", &port.to_string()])
        .args(["-c", &CTX_SIZE.to_string(), "-np", "1", "-ngl", "99", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "-b", "512"])
        .args(["-t", "4", "--reasoning", "off", "--no-webui", "--jinja"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .process_group(0);
    kill_orphan();
    let child = cmd.spawn().context("Не удалось запустить AI-модель")?;
    let pid = child.id().unwrap_or(0);
    if let Some(dir) = pid_file().parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(pid_file(), pid.to_string());
    *g = Some(Server { child, port, model_id: model_id.to_string(), last_used: Instant::now() });
    drop(g);

    // Wait until the model is loaded (up to 3 minutes on a cold disk).
    let url = format!("http://127.0.0.1:{port}/health");
    let started = Instant::now();
    loop {
        if let Some(c) = ctx {
            c.check()?;
        }
        if let Ok(r) = client().get(&url).timeout(Duration::from_secs(2)).send().await {
            if r.status().is_success() {
                break;
            }
        }
        {
            let mut g = SERVER.lock().await;
            if let Some(s) = g.as_mut() {
                if let Ok(Some(st)) = s.child.try_wait() {
                    *g = None;
                    bail!("AI-модель завершилась при запуске ({st}). Возможно, не хватает памяти — закройте другие программы.");
                }
            }
        }
        if started.elapsed() > Duration::from_secs(180) {
            shutdown().await;
            bail!("AI-модель не запустилась за 3 минуты");
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    crate::applog::info(format!("llm server ready: {model_id} in {:.1}s", started.elapsed().as_secs_f64()));
    if let Some(c) = ctx {
        c.set_message("AI анализирует…");
    }
    Ok((port, pid))
}

/// Where requests go.
#[derive(Clone, Debug)]
pub enum Provider {
    Local { model_id: String },
    /// OpenAI-compatible Chat Completions API (OpenAI, OpenRouter, Groq, LM Studio…).
    OpenAi { base_url: String, model: String, api_key: String },
}

impl Provider {
    pub fn label(&self) -> String {
        match self {
            Provider::Local { model_id } => models::spec(model_id).map(|m| m.name.to_string()).unwrap_or_default(),
            Provider::OpenAi { model, .. } => model.clone(),
        }
    }
}

pub struct Llm {
    provider: Provider,
}

impl Llm {
    pub fn new(provider: Provider) -> Self {
        Self { provider }
    }

    pub fn label(&self) -> String {
        match &self.provider {
            Provider::Local { .. } => format!("local {}", self.provider.label()),
            Provider::OpenAi { base_url, .. } => format!("cloud {} @ {}", self.provider.label(), base_url),
        }
    }

    /// Ask for a JSON object matching `schema`. Pauses/cancels with the job.
    /// A GPU "Compute error" (usually memory pressure) restarts the model once.
    pub async fn json(&self, ctx: Option<&JobCtx>, system: &str, user: &str, schema: &Value, max_tokens: u32) -> Result<Value> {
        match self.json_once(ctx, system, user, schema, max_tokens).await {
            Err(e) if format!("{e:#}").contains("Compute error") && matches!(self.provider, Provider::Local { .. }) => {
                crate::applog::error("llm compute error — restarting model and retrying once");
                shutdown().await;
                tokio::time::sleep(Duration::from_secs(2)).await;
                self.json_once(ctx, system, user, schema, max_tokens).await.map_err(|e| {
                    if format!("{e:#}").contains("Compute error") {
                        anyhow!("Не хватает памяти для AI-модели. Закройте браузер и другие тяжёлые программы или включите режим «Быстрый» (лёгкая модель) и попробуйте снова.")
                    } else {
                        e
                    }
                })
            }
            r => r,
        }
    }

    async fn json_once(&self, ctx: Option<&JobCtx>, system: &str, user: &str, schema: &Value, max_tokens: u32) -> Result<Value> {
        if let Some(c) = ctx {
            c.check()?;
        }
        let _guard = InFlight::new();
        let (url, key, model, pid) = match &self.provider {
            Provider::Local { model_id } => {
                let (port, pid) = ensure_local(ctx, model_id).await?;
                (format!("http://127.0.0.1:{port}/v1/chat/completions"), None, model_id.clone(), Some(pid))
            }
            Provider::OpenAi { base_url, model, api_key } => {
                (format!("{}/chat/completions", base_url.trim_end_matches('/')), Some(api_key.clone()), model.clone(), None)
            }
        };
        // Let the job's pause button freeze the local model process.
        if let (Some(c), Some(pid)) = (ctx, pid) {
            c.attach_process_group(pid as i32);
        }
        let body = json!({
            "model": model,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": 0.3,
            "max_tokens": max_tokens,
            // Local: enforced by a grammar. Cloud: many OpenAI-compatible services
            // reject some keywords in strict mode, so it's a guide there.
            "response_format": {"type": "json_schema", "json_schema": {"name": "result", "strict": matches!(self.provider, Provider::Local { .. }), "schema": schema}},
        });
        let mut req = client().post(&url).json(&body);
        if let Some(k) = key {
            req = req.bearer_auth(k);
        }
        let started = Instant::now();
        let res = req.send().await;
        if let Some(c) = ctx {
            c.detach_process_group();
            c.check()?;
        }
        let resp = res.map_err(|e| anyhow!("AI-модель не ответила: {e}"))?;
        let status = resp.status();
        let v: Value = resp.json().await.map_err(|e| anyhow!("Некорректный ответ AI: {e}"))?;
        if !status.is_success() {
            let msg = v["error"]["message"].as_str().unwrap_or("").to_string();
            bail!("AI вернул ошибку {status}: {msg}");
        }
        if let Provider::Local { .. } = self.provider {
            if let Some(s) = SERVER.lock().await.as_mut() {
                s.last_used = Instant::now();
            }
        }
        let content = v["choices"][0]["message"]["content"].as_str().unwrap_or("").trim().to_string();
        crate::applog::info(format!(
            "llm call {:.1}s, prompt {} tok ({:.0} tok/s), output {} tok ({:.1} tok/s)",
            started.elapsed().as_secs_f64(),
            v["usage"]["prompt_tokens"],
            v["timings"]["prompt_per_second"].as_f64().unwrap_or(0.0),
            v["usage"]["completion_tokens"],
            v["timings"]["predicted_per_second"].as_f64().unwrap_or(0.0)
        ));
        #[cfg(debug_assertions)]
        crate::applog::info(format!("llm raw: {}", content.chars().take(1500).collect::<String>()));
        parse_json_loose(&content)
    }
}

/// Parse JSON, tolerating code fences or text around it (cloud models).
pub fn parse_json_loose(s: &str) -> Result<Value> {
    if let Ok(v) = serde_json::from_str(s) {
        return Ok(v);
    }
    let start = s.find('{').ok_or_else(|| anyhow!("AI не вернул JSON"))?;
    let end = s.rfind('}').ok_or_else(|| anyhow!("AI не вернул JSON"))?;
    serde_json::from_str(&s[start..=end]).map_err(|e| anyhow!("AI вернул некорректный JSON: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loose_json() {
        assert_eq!(parse_json_loose("{\"a\":1}").unwrap()["a"], 1);
        assert_eq!(parse_json_loose("```json\n{\"a\":2}\n```").unwrap()["a"], 2);
        assert!(parse_json_loose("нет").is_err());
    }
}
