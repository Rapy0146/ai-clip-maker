//! Commands the UI can call (`invoke("name", {...})`).

use crate::export::{self, ExportSpec};
use crate::jobs::{JobInfo, JobManager, JobSpec, Lane};
use crate::media::{self, MediaInfo};
use crate::project::{self, LoadedProject, ProjectSummary};
use crate::{paths, tools, youtube};
use serde::Serialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::State;

type R<T> = Result<T, String>;
fn err(e: anyhow::Error) -> String {
    format!("{e:#}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub app_root: String,
    pub projects_dir: String,
    pub exports_dir: String,
    pub library_dir: String,
    pub capabilities: tools::Capabilities,
}

#[tauri::command]
pub async fn app_info() -> R<AppInfo> {
    crate::applog::info("ui connected");
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        app_root: paths::app_root().display().to_string(),
        projects_dir: paths::projects_dir().display().to_string(),
        exports_dir: paths::exports_dir().display().to_string(),
        library_dir: paths::library_dir().display().to_string(),
        capabilities: tools::capabilities().await,
    })
}

// ---------- settings ----------

#[tauri::command]
pub async fn settings_load() -> R<Value> {
    match std::fs::read_to_string(paths::settings_file()) {
        Ok(t) => Ok(serde_json::from_str(&t).unwrap_or(json!({}))),
        Err(_) => Ok(json!({})),
    }
}

#[tauri::command]
pub async fn settings_save(data: Value) -> R<()> {
    let bytes = serde_json::to_vec_pretty(&data).map_err(|e| e.to_string())?;
    paths::write_atomic(&paths::settings_file(), &bytes).map_err(err)
}

// ---------- projects ----------

#[tauri::command]
pub async fn project_list() -> R<Vec<ProjectSummary>> {
    project::list().map_err(err)
}

#[tauri::command]
pub async fn project_load(id: String) -> R<LoadedProject> {
    project::load(&id).map_err(err)
}

#[tauri::command]
pub async fn project_save(id: String, data: Value) -> R<()> {
    project::save(&id, &data).map_err(err)
}

#[tauri::command]
pub async fn project_close(id: String) -> R<()> {
    project::close(&id).map_err(err)
}

#[tauri::command]
pub async fn project_trash(id: String) -> R<()> {
    project::trash(&id).map_err(err)
}

#[tauri::command]
pub async fn cache_size(project_id: Option<String>) -> R<u64> {
    project::cache_size(project_id.as_deref()).map_err(err)
}

#[tauri::command]
pub async fn cache_clear(project_id: Option<String>) -> R<()> {
    project::cache_clear(project_id.as_deref()).map_err(err)
}

// ---------- media ----------

#[tauri::command]
pub async fn media_probe(path: String) -> R<MediaInfo> {
    media::probe(&PathBuf::from(path)).await.map_err(err)
}

#[tauri::command]
pub async fn media_thumbnail(project_id: String, media_id: String, path: String, at: f64) -> R<String> {
    paths::validate_id(&media_id).map_err(err)?;
    let out = paths::project_cache_dir(&project_id).map_err(err)?.join("thumbs").join(format!("{media_id}.jpg"));
    media::thumbnail(&PathBuf::from(path), &out, at).await.map_err(err)?;
    Ok(out.display().to_string())
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    PathBuf::from(path).exists()
}

#[tauri::command]
pub fn job_proxy(
    mgr: State<'_, Arc<JobManager>>,
    project_id: String,
    media_id: String,
    title: String,
    info: MediaInfo,
    max_height: u32,
) -> R<String> {
    job_proxy_impl(&mgr, project_id, media_id, title, info, max_height)
}

