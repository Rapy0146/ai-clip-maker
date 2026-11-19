//! Reading video metadata (ffprobe), thumbnails and playback proxies.

use crate::jobs::{ffmpeg_progress_seconds, JobCtx};
use crate::tools;
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::Path;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub file_name: String,
    pub duration: f64,
    /// Display size (rotation already applied).
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub size: u64,
    pub bitrate: u64,
    pub video_codec: String,
    pub audio_codec: Option<String>,
    pub has_audio: bool,
    pub container: String,
    pub rotation: i32,
    /// The built-in player can't play this file directly, a proxy copy is needed.
    pub needs_proxy: bool,
}

fn parse_rate(s: &str) -> Option<f64> {
    let (n, d) = s.split_once('/')?;
    let n: f64 = n.parse().ok()?;
    let d: f64 = d.parse().ok()?;
    if d == 0.0 || n == 0.0 {
        return None;
    }
    Some(n / d)
}

pub async fn probe(path: &Path) -> Result<MediaInfo> {
    if !path.is_file() {
        bail!("Файл не найден: {}", path.display());
    }
    let ffprobe = tools::require("ffprobe")?;
    let out = tokio::process::Command::new(ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .output()
        .await?;
    if !out.status.success() {
        bail!("Не удалось прочитать файл как видео: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let json: Value = serde_json::from_slice(&out.stdout).context("ffprobe вернул некорректный ответ")?;
    parse_probe(path, &json)
}

fn parse_probe(path: &Path, json: &Value) -> Result<MediaInfo> {
    let streams = json["streams"].as_array().cloned().unwrap_or_default();
    let video = streams
        .iter()
        .find(|s| s["codec_type"] == "video" && s["disposition"]["attached_pic"].as_i64().unwrap_or(0) == 0)
        .ok_or_else(|| anyhow!("В файле нет видеодорожки"))?;
    let audio = streams.iter().find(|s| s["codec_type"] == "audio");
    let format = &json["format"];

    let mut width = video["width"].as_u64().unwrap_or(0) as u32;
    let mut height = video["height"].as_u64().unwrap_or(0) as u32;
    let rotation = video["side_data_list"]
        .as_array()
        .and_then(|l| l.iter().find_map(|sd| sd["rotation"].as_f64()))
        .or_else(|| video["tags"]["rotate"].as_str().and_then(|s| s.parse::<f64>().ok()))
        .unwrap_or(0.0) as i32;
    if rotation.abs() % 180 == 90 {
        std::mem::swap(&mut width, &mut height);
    }
    let fps = video["avg_frame_rate"]
        .as_str()
        .and_then(parse_rate)
        .or_else(|| video["r_frame_rate"].as_str().and_then(parse_rate))
        .unwrap_or(30.0);
    let duration = format["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .or_else(|| video["duration"].as_str().and_then(|s| s.parse::<f64>().ok()))
        .unwrap_or(0.0);
    if duration <= 0.0 {
        bail!("Не удалось определить длительность видео");
    }
    let size = format["size"].as_str().and_then(|s| s.parse().ok()).unwrap_or_else(|| std::fs::metadata(path).map(|m| m.len()).unwrap_or(0));
    let bitrate = format["bit_rate"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0);
    let video_codec = video["codec_name"].as_str().unwrap_or("unknown").to_string();
    let audio_codec = audio.and_then(|a| a["codec_name"].as_str()).map(String::from);
    let container = format["format_name"].as_str().unwrap_or("").to_string();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();

    let playable_container = matches!(ext.as_str(), "mp4" | "mov" | "m4v");
    let playable_video = matches!(video_codec.as_str(), "h264" | "hevc");
    let playable_audio = match &audio_codec {
        None => true,
        Some(c) => matches!(c.as_str(), "aac" | "mp3" | "alac" | "pcm_s16le" | "pcm_s24le" | "pcm_f32le"),
    };
    let ten_bit = video["pix_fmt"].as_str().map(|p| p.contains("10")).unwrap_or(false) && video_codec == "h264";

    Ok(MediaInfo {
        path: path.display().to_string(),
        file_name: path.file_name().and_then(|s| s.to_str()).unwrap_or("").to_string(),
        duration,
        width,
        height,
        fps: (fps * 1000.0).round() / 1000.0,
        size,
        bitrate,
        video_codec,
        audio_codec: audio_codec.clone(),
        has_audio: audio_codec.is_some(),
        container,
        rotation,
        needs_proxy: !(playable_container && playable_video && playable_audio) || ten_bit,
    })
}

/// Grab one frame as a small JPEG.
pub async fn thumbnail(input: &Path, output: &Path, at: f64) -> Result<()> {
    let ffmpeg = tools::require("ffmpeg")?;
    if let Some(dir) = output.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let out = tokio::process::Command::new(ffmpeg)
        .args(["-y", "-v", "error", "-ss", &format!("{at:.3}"), "-i"])
        .arg(input)
        .args(["-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4"])
        .arg(output)
        .output()
        .await?;
    if !out.status.success() || !output.exists() {
        bail!("Не удалось создать превью: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

/// Transcode to an H.264/AAC MP4 the built-in player can play, using the
/// hardware encoder. Keyframe every second for snappy seeking.
/// Bitrate for an H.264 playback copy of the given height — enough for a
/// clean preview without wasting disk space.
pub fn proxy_bitrate_kbps(height: u32) -> u32 {
    match height {
        0..=360 => 1200,
        361..=540 => 2500,
        541..=720 => 4000,
        721..=1080 => 8000,
        _ => 14000,
    }
}

pub async fn make_proxy(ctx: &JobCtx, input: &Path, output: &Path, duration: f64, fps: f64, src_height: u32, max_height: u32) -> Result<()> {
    let ffmpeg = tools::require("ffmpeg")?;
    if let Some(dir) = output.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = output.with_extension("part.mp4");
    let gop = fps.round().max(1.0) as u32;
    let target_h = if src_height > 0 { src_height.min(max_height) } else { max_height };
    let vbitrate = format!("{}k", proxy_bitrate_kbps(target_h));
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args(["-y", "-v", "error", "-nostats", "-progress", "pipe:1", "-hwaccel", "videotoolbox", "-i"])
        .arg(input)
        .args([
            "-map", "0:v:0", "-map", "0:a:0?",
            "-vf", &format!("scale=-2:'min({max_height},ih)',format=yuv420p"),
            "-c:v", "h264_videotoolbox", "-b:v", &vbitrate, "-allow_sw", "1", "-g", &gop.to_string(),
            "-c:a", tools::aac_encoder(), "-b:a", "160k", "-ac", "2",
            "-movflags", "+faststart",
        ])
        .arg(&tmp);
    ctx.progress_msg(0.0, "Создание копии для просмотра…");
    let c = ctx.clone();
    let res = ctx
        .run(cmd, move |line| {
            if let Some(t) = ffmpeg_progress_seconds(line) {
                c.progress(t / duration.max(0.001));
            }
        })
        .await;
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, output)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_rotated_phone_video() {
        let j = json!({
            "streams": [
                {"codec_type": "video", "codec_name": "hevc", "width": 1920, "height": 1080, "avg_frame_rate": "30000/1001",
                 "pix_fmt": "yuv420p10le", "side_data_list": [{"rotation": -90}], "disposition": {"attached_pic": 0}},
                {"codec_type": "audio", "codec_name": "aac"}
            ],
            "format": {"duration": "12.5", "size": "1000", "bit_rate": "640", "format_name": "mov,mp4,m4a,3gp,3g2,mj2"}
        });
        let m = parse_probe(Path::new("/x/IMG_1.MOV"), &j).unwrap();
        assert_eq!((m.width, m.height), (1080, 1920));
        assert!((m.fps - 29.97).abs() < 0.01);
        assert!(!m.needs_proxy, "HEVC 10-bit in MOV plays natively");
    }

    #[test]
    fn proxy_bitrate_scales_with_height() {
        assert_eq!(proxy_bitrate_kbps(240), 1200);
        assert_eq!(proxy_bitrate_kbps(1080), 8000);
        assert!(proxy_bitrate_kbps(720) < proxy_bitrate_kbps(1080));
    }

    #[test]
    fn webm_needs_proxy() {
        let j = json!({
            "streams": [{"codec_type": "video", "codec_name": "vp9", "width": 1280, "height": 720, "avg_frame_rate": "25/1"},
                        {"codec_type": "audio", "codec_name": "opus"}],
            "format": {"duration": "60", "format_name": "matroska,webm"}
        });
        let m = parse_probe(Path::new("/x/a.webm"), &j).unwrap();
        assert!(m.needs_proxy);
        assert_eq!(m.fps, 25.0);
    }
}
