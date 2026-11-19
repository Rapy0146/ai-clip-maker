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

/// Opens System Settings → Privacy → Full Disk Access (needed to read the Safari login).
#[tauri::command]
pub async fn open_privacy_settings() -> R<()> {
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles")
        .status()
        .map_err(|e| e.to_string())?;
    Ok(())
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

// ---------- AI models ----------

#[tauri::command]
pub async fn models_status() -> R<Vec<crate::models::ModelStatus>> {
    Ok(crate::models::status())
}

#[tauri::command]
pub fn job_model_download(mgr: State<'_, Arc<JobManager>>, id: String) -> R<String> {
    job_model_download_impl(&mgr, id)
}

pub fn job_model_download_impl(mgr: &Arc<JobManager>, id: String) -> R<String> {
    let m = crate::models::spec(&id).map_err(err)?;
    let spec = JobSpec { kind: "model", title: format!("Модель: {}", m.name), project_id: None, ref_id: Some(id), lane: Lane::Network };
    Ok(mgr.submit(spec, move |ctx| async move {
        let p = crate::models::download(&ctx, m).await?;
        Ok(json!({ "path": p.display().to_string() }))
    }))
}

#[tauri::command]
pub async fn model_delete(id: String) -> R<()> {
    crate::models::delete(&id).map_err(err)
}

// ---------- transcription & AI ----------

#[derive(serde::Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    /// "local" (llama.cpp on this Mac) or "openai" (OpenAI-compatible cloud API).
    pub provider: String,
    pub llm_model: String,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub cloud_model: Option<String>,
}

const KEYCHAIN_SERVICE: &str = "AI Clip Maker";
const KEYCHAIN_ACCOUNT: &str = "cloud-api-key";

fn keychain() -> anyhow::Result<keyring::Entry> {
    Ok(keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)?)
}

fn make_llm(cfg: &AiConfig) -> R<crate::llm::Llm> {
    match cfg.provider.as_str() {
        "local" => Ok(crate::llm::Llm::new(crate::llm::Provider::Local { model_id: cfg.llm_model.clone() })),
        "openai" => {
            let base_url = cfg.base_url.clone().filter(|u| u.starts_with("https://") || u.starts_with("http://127.0.0.1") || u.starts_with("http://localhost"))
                .ok_or("Укажите адрес API (https://…)")?;
            let model = cfg.cloud_model.clone().filter(|m| !m.trim().is_empty()).ok_or("Укажите название модели облачного API")?;
            let api_key = keychain().and_then(|e| Ok(e.get_password()?)).map_err(|_| "API-ключ не задан. Добавьте его в Настройках → Облачный AI.".to_string())?;
            Ok(crate::llm::Llm::new(crate::llm::Provider::OpenAi { base_url, model, api_key }))
        }
        other => Err(format!("Неизвестный AI-провайдер: {other}")),
    }
}

/// Store the cloud API key in the macOS Keychain (never in files).
#[tauri::command]
pub async fn secret_set(key: String) -> R<()> {
    let k = key.trim();
    if k.is_empty() {
        return Err("Пустой ключ".into());
    }
    keychain().and_then(|e| Ok(e.set_password(k)?)).map_err(err)
}

#[tauri::command]
pub async fn secret_exists() -> R<bool> {
    Ok(keychain().and_then(|e| Ok(e.get_password()?)).is_ok())
}

#[tauri::command]
pub async fn secret_delete() -> R<()> {
    match keychain().and_then(|e| Ok(e.delete_credential()?)) {
        Ok(()) => Ok(()),
        Err(e) if e.to_string().contains("No matching") => Ok(()),
        Err(e) => Err(err(e)),
    }
}

/// Quick round-trip to check the cloud settings work.
#[tauri::command]
pub async fn ai_test(ai: AiConfig) -> R<String> {
    let llm = make_llm(&ai)?;
    let schema = json!({"type": "object", "properties": {"ok": {"type": "string"}}, "required": ["ok"], "additionalProperties": false});
    let v = llm.json(None, "Answer with JSON only.", "Reply with {\"ok\": \"да\"}", &schema, 20).await.map_err(err)?;
    Ok(v["ok"].as_str().unwrap_or("").to_string())
}

fn load_words(project_id: &str, media_id: &str) -> anyhow::Result<crate::transcribe::Transcript> {
    crate::transcribe::load(project_id, media_id)?.ok_or_else(|| anyhow::anyhow!("Сначала распознайте речь в этом видео"))
}

#[tauri::command]
pub fn job_transcribe(
    mgr: State<'_, Arc<JobManager>>,
    project_id: String,
    media_id: String,
    title: String,
    source_path: String,
    duration: f64,
    language: String,
    model_id: String,
) -> R<String> {
    job_transcribe_impl(&mgr, project_id, media_id, title, source_path, duration, language, model_id)
}

