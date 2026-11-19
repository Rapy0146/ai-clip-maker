//! Rendering a clip to a finished vertical MP4.
//!
//! One ffmpeg run per clip: each segment is opened with a fast seek
//! (`-ss … -t … -i`), segments are joined with `concat`, then reframed to the
//! target size and encoded with Apple's hardware encoder (VideoToolbox).

use crate::jobs::{ffmpeg_progress_seconds, JobCtx};
use crate::tools;
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub start: f64,
    pub end: f64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CropSpec {
    /// "center" | "manual" | "fit_blur"
    pub mode: String,
    /// Center of the crop window, 0..1 of the source width/height.
    pub x: f64,
    pub y: f64,
    /// 1 = tallest possible window; >1 zooms in.
    pub zoom: f64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutputSpec {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    /// "h264" | "hevc"
    pub codec: String,
    pub video_bitrate_kbps: u32,
    pub audio_bitrate_kbps: u32,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ExportSpec {
    pub source_path: String,
    pub source_width: u32,
    pub source_height: u32,
    pub has_audio: bool,
    pub segments: Vec<Segment>,
    pub crop: CropSpec,
    pub output: OutputSpec,
}

fn even(v: f64) -> u32 {
    let r = v.round().max(2.0) as u32;
    r - (r % 2)
}

/// The source rectangle (w, h, x, y) to cut out for the given crop settings.
/// Must match `cropRect` in the frontend (src/lib/crop.ts) so the preview is exact.
pub fn crop_rect(sw: u32, sh: u32, ow: u32, oh: u32, crop: &CropSpec) -> (u32, u32, u32, u32) {
    let (swf, shf) = (sw as f64, sh as f64);
    let aspect = ow as f64 / oh as f64;
    let zoom = crop.zoom.clamp(1.0, 4.0);
    let (mut cw, mut ch) = if swf / shf > aspect {
        let ch = shf / zoom;
        (ch * aspect, ch)
    } else {
        let cw = swf / zoom;
        (cw, cw / aspect)
    };
    cw = cw.min(swf);
    ch = ch.min(shf);
    let (cw, ch) = (even(cw).min(sw - sw % 2), even(ch).min(sh - sh % 2));
    let x = (crop.x.clamp(0.0, 1.0) * swf - cw as f64 / 2.0).clamp(0.0, (sw - cw) as f64);
    let y = (crop.y.clamp(0.0, 1.0) * shf - ch as f64 / 2.0).clamp(0.0, (sh - ch) as f64);
    (cw, ch, x.round() as u32, y.round() as u32)
}

pub fn total_duration(segments: &[Segment]) -> f64 {
    segments.iter().map(|s| (s.end - s.start).max(0.0)).sum()
}

pub fn validate(spec: &ExportSpec) -> Result<()> {
    if spec.segments.is_empty() {
        bail!("В клипе нет ни одного фрагмента");
    }
    for s in &spec.segments {
        if !(s.start >= 0.0 && s.end > s.start) {
            bail!("Некорректный фрагмент: {:.2}–{:.2}", s.start, s.end);
        }
    }
    if spec.output.width < 2 || spec.output.height < 2 || spec.output.fps == 0 {
        bail!("Некорректные настройки экспорта");
    }
    if !Path::new(&spec.source_path).is_file() {
        bail!("Исходное видео не найдено: {}", spec.source_path);
    }
    Ok(())
}

/// Build the full ffmpeg argument list (without the binary).
pub fn build_args(spec: &ExportSpec, output: &Path) -> Vec<String> {
    let mut a: Vec<String> = ["-y", "-v", "error", "-nostats", "-progress", "pipe:1"].iter().map(|s| s.to_string()).collect();
    let n = spec.segments.len();
    for s in &spec.segments {
        a.extend(["-hwaccel", "videotoolbox", "-ss"].map(String::from));
        a.push(format!("{:.3}", s.start));
        a.push("-t".into());
        a.push(format!("{:.3}", s.end - s.start));
        a.push("-i".into());
        a.push(spec.source_path.clone());
    }
    let total = total_duration(&spec.segments);
    if !spec.has_audio {
        a.extend(["-f", "lavfi", "-t"].map(String::from));
        a.push(format!("{total:.3}"));
        a.extend(["-i", "anullsrc=r=48000:cl=stereo"].map(String::from));
    }

    let (ow, oh) = (spec.output.width, spec.output.height);
    let mut g: Vec<String> = Vec::new();

    // 1. join segments
    if n == 1 {
        g.push("[0:v]null[cv]".into());
        if spec.has_audio {
            g.push("[0:a]anull[ca]".into());
        }
    } else {
        let mut ins = String::new();
        for i in 0..n {
            ins.push_str(&format!("[{i}:v]"));
            if spec.has_audio {
                ins.push_str(&format!("[{i}:a]"));
            }
        }
        if spec.has_audio {
            g.push(format!("{ins}concat=n={n}:v=1:a=1[cv][ca]"));
        } else {
            g.push(format!("{ins}concat=n={n}:v=1:a=0[cv]"));
        }
    }

    // 2. reframe to vertical
    let fps = spec.output.fps;
    match spec.crop.mode.as_str() {
        "fit_blur" => {
            let (bw, bh) = (even(ow as f64 / 4.0), even(oh as f64 / 4.0));
            g.push(format!("[cv]fps={fps},split=2[bgsrc][fgsrc]"));
            g.push(format!(
                "[bgsrc]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},boxblur=10:2,scale={ow}:{oh},eq=brightness=-0.06[bg]"
            ));
            g.push(format!("[fgsrc]scale={ow}:{oh}:force_original_aspect_ratio=decrease:flags=lanczos[fg]"));
            g.push("[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[vout]".into());
        }
        _ => {
            let (cw, ch, x, y) = crop_rect(spec.source_width, spec.source_height, ow, oh, &spec.crop);
            g.push(format!("[cv]fps={fps},crop={cw}:{ch}:{x}:{y},scale={ow}:{oh}:flags=lanczos,setsar=1,format=yuv420p[vout]"));
        }
    }

    // 3. audio
    if spec.has_audio {
        g.push("[ca]aresample=48000[aout]".into());
    }

    a.push("-filter_complex".into());
    a.push(g.join(";"));
    a.extend(["-map", "[vout]", "-map"].map(String::from));
    a.push(if spec.has_audio { "[aout]".into() } else { format!("{n}:a") });

    let vb = spec.output.video_bitrate_kbps.max(500);
    match spec.output.codec.as_str() {
        "hevc" => a.extend(["-c:v", "hevc_videotoolbox", "-tag:v", "hvc1", "-profile:v", "main"].map(String::from)),
        _ => a.extend(["-c:v", "h264_videotoolbox", "-profile:v", "high"].map(String::from)),
    }
    a.extend([
        "-allow_sw".into(), "1".into(),
        "-b:v".into(), format!("{vb}k"),
        "-maxrate".into(), format!("{}k", vb * 3 / 2),
        "-bufsize".into(), format!("{}k", vb * 2),
        "-g".into(), (fps * 2).to_string(),
        "-c:a".into(), tools::aac_encoder().into(),
        "-b:a".into(), format!("{}k", spec.output.audio_bitrate_kbps.clamp(64, 320)),
        "-ar".into(), "48000".into(),
        "-ac".into(), "2".into(),
        "-t".into(), format!("{total:.3}"),
        "-movflags".into(), "+faststart".into(),
    ]);
    a.push(output.display().to_string());
    a
}

/// Render `spec` into `output`. Writes to a temporary file first, so a
/// cancelled or failed export never leaves a broken .mp4 behind.
pub async fn render(ctx: &JobCtx, spec: &ExportSpec, output: &Path) -> Result<PathBuf> {
    validate(spec)?;
    let ffmpeg = tools::require("ffmpeg")?;
    if let Some(dir) = output.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let stem = output.file_stem().and_then(|s| s.to_str()).unwrap_or("clip");
    let tmp = output.with_file_name(format!(".{stem}.rendering-{}.mp4", &ctx.id[..8.min(ctx.id.len())]));
    let total = total_duration(&spec.segments);
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args(build_args(spec, &tmp));
    ctx.progress_msg(0.0, "Рендеринг…");
    let c = ctx.clone();
    let res = ctx
        .run(cmd, move |line| {
            if let Some(t) = ffmpeg_progress_seconds(line) {
                c.progress_msg(t / total.max(0.001), format!("Рендеринг {:.0} / {:.0} с", t.min(total), total));
            }
        })
        .await;
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, output)?;
    Ok(output.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::jobs::JobManager;

    fn crop(mode: &str, x: f64, zoom: f64) -> CropSpec {
        CropSpec { mode: mode.into(), x, y: 0.5, zoom }
    }

    #[test]
    fn crop_rect_landscape_center() {
        let (w, h, x, y) = crop_rect(1920, 1080, 1080, 1920, &crop("center", 0.5, 1.0));
        assert_eq!((w, h, y), (608, 1080, 0));
        assert_eq!(x, (1920 - 608) / 2);
    }

    #[test]
    fn crop_rect_clamps_to_edges() {
        let (w, _, x, _) = crop_rect(1920, 1080, 1080, 1920, &crop("manual", 0.0, 1.0));
        assert_eq!(x, 0);
        let (_, _, x2, _) = crop_rect(1920, 1080, 1080, 1920, &crop("manual", 1.0, 1.0));
        assert_eq!(x2, 1920 - w);
    }

    #[test]
    fn crop_rect_zoom_and_portrait_source() {
        let (w, h, _, _) = crop_rect(1920, 1080, 1080, 1920, &crop("manual", 0.5, 2.0));
        assert_eq!((w, h), (304, 540));
        // Already vertical source → full frame.
        let (w, h, x, y) = crop_rect(1080, 1920, 1080, 1920, &crop("center", 0.5, 1.0));
        assert_eq!((w, h, x, y), (1080, 1920, 0, 0));
    }

    // ---- Real rendering tests (need ffmpeg) ----

    async fn make_test_video(dir: &Path, with_audio: bool) -> PathBuf {
        let out = dir.join(if with_audio { "src_a.mp4" } else { "src_na.mp4" });
        let ffmpeg = tools::require("ffmpeg").unwrap();
        let mut cmd = std::process::Command::new(ffmpeg);
        cmd.args(["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=12"]);
        if with_audio {
            cmd.args(["-f", "lavfi", "-i", "sine=frequency=440:duration=12"]);
        }
        cmd.args(["-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest"]).arg(&out);
        assert!(cmd.status().unwrap().success());
        out
    }

    fn spec(src: &Path, has_audio: bool, segments: Vec<Segment>, mode: &str, codec: &str) -> ExportSpec {
        ExportSpec {
            source_path: src.display().to_string(),
            source_width: 1280,
            source_height: 720,
            has_audio,
            segments,
            crop: crop(mode, 0.3, 1.0),
            output: OutputSpec { width: 720, height: 1280, fps: 30, codec: codec.into(), video_bitrate_kbps: 3000, audio_bitrate_kbps: 128 },
        }
    }

    async fn render_and_probe(spec: ExportSpec, out: &Path) -> crate::media::MediaInfo {
        let mgr = JobManager::new(None);
        let ctx = mgr.detached_ctx();
        render(&ctx, &spec, out).await.expect("render failed");
        crate::media::probe(out).await.unwrap()
    }

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("clipmaker-test-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[tokio::test]
    async fn renders_multi_segment_h264() {
        let d = tmpdir("multi");
        let src = make_test_video(&d, true).await;
        let segs = vec![Segment { start: 1.0, end: 3.5 }, Segment { start: 6.0, end: 8.0 }];
        let m = render_and_probe(spec(&src, true, segs, "manual", "h264"), &d.join("out.mp4")).await;
        assert_eq!((m.width, m.height), (720, 1280));
        assert_eq!(m.video_codec, "h264");
        assert!(m.has_audio);
        assert!((m.duration - 4.5).abs() < 0.2, "duration {}", m.duration);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn renders_fit_blur_hevc_without_audio() {
        let d = tmpdir("blur");
        let src = make_test_video(&d, false).await;
        let segs = vec![Segment { start: 2.0, end: 5.0 }];
        let m = render_and_probe(spec(&src, false, segs, "fit_blur", "hevc"), &d.join("out.mp4")).await;
        assert_eq!((m.width, m.height), (720, 1280));
        assert_eq!(m.video_codec, "hevc");
        assert!(m.has_audio, "silent track is added so players behave");
        assert!((m.duration - 3.0).abs() < 0.2, "duration {}", m.duration);
        let _ = std::fs::remove_dir_all(&d);
    }
}