pub fn job_proxy_impl(mgr: &Arc<JobManager>, project_id: String, media_id: String, title: String, info: MediaInfo, max_height: u32) -> R<String> {
    paths::validate_id(&media_id).map_err(err)?;
    let out = paths::project_cache_dir(&project_id).map_err(err)?.join("proxy").join(format!("{media_id}.mp4"));
    let spec = JobSpec { kind: "proxy", title: format!("Подготовка: {title}"), project_id: Some(project_id), ref_id: Some(media_id), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        media::make_proxy(&ctx, &PathBuf::from(&info.path), &out, info.duration, info.fps, info.height, max_height).await?;
        Ok(json!({ "proxyPath": out.display().to_string() }))
    }))
}

// ---------- YouTube ----------

#[tauri::command]
pub async fn yt_info(url: String, cookies_browser: Option<String>) -> R<youtube::YtInfo> {
    youtube::info(&url, cookies_browser.as_deref()).await.map_err(err)
}

#[tauri::command]
pub fn job_yt_download(mgr: State<'_, Arc<JobManager>>, project_id: String, url: String, height: u32, title: String, cookies_browser: Option<String>) -> R<String> {
    job_yt_download_impl(&mgr, project_id, url, height, title, cookies_browser)
}

pub fn job_yt_download_impl(mgr: &Arc<JobManager>, project_id: String, url: String, height: u32, title: String, cookies_browser: Option<String>) -> R<String> {
    youtube::validate_url(&url).map_err(err)?;
    let dir = paths::project_source_dir(&project_id).map_err(err)?;
    let spec = JobSpec { kind: "download", title: format!("Загрузка: {title}"), project_id: Some(project_id), ref_id: Some(url.clone()), lane: Lane::Network };
    Ok(mgr.submit(spec, move |ctx| async move {
        let path = youtube::download(&ctx, &url, height, &dir, cookies_browser.as_deref()).await?;
        Ok(json!({ "path": path.display().to_string(), "url": url }))
    }))
}

// ---------- export ----------

#[tauri::command]
pub fn job_export(
    mgr: State<'_, Arc<JobManager>>,
    project_id: String,
    clip_id: String,
    title: String,
    output_dir: String,
    file_stem: String,
    spec: ExportSpec,
) -> R<String> {
    job_export_impl(&mgr, project_id, clip_id, title, output_dir, file_stem, spec)
}

pub fn job_export_impl(mgr: &Arc<JobManager>, project_id: String, clip_id: String, title: String, output_dir: String, file_stem: String, spec: ExportSpec) -> R<String> {
    export::validate(&spec).map_err(err)?;
    let dir = PathBuf::from(&output_dir);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку экспорта: {e}"))?;
    let stem = paths::sanitize_filename(&file_stem);
    let job = JobSpec { kind: "export", title: format!("Экспорт: {title}"), project_id: Some(project_id), ref_id: Some(clip_id), lane: Lane::Heavy };
    Ok(mgr.submit(job, move |ctx| async move {
        // Pick the final name when the job actually starts, so queued jobs
        // with the same name don't collide.
        let out = paths::unique_path(&dir, &stem, "mp4");
        let path = export::render(&ctx, &spec, &out).await?;
        let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        Ok(json!({ "path": path.display().to_string(), "size": size }))
    }))
}

// ---------- jobs ----------

#[tauri::command]
pub fn jobs_list(mgr: State<'_, Arc<JobManager>>) -> Vec<JobInfo> {
    mgr.list()
}

#[tauri::command]
pub fn job_pause(mgr: State<'_, Arc<JobManager>>, id: String) -> R<()> {
    mgr.pause(&id).map_err(err)
}

#[tauri::command]
pub fn job_resume(mgr: State<'_, Arc<JobManager>>, id: String) -> R<()> {
    mgr.resume(&id).map_err(err)
}

#[tauri::command]
pub fn job_cancel(mgr: State<'_, Arc<JobManager>>, id: String) -> R<()> {
    mgr.cancel(&id).map_err(err)
}

#[tauri::command]
pub fn jobs_clear_finished(mgr: State<'_, Arc<JobManager>>) {
    mgr.clear_finished()
}