#[allow(clippy::too_many_arguments)]
pub fn job_transcribe_impl(
    mgr: &Arc<JobManager>,
    project_id: String,
    media_id: String,
    title: String,
    source_path: String,
    duration: f64,
    language: String,
    model_id: String,
) -> R<String> {
    crate::models::require(&model_id).map_err(err)?;
    paths::validate_id(&media_id).map_err(err)?;
    let spec = JobSpec { kind: "transcribe", title: format!("Распознавание речи: {title}"), project_id: Some(project_id.clone()), ref_id: Some(media_id.clone()), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        let o = crate::transcribe::Options { project_id, media_id, source: PathBuf::from(source_path), duration, language, model_id };
        let t = crate::transcribe::run(&ctx, o).await?;
        Ok(json!({ "words": t.words.len(), "language": t.language }))
    }))
}

#[tauri::command]
pub async fn transcript_load(project_id: String, media_id: String) -> R<Option<crate::transcribe::Transcript>> {
    crate::transcribe::load(&project_id, &media_id).map_err(err)
}

#[tauri::command]
pub async fn transcript_save(project_id: String, transcript: crate::transcribe::Transcript) -> R<()> {
    crate::transcribe::save(&project_id, &transcript).map_err(err)
}

#[tauri::command]
pub fn job_highlights(mgr: State<'_, Arc<JobManager>>, project_id: String, media_id: String, title: String, options: crate::ai::HighlightOptions, ai: AiConfig) -> R<String> {
    job_highlights_impl(&mgr, project_id, media_id, title, options, ai)
}

pub fn job_highlights_impl(mgr: &Arc<JobManager>, project_id: String, media_id: String, title: String, options: crate::ai::HighlightOptions, ai: AiConfig) -> R<String> {
    let llm = make_llm(&ai)?;
    if ai.provider == "local" {
        crate::models::require(&ai.llm_model).map_err(err)?;
    }
    crate::applog::info(format!("highlights via {}", llm.label()));
    let spec = JobSpec { kind: "highlights", title: format!("Поиск хайлайтов: {title}"), project_id: Some(project_id.clone()), ref_id: Some(media_id.clone()), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        let t = load_words(&project_id, &media_id)?;
        let wav = crate::transcribe::audio_path(&project_id, &media_id)?;
        let env = crate::transcribe::loudness_envelope(&wav, 0.25).ok();
        let mut o = options;
        if o.language.is_empty() {
            o.language = t.language.clone();
        }
        let hs = crate::ai::find_highlights(&ctx, &llm, &t.words, env.as_deref(), &o).await?;
        Ok(json!({ "highlights": hs, "options": { "minDuration": o.min_duration, "maxDuration": o.max_duration, "count": o.count } }))
    }))
}

#[tauri::command]
pub fn job_search_moment(mgr: State<'_, Arc<JobManager>>, project_id: String, media_id: String, query: String, duration: f64, default_range: (f64, f64), ai: AiConfig) -> R<String> {
    job_search_moment_impl(&mgr, project_id, media_id, query, duration, default_range, ai)
}

pub fn job_search_moment_impl(mgr: &Arc<JobManager>, project_id: String, media_id: String, query: String, duration: f64, default_range: (f64, f64), ai: AiConfig) -> R<String> {
    let llm = make_llm(&ai)?;
    if query.trim().is_empty() {
        return Err("Опишите, какой момент найти".into());
    }
    let short: String = query.chars().take(40).collect();
    let spec = JobSpec { kind: "search", title: format!("AI-поиск: {short}"), project_id: Some(project_id.clone()), ref_id: Some(media_id.clone()), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        let t = load_words(&project_id, &media_id)?;
        let (q, hs) = crate::ai::search_moment(&ctx, &llm, &t.words, &query, duration, default_range).await?;
        Ok(json!({ "query": query, "parsed": q, "highlights": hs }))
    }))
}

#[tauri::command]
pub fn job_clip_texts(mgr: State<'_, Arc<JobManager>>, project_id: String, clip_id: String, title: String, text: String, language: String, ai: AiConfig) -> R<String> {
    job_clip_texts_impl(&mgr, project_id, clip_id, title, text, language, ai)
}

pub fn job_clip_texts_impl(mgr: &Arc<JobManager>, project_id: String, clip_id: String, title: String, text: String, language: String, ai: AiConfig) -> R<String> {
    let llm = make_llm(&ai)?;
    if text.trim().chars().count() < 20 {
        return Err("В клипе слишком мало речи для генерации текстов".into());
    }
    let spec = JobSpec { kind: "texts", title: format!("AI-тексты: {title}"), project_id: Some(project_id), ref_id: Some(clip_id), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        let t = crate::ai::clip_texts(&ctx, &llm, &text, &language).await?;
        Ok(serde_json::to_value(t)?)
    }))
}

