//! Locating the external programs the app drives (ffmpeg, ffprobe, yt-dlp, …).
//!
//! Order: binaries bundled inside the .app (Contents/Resources/bin), then
//! Homebrew locations. GUI apps started from Finder don't inherit the shell
//! PATH, so we never rely on PATH alone.

use anyhow::{anyhow, Result};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

static BUNDLED_BIN: OnceLock<Option<PathBuf>> = OnceLock::new();

pub fn init(resource_dir: Option<PathBuf>) {
    let _ = BUNDLED_BIN.set(resource_dir.map(|d| d.join("bin")));
}

pub fn find(name: &str) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(Some(dir)) = BUNDLED_BIN.get() {
        candidates.push(dir.join(name));
    }
    if let Ok(dir) = std::env::var("CLIPMAKER_BIN") {
        candidates.push(PathBuf::from(dir).join(name));
    }
    // Development builds: engines built by scripts/build-ai-engines.sh.
    #[cfg(debug_assertions)]
    candidates.push(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/resources/bin")).join(name));
    candidates.push(PathBuf::from("/opt/homebrew/bin").join(name));
    candidates.push(PathBuf::from("/usr/local/bin").join(name));
    if let Ok(path) = std::env::var("PATH") {
        for p in path.split(':') {
            candidates.push(PathBuf::from(p).join(name));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Bundled fonts for subtitles (resources/fonts).
pub fn fonts_dir() -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = Vec::new();
    if let Some(Some(bin)) = BUNDLED_BIN.get() {
        if let Some(res) = bin.parent() {
            c.push(res.join("fonts"));
        }
    }
    #[cfg(debug_assertions)]
    c.push(PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/resources/fonts")));
    c.into_iter().find(|p| p.is_dir())
}

/// Does our ffmpeg have this filter? (cached)
pub fn has_filter(name: &str) -> bool {
    static FILTERS: OnceLock<String> = OnceLock::new();
    let list = FILTERS.get_or_init(|| {
        find("ffmpeg")
            .and_then(|p| std::process::Command::new(p).args(["-hide_banner", "-filters"]).output().ok())
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default()
    });
    list.lines().any(|l| l.split_whitespace().nth(1) == Some(name))
}

pub fn require(name: &str) -> Result<PathBuf> {
    find(name).ok_or_else(|| anyhow!("Не найдена программа «{name}». Переустановите приложение или установите её через Homebrew."))
}

/// Run `tool args…` and return the first line of output (or None).
pub async fn first_line(name: &str, args: &[&str]) -> Option<String> {
    let path = find(name)?;
    let fut = tokio::process::Command::new(path).args(args).output();
    let out = tokio::time::timeout(Duration::from_secs(10), fut).await.ok()?.ok()?;
    let text = if out.stdout.is_empty() { out.stderr } else { out.stdout };
    String::from_utf8_lossy(&text).lines().next().map(|s| s.trim().to_string())
}

async fn first_line_matching(name: &str, args: &[&str], needle: &str) -> Option<String> {
    let path = find(name)?;
    let fut = tokio::process::Command::new(path).args(args).output();
    let out = tokio::time::timeout(Duration::from_secs(10), fut).await.ok()?.ok()?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    text.lines().find(|l| l.contains(needle)).map(|s| s.trim().to_string())
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub name: String,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub tools: Vec<ToolStatus>,
    pub h264_hw: bool,
    pub hevc_hw: bool,
    pub aac_at: bool,
    /// FFmpeg can burn subtitles (libass).
    pub subtitles: bool,
}

pub async fn capabilities() -> Capabilities {
    let mut tools = Vec::new();
    for (name, args) in [
        ("ffmpeg", vec!["-hide_banner", "-version"]),
        ("ffprobe", vec!["-hide_banner", "-version"]),
        ("yt-dlp", vec!["--version"]),
        ("whisper-cli", vec![]),
        ("llama-server", vec!["--version"]),
        ("vision-helper", vec!["version"]),
    ] {
        let path = find(name);
        let version = match (&path, name) {
            (None, _) => None,
            (Some(_), "whisper-cli") => Some("whisper.cpp (Metal)".into()),
            (Some(_), "llama-server") => first_line_matching(name, &args, "version").await.or(Some("llama.cpp (Metal)".into())),
            _ => first_line(name, &args).await,
        };
        tools.push(ToolStatus { name: name.into(), path: path.map(|p| p.display().to_string()), version });
    }
    let encoders = match find("ffmpeg") {
        Some(p) => tokio::process::Command::new(p)
            .args(["-hide_banner", "-encoders"])
            .output()
            .await
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default(),
        None => String::new(),
    };
    Capabilities {
        tools,
        h264_hw: encoders.contains("h264_videotoolbox"),
        hevc_hw: encoders.contains("hevc_videotoolbox"),
        aac_at: encoders.contains("aac_at"),
        subtitles: has_filter("ass"),
    }
}

/// The AAC encoder to use: Apple's AudioToolbox one when available, else ffmpeg's.
pub fn aac_encoder() -> &'static str {
    static ENC: OnceLock<&'static str> = OnceLock::new();
    ENC.get_or_init(|| {
        let has_at = find("ffmpeg")
            .and_then(|p| std::process::Command::new(p).args(["-hide_banner", "-encoders"]).output().ok())
            .map(|o| String::from_utf8_lossy(&o.stdout).contains("aac_at"))
            .unwrap_or(false);
        if has_at { "aac_at" } else { "aac" }
    })
}
