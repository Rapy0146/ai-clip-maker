//! DEVELOPMENT ONLY (not compiled into release builds).
//!
//! Runs the real backend as a tiny local HTTP server so the UI can be tested
//! end-to-end in an ordinary browser (see src/dev/bridgeShim.ts):
//!   POST /invoke/<command>   JSON args → JSON result (or 400 + error text)
//!   GET  /file?path=…        local file with HTTP Range support (video seeking)
//! Start: CLIPMAKER_BRIDGE=1 cargo run   (listens on 127.0.0.1:1421 only)

use crate::commands as c;
use crate::jobs::JobManager;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

fn arg<T: DeserializeOwned>(v: &Value, k: &str) -> Result<T, String> {
    serde_json::from_value(v.get(k).cloned().unwrap_or(Value::Null)).map_err(|e| format!("argument {k}: {e}"))
}

fn ok<T: serde::Serialize>(r: Result<T, String>) -> Result<Value, String> {
    r.map(|v| serde_json::to_value(v).unwrap_or(Value::Null))
}

async fn dispatch(mgr: &Arc<JobManager>, cmd: &str, a: Value) -> Result<Value, String> {
    match cmd {
        "app_info" => ok(c::app_info().await),
        "settings_load" => ok(c::settings_load().await),
        "settings_save" => ok(c::settings_save(arg(&a, "data")?).await),
        "project_list" => ok(c::project_list().await),
        "project_load" => ok(c::project_load(arg(&a, "id")?).await),
        "project_save" => ok(c::project_save(arg(&a, "id")?, arg(&a, "data")?).await),
        "project_close" => ok(c::project_close(arg(&a, "id")?).await),
        "project_trash" => ok(c::project_trash(arg(&a, "id")?).await),
        "cache_size" => ok(c::cache_size(arg(&a, "projectId")?).await),
        "cache_clear" => ok(c::cache_clear(arg(&a, "projectId")?).await),
        "media_probe" => ok(c::media_probe(arg(&a, "path")?).await),
        "media_thumbnail" => ok(c::media_thumbnail(arg(&a, "projectId")?, arg(&a, "mediaId")?, arg(&a, "path")?, arg(&a, "at")?).await),
        "path_exists" => Ok(json!(c::path_exists(arg(&a, "path")?))),
        "job_proxy" => ok(c::job_proxy_impl(mgr, arg(&a, "projectId")?, arg(&a, "mediaId")?, arg(&a, "title")?, arg(&a, "info")?, arg(&a, "maxHeight")?)),
        "yt_info" => ok(c::yt_info(arg(&a, "url")?, arg(&a, "cookiesBrowser")?).await),
        "job_yt_download" => ok(c::job_yt_download_impl(mgr, arg(&a, "projectId")?, arg(&a, "url")?, arg(&a, "height")?, arg(&a, "title")?, arg(&a, "cookiesBrowser")?)),
        "job_export" => ok(c::job_export_impl(mgr, arg(&a, "projectId")?, arg(&a, "clipId")?, arg(&a, "title")?, arg(&a, "outputDir")?, arg(&a, "fileStem")?, arg(&a, "spec")?)),
        "models_status" => ok(c::models_status().await),
        "job_model_download" => ok(c::job_model_download_impl(mgr, arg(&a, "id")?)),
        "model_delete" => ok(c::model_delete(arg(&a, "id")?).await),
        "open_privacy_settings" => ok(c::open_privacy_settings().await),
        "job_transcribe" => ok(c::job_transcribe_impl(mgr, arg(&a, "projectId")?, arg(&a, "mediaId")?, arg(&a, "title")?, arg(&a, "sourcePath")?, arg(&a, "duration")?, arg(&a, "language")?, arg(&a, "modelId")?)),
        "transcript_load" => ok(c::transcript_load(arg(&a, "projectId")?, arg(&a, "mediaId")?).await),
        "transcript_save" => ok(c::transcript_save(arg(&a, "projectId")?, arg(&a, "transcript")?).await),
        "job_highlights" => ok(c::job_highlights_impl(mgr, arg(&a, "projectId")?, arg(&a, "mediaId")?, arg(&a, "title")?, arg(&a, "options")?, arg(&a, "ai")?)),
        "job_search_moment" => ok(c::job_search_moment_impl(mgr, arg(&a, "projectId")?, arg(&a, "mediaId")?, arg(&a, "query")?, arg(&a, "duration")?, arg(&a, "defaultRange")?, arg(&a, "ai")?)),
        "job_clip_texts" => ok(c::job_clip_texts_impl(mgr, arg(&a, "projectId")?, arg(&a, "clipId")?, arg(&a, "title")?, arg(&a, "text")?, arg(&a, "language")?, arg(&a, "ai")?)),
        "secret_set" => ok(c::secret_set(arg(&a, "key")?).await),
        "secret_exists" => ok(c::secret_exists().await),
        "secret_delete" => ok(c::secret_delete().await),
        "ai_test" => ok(c::ai_test(arg(&a, "ai")?).await),
        "job_vision" => ok(c::job_vision_impl(mgr, arg(&a, "projectId")?, arg(&a, "clipId")?, arg(&a, "title")?, arg(&a, "videoPath")?, arg(&a, "segments")?, arg(&a, "fps")?)),
        "vision_load" => ok(c::vision_load(arg(&a, "projectId")?, arg(&a, "clipId")?).await),
        "branding_import" => ok(c::branding_import(arg(&a, "projectId")?, arg(&a, "path")?).await),
        "library_get" => ok(c::library_get(arg(&a, "key")?).await),
        "library_set" => ok(c::library_set(arg(&a, "key")?, arg(&a, "value")?).await),
        "library_store_image" => ok(c::library_store_image(arg(&a, "path")?).await),
        "job_overlay_ai" => ok(c::job_overlay_ai_impl(mgr, arg(&a, "projectId")?, arg(&a, "clipId")?, arg(&a, "command")?, arg(&a, "kind")?, arg(&a, "clipDuration")?, arg(&a, "ai")?)),
        "llm_unload" => ok(c::llm_unload().await),
        "save_text_file" => ok(c::save_text_file(arg(&a, "path")?, arg(&a, "content")?).await),
        "jobs_list" => Ok(serde_json::to_value(mgr.list()).unwrap()),
        "job_pause" => ok(mgr.pause(&arg::<String>(&a, "id")?).map_err(|e| e.to_string())),
        "job_resume" => ok(mgr.resume(&arg::<String>(&a, "id")?).map_err(|e| e.to_string())),
        "job_cancel" => ok(mgr.cancel(&arg::<String>(&a, "id")?).map_err(|e| e.to_string())),
        "jobs_clear_finished" => {
            mgr.clear_finished();
            Ok(Value::Null)
        }
        _ => Err(format!("unknown command {cmd}")),
    }
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

async fn respond(s: &mut TcpStream, code: &str, ctype: &str, extra: &str, body: &[u8]) -> std::io::Result<()> {
    let head = format!(
        "HTTP/1.1 {code}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nConnection: close\r\n{extra}\r\n",
        body.len()
    );
    s.write_all(head.as_bytes()).await?;
    s.write_all(body).await
}

async fn serve_file(s: &mut TcpStream, path: &str, range: Option<&str>) -> std::io::Result<()> {
    let mut f = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return respond(s, "404 Not Found", "text/plain", "", b"not found").await,
    };
    let len = f.metadata().await?.len();
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    let ctype = match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webm" => "video/webm",
        _ => "application/octet-stream",
    };
    let (start, end) = match range.and_then(|r| r.strip_prefix("bytes=")) {
        Some(r) => {
            let (a, b) = r.split_once('-').unwrap_or((r, ""));
            let a: u64 = a.parse().unwrap_or(0);
            let b: u64 = b.parse().unwrap_or(len.saturating_sub(1)).min(len.saturating_sub(1));
            (a, b.min(a + 4 * 1024 * 1024 - 1))
        }
        None => (0, len.saturating_sub(1)),
    };
    let n = (end + 1).saturating_sub(start);
    f.seek(std::io::SeekFrom::Start(start)).await?;
    let mut buf = vec![0u8; n as usize];
    f.read_exact(&mut buf).await?;
    let (code, extra) = if range.is_some() {
        ("206 Partial Content", format!("Accept-Ranges: bytes\r\nContent-Range: bytes {start}-{end}/{len}\r\n"))
    } else {
        ("200 OK", "Accept-Ranges: bytes\r\n".to_string())
    };
    respond(s, code, ctype, &extra, &buf).await
}

