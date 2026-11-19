//! Downloading videos by link via yt-dlp.
//!
//! Only content the user has the right to save. yt-dlp itself refuses DRM
//! protected media; we never pass cookies or anything to bypass paywalls.

use crate::jobs::JobCtx;
use crate::tools;
use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct YtInfo {
    pub id: String,
    pub title: String,
    pub duration: f64,
    pub uploader: Option<String>,
    pub thumbnail: Option<String>,
    pub webpage_url: String,
    /// Available video heights, highest first.
    pub heights: Vec<u32>,
    /// Heights available as H.264 (play instantly, no conversion needed).
    pub h264_heights: Vec<u32>,
}

/// Browsers yt-dlp can read the user's YouTube login from (opt-in setting).
pub const COOKIE_BROWSERS: &[&str] = &["safari", "chrome", "firefox", "brave", "edge", "chromium", "opera", "vivaldi"];

fn cookie_args(browser: Option<&str>) -> Result<Vec<String>> {
    match browser {
        None | Some("") => Ok(vec![]),
        Some(b) if COOKIE_BROWSERS.contains(&b) => Ok(vec!["--cookies-from-browser".into(), b.into()]),
        Some(b) => bail!("Неизвестный браузер: {b}"),
    }
}

/// Turn yt-dlp's English errors into actionable Russian ones.
fn explain(err: &str) -> String {
    let e = err.replace("ERROR: ", "");
    if e.contains("not a bot") || e.contains("Sign in to confirm") {
        return "YouTube попросил подтвердить, что вы не бот, и не отдаёт видео анонимно. \
Включите в Настройках → YouTube «Использовать вход из браузера» (нужно быть залогиненным в YouTube в этом браузере) \
или загрузите видео файлом."
            .into();
    }
    if e.contains("Cookies.binarycookies") || (e.contains("Operation not permitted") && e.contains("Safari")) {
        return "NEED_FULL_DISK_ACCESS: Чтобы использовать вход из Safari, разрешите приложению «Полный доступ к диску»: \
Системные настройки → Конфиденциальность и безопасность → Полный доступ к диску → включите «AI Clip Maker», затем перезапустите приложение."
            .into();
    }
    if e.contains("cookies") && (e.contains("could not") || e.contains("Operation not permitted") || e.contains("failed")) {
        return format!("Не удалось прочитать вход из браузера. Подробности: {e}");
    }
    if e.contains("Private video") {
        return "Это приватное видео — его нельзя загрузить.".into();
    }
    if e.contains("Video unavailable") {
        return "Видео недоступно (удалено или ограничено в вашем регионе).".into();
    }
    if e.contains("members-only") || e.contains("Join this channel") {
        return "Видео только для спонсоров канала — загрузка не поддерживается.".into();
    }
    e
}

pub fn validate_url(url: &str) -> Result<()> {
    let u = url.trim();
    if !(u.starts_with("https://") || u.starts_with("http://")) || u.contains(char::is_whitespace) {
        bail!("Вставьте ссылку, начинающуюся с https://");
    }
    Ok(())
}

pub async fn info(url: &str, cookies_browser: Option<&str>) -> Result<YtInfo> {
    validate_url(url)?;
    let ytdlp = tools::require("yt-dlp")?;
    let fut = tokio::process::Command::new(ytdlp)
        .args(["-J", "--no-playlist", "--no-warnings"])
        .args(cookie_args(cookies_browser)?)
        .args(["--", url.trim()])
        .output();
    let out = tokio::time::timeout(Duration::from_secs(90), fut)
        .await
        .map_err(|_| anyhow!("YouTube не ответил за 90 секунд. Проверьте интернет."))??;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let line = err.lines().filter(|l| l.contains("ERROR")).last().unwrap_or(err.trim());
        bail!("Не удалось получить информацию о видео. {}", explain(line));
    }
    let j: Value = serde_json::from_slice(&out.stdout).context("Некорректный ответ yt-dlp")?;
    parse_info(&j)
}

fn parse_info(j: &Value) -> Result<YtInfo> {
    if j["_type"] == "playlist" {
        bail!("Это ссылка на плейлист. Вставьте ссылку на одно видео.");
    }
    if j["is_live"].as_bool().unwrap_or(false) || j["live_status"] == "is_upcoming" {
        bail!("Прямые трансляции и запланированные эфиры загрузить нельзя.");
    }
    let mut heights = Vec::new();
    let mut h264 = Vec::new();
    for f in j["formats"].as_array().into_iter().flatten() {
        let vcodec = f["vcodec"].as_str().unwrap_or("none");
        if vcodec == "none" {
            continue;
        }
        if f["has_drm"].as_bool().unwrap_or(false) {
            continue;
        }
        if let Some(h) = f["height"].as_u64() {
            let h = h as u32;
            if h >= 144 && !heights.contains(&h) {
                heights.push(h);
            }
            if vcodec.starts_with("avc1") && !h264.contains(&h) {
                h264.push(h);
            }
        }
    }
    heights.sort_unstable_by(|a, b| b.cmp(a));
    h264.sort_unstable_by(|a, b| b.cmp(a));
    if heights.is_empty() {
        bail!("Для этого видео нет доступных для загрузки форматов.");
    }
    Ok(YtInfo {
        id: j["id"].as_str().unwrap_or("").into(),
        title: j["title"].as_str().unwrap_or("Видео").into(),
        duration: j["duration"].as_f64().unwrap_or(0.0),
        uploader: j["uploader"].as_str().or(j["channel"].as_str()).map(String::from),
        thumbnail: j["thumbnail"].as_str().map(String::from),
        webpage_url: j["webpage_url"].as_str().unwrap_or("").into(),
        heights,
        h264_heights: h264,
    })
}