#[tauri::command]
pub async fn llm_unload() -> R<()> {
    crate::llm::shutdown().await;
    Ok(())
}

/// Write a text file chosen by the user in a save dialog (transcript export).
#[tauri::command]
pub async fn save_text_file(path: String, content: String) -> R<()> {
    let p = PathBuf::from(&path);
    if p.is_dir() {
        return Err("Выберите файл, а не папку".into());
    }
    std::fs::write(&p, content).map_err(|e| format!("Не удалось сохранить файл: {e}"))
}

// ---------- vertical reframing & branding ----------

#[tauri::command]
pub fn job_vision(mgr: State<'_, Arc<JobManager>>, project_id: String, clip_id: String, title: String, video_path: String, segments: Vec<export::Segment>, fps: f64) -> R<String> {
    job_vision_impl(&mgr, project_id, clip_id, title, video_path, segments, fps)
}

pub fn job_vision_impl(mgr: &Arc<JobManager>, project_id: String, clip_id: String, title: String, video_path: String, segments: Vec<export::Segment>, fps: f64) -> R<String> {
    paths::validate_id(&clip_id).map_err(err)?;
    tools::require("vision-helper").map_err(err)?;
    let spec = JobSpec { kind: "vision", title: format!("Поиск лиц: {title}"), project_id: Some(project_id.clone()), ref_id: Some(clip_id.clone()), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        crate::vision::analyze_clip(&ctx, &PathBuf::from(video_path), &segments, fps.clamp(1.0, 15.0), &project_id, &clip_id).await
    }))
}

#[tauri::command]
pub async fn vision_load(project_id: String, clip_id: String) -> R<Option<Value>> {
    crate::vision::load(&project_id, &clip_id).map_err(err)
}

/// Copy a picture into the project (as PNG, SVG rendered), return its info.
#[tauri::command]
pub async fn branding_import(project_id: String, path: String) -> R<Value> {
    let src = PathBuf::from(&path);
    if !src.is_file() {
        return Err("Файл не найден".into());
    }
    let id = uuid::Uuid::new_v4().to_string();
    let out = paths::project_dir(&project_id).map_err(err)?.join("branding").join(format!("{id}.png"));
    let (w, h) = crate::vision::rasterize(&src, &out, None).await.map_err(err)?;
    if w == 0 || h == 0 {
        return Err("Не удалось прочитать изображение".into());
    }
    let name = src.file_stem().and_then(|s| s.to_str()).unwrap_or("image").to_string();
    Ok(json!({ "path": out.display().to_string(), "w": w, "h": h, "name": name }))
}

/// Small JSON documents shared by all projects: subtitle styles, branding templates.
#[tauri::command]
pub async fn library_get(key: String) -> R<Value> {
    paths::validate_id(&key).map_err(err)?;
    let p = paths::library_dir().join(format!("{key}.json"));
    Ok(std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null))
}

#[tauri::command]
pub async fn library_set(key: String, value: Value) -> R<()> {
    paths::validate_id(&key).map_err(err)?;
    let p = paths::library_dir().join(format!("{key}.json"));
    paths::write_atomic(&p, &serde_json::to_vec_pretty(&value).map_err(|e| e.to_string())?).map_err(err)
}

/// Copy a branding picture into the shared library (for templates).
#[tauri::command]
pub async fn library_store_image(path: String) -> R<String> {
    let src = PathBuf::from(&path);
    let dir = paths::library_dir().join("branding");
    if src.starts_with(&dir) {
        return Ok(path);
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let out = dir.join(format!("{}.png", uuid::Uuid::new_v4()));
    std::fs::copy(&src, &out).map_err(|e| format!("Не удалось сохранить изображение: {e}"))?;
    Ok(out.display().to_string())
}

/// "Put the banner in the top right corner for the whole clip" → overlay settings.
#[tauri::command]
pub fn job_overlay_ai(mgr: State<'_, Arc<JobManager>>, project_id: String, clip_id: String, command: String, kind: String, clip_duration: f64, ai: AiConfig) -> R<String> {
    job_overlay_ai_impl(&mgr, project_id, clip_id, command, kind, clip_duration, ai)
}

pub fn job_overlay_ai_impl(mgr: &Arc<JobManager>, project_id: String, clip_id: String, command: String, kind: String, clip_duration: f64, ai: AiConfig) -> R<String> {
    let llm = make_llm(&ai)?;
    if command.trim().is_empty() {
        return Err("Опишите, где и когда показать элемент".into());
    }
    let short: String = command.chars().take(40).collect();
    let spec = JobSpec { kind: "overlay", title: format!("AI-размещение: {short}"), project_id: Some(project_id), ref_id: Some(clip_id), lane: Lane::Heavy };
    Ok(mgr.submit(spec, move |ctx| async move {
        let v = crate::ai::overlay_from_command(&ctx, &llm, &command, &kind, clip_duration).await?;
        Ok(v)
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