async fn handle(mgr: Arc<JobManager>, mut s: TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 65536];
    let header_end = loop {
        let n = s.read(&mut tmp).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let mut lines = head.lines();
    let first = lines.next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/").to_string();
    let mut clen = 0usize;
    let mut range = None;
    for l in lines {
        let lower = l.to_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            clen = v.trim().parse().unwrap_or(0);
        }
        if lower.starts_with("range:") {
            range = Some(l[6..].trim().to_string());
        }
    }
    while buf.len() < header_end + clen {
        let n = s.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body = &buf[header_end..];

    if method == "OPTIONS" {
        return respond(&mut s, "204 No Content", "text/plain", "Access-Control-Allow-Methods: GET, POST\r\n", b"").await;
    }
    if let Some(cmd) = target.strip_prefix("/invoke/") {
        let args: Value = serde_json::from_slice(body).unwrap_or(json!({}));
        return match dispatch(&mgr, cmd, args).await {
            Ok(v) => respond(&mut s, "200 OK", "application/json", "", v.to_string().as_bytes()).await,
            Err(e) => respond(&mut s, "400 Bad Request", "application/json", "", json!(e).to_string().as_bytes()).await,
        };
    }
    if let Some(q) = target.strip_prefix("/file?path=") {
        return serve_file(&mut s, &pct_decode(q), range.as_deref()).await;
    }
    respond(&mut s, "404 Not Found", "text/plain", "", b"?").await
}

pub fn run() {
    tauri::async_runtime::block_on(async {
        crate::paths::ensure_base_dirs().expect("dirs");
        crate::llm::kill_orphan();
        let mgr = JobManager::new(None);
        let l = TcpListener::bind("127.0.0.1:1421").await.expect("bind 127.0.0.1:1421");
        println!("dev bridge listening on http://127.0.0.1:1421");
        loop {
            if let Ok((s, _)) = l.accept().await {
                let m = mgr.clone();
                tokio::spawn(async move {
                    let _ = handle(m, s).await;
                });
            }
        }
    });
}