pub fn format_selector(height: u32) -> String {
    format!(
        "bv*[height<={h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b",
        h = height
    )
}

/// Download into `dir`, return the final file path.
pub async fn download(ctx: &JobCtx, url: &str, height: u32, dir: &Path, cookies_browser: Option<&str>) -> Result<PathBuf> {
    validate_url(url)?;
    let ytdlp = tools::require("yt-dlp")?;
    let ffmpeg = tools::require("ffmpeg")?;
    std::fs::create_dir_all(dir)?;
    let mut cmd = tokio::process::Command::new(ytdlp);
    cmd.args(["--no-playlist", "--newline", "--progress", "--no-mtime", "--no-part"])
        .args(cookie_args(cookies_browser)?)
        .args(["-f", &format_selector(height)])
        .args(["--merge-output-format", "mp4"])
        .arg("--ffmpeg-location")
        .arg(ffmpeg.parent().unwrap_or(Path::new("/")))
        .arg("-o")
        .arg(dir.join("%(title).70B [%(id)s].%(ext)s"))
        .args([
            "--progress-template",
            "download:PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s",
            "--print", "before_dl:FMT|%(format_id)s",
            "--print", "after_move:FINAL|%(filepath)s",
            "--", url.trim(),
        ]);

    #[derive(Default)]
    struct St {
        phases: u32,
        phase: u32,
        last_bytes: f64,
        final_path: Option<String>,
    }
    let st = Arc::new(Mutex::new(St { phases: 1, ..Default::default() }));
    let st2 = st.clone();
    let c = ctx.clone();
    ctx.progress_msg(0.0, "Подключение…");
    let res = ctx.run(cmd, move |line| {
        let mut s = st2.lock().unwrap();
        if let Some(f) = line.strip_prefix("FMT|") {
            s.phases = if f.contains('+') { 2 } else { 1 };
        } else if let Some(p) = line.strip_prefix("FINAL|") {
            s.final_path = Some(p.trim().to_string());
        } else if let Some(p) = line.strip_prefix("PROG|") {
            let parts: Vec<f64> = p.split('|').map(|v| v.parse::<f64>().unwrap_or(0.0)).collect();
            let (done, total, est, speed) = (parts[0], parts.get(1).copied().unwrap_or(0.0), parts.get(2).copied().unwrap_or(0.0), parts.get(3).copied().unwrap_or(0.0));
            if done + 1.0 < s.last_bytes && s.phase + 1 < s.phases {
                s.phase += 1; // next stream (audio) started
            }
            s.last_bytes = done;
            let t = if total > 0.0 { total } else { est };
            if t > 0.0 {
                let frac = (done / t).min(1.0);
                let overall = (s.phase as f64 + frac) / s.phases as f64 * 0.97;
                let what = if s.phases == 2 && s.phase == 0 { "видео" } else if s.phases == 2 { "аудио" } else { "файл" };
                c.progress_msg(overall, format!("Загрузка ({what}) {:.0}% · {:.1} МБ/с", frac * 100.0, speed / 1_048_576.0));
            }
        } else if line.contains("[Merger]") {
            c.progress_msg(0.98, "Объединение дорожек…");
        }
    })
    .await;
    if let Err(e) = res {
        return Err(anyhow!(explain(&format!("{e:#}"))));
    }

    let path = st.lock().unwrap().final_path.clone().ok_or_else(|| anyhow!("yt-dlp не сообщил путь к файлу"))?;
    let p = PathBuf::from(path);
    if !p.is_file() {
        bail!("Загруженный файл не найден: {}", p.display());
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_bad_urls() {
        assert!(validate_url("youtube.com/watch?v=1").is_err());
        assert!(validate_url("https://youtu.be/abc").is_ok());
    }

    #[test]
    fn parses_formats() {
        let j = json!({"id": "x", "title": "T", "duration": 61.0, "formats": [
            {"vcodec": "avc1.64001F", "height": 720},
            {"vcodec": "vp09.00", "height": 2160},
            {"vcodec": "none", "acodec": "mp4a"},
            {"vcodec": "avc1.4d401e", "height": 720}
        ]});
        let i = parse_info(&j).unwrap();
        assert_eq!(i.heights, vec![2160, 720]);
        assert_eq!(i.h264_heights, vec![720]);
    }

    #[test]
    fn cookie_browser_allowlist() {
        assert!(cookie_args(None).unwrap().is_empty());
        assert_eq!(cookie_args(Some("safari")).unwrap(), vec!["--cookies-from-browser", "safari"]);
        assert!(cookie_args(Some("safari; rm -rf /")).is_err());
    }

    #[test]
    fn explains_safari_permission() {
        let m = explain("ERROR: [Errno 1] Operation not permitted: '/Users/x/Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies'");
        assert!(m.starts_with("NEED_FULL_DISK_ACCESS"));
    }

    #[test]
    fn explains_bot_check() {
        assert!(explain("ERROR: [youtube] x: Sign in to confirm you’re not a bot.").contains("Настройках"));
    }

    #[test]
    fn rejects_live() {
        let j = json!({"is_live": true, "formats": []});
        assert!(parse_info(&j).is_err());
    }
}
