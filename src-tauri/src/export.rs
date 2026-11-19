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

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq)]
pub struct CropKey {
    pub t: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SplitSpec {
    pub top: Point,
    pub bottom: Point,
    pub zoom: f64,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CropSpec {
    /// "center" | "manual" | "fit_blur" | "smart" | "face" | "speaker" | "split"
    pub mode: String,
    /// Center of the crop window, 0..1 of the source width/height.
    pub x: f64,
    pub y: f64,
    /// 1 = tallest possible window; >1 zooms in.
    pub zoom: f64,
    /// Camera path (clip time) for tracking modes.
    #[serde(default)]
    pub path: Option<Vec<CropKey>>,
    #[serde(default)]
    pub split: Option<SplitSpec>,
}

/// A picture (banner, logo, watermark) placed on the vertical frame.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ImageOverlay {
    pub path: String,
    /// centre, 0..1 of the output frame
    pub x: f64,
    pub y: f64,
    /// width as a fraction of the output width
    pub width: f64,
    pub opacity: f64,
    pub start: f64,
    pub end: f64,
    pub fade_in: f64,
    pub fade_out: f64,
    /// "none" | "fade" | "slide" | "pop"
    pub animation: String,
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
    /// Subtitles + text overlays, as a complete .ass document.
    #[serde(default)]
    pub ass: Option<String>,
    #[serde(default)]
    pub overlays: Vec<ImageOverlay>,
}

/// Files the filter graph refers to (written by `render`).
#[derive(Default, Clone, Debug)]
pub struct AuxFiles {
    pub sendcmd: Option<PathBuf>,
    pub ass: Option<PathBuf>,
    pub fonts_dir: Option<PathBuf>,
}

/// Quote a path for an FFmpeg filter graph option. Paths given here never
/// contain quotes, colons or backslashes (see `safe_for_filter`).
fn fq(p: &Path) -> String {
    format!("'{}'", p.display())
}

/// True if a path can be used inside a filter graph without escaping.
pub fn safe_for_filter(p: &Path) -> bool {
    !p.display().to_string().chars().any(|c| matches!(c, '\'' | ':' | '\\' | '[' | ']' | ',' | ';'))
}

/// Camera path → sendcmd script moving `crop@cam` once per output frame.
pub fn sendcmd_script(keys: &[CropKey], sw: u32, sh: u32, ow: u32, oh: u32, zoom: f64, total: f64, fps: u32) -> String {
    let mut out = String::new();
    let n = (total * fps as f64).ceil() as usize + 1;
    let mut last: Option<(u32, u32)> = None;
    for i in 0..n {
        let t = i as f64 / fps as f64;
        let c = interp(keys, t);
        let spec = CropSpec { mode: "manual".into(), x: c.x, y: c.y, zoom, path: None, split: None };
        let (_, _, x, y) = crop_rect(sw, sh, ow, oh, &spec);
        if last != Some((x, y)) {
            out.push_str(&format!("{t:.4} crop@cam x {x}, crop@cam y {y};\n"));
            last = Some((x, y));
        }
    }
    out
}

pub fn interp(keys: &[CropKey], t: f64) -> Point {
    match keys {
        [] => Point { x: 0.5, y: 0.5 },
        [k] => Point { x: k.x, y: k.y },
        _ => {
            if t <= keys[0].t {
                return Point { x: keys[0].x, y: keys[0].y };
            }
            for w in keys.windows(2) {
                if t <= w[1].t {
                    let f = (t - w[0].t) / (w[1].t - w[0].t).max(1e-9);
                    return Point { x: w[0].x + (w[1].x - w[0].x) * f, y: w[0].y + (w[1].y - w[0].y) * f };
                }
            }
            let k = keys[keys.len() - 1];
            Point { x: k.x, y: k.y }
        }
    }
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
pub fn build_args(spec: &ExportSpec, output: &Path, aux: &AuxFiles) -> Vec<String> {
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
    // Pictures: looped stills, one input each.
    let first_img = n + usize::from(!spec.has_audio);
    for o in &spec.overlays {
        a.extend(["-loop", "1", "-t"].map(String::from));
        a.push(format!("{total:.3}"));
        a.push("-i".into());
        a.push(o.path.clone());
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
        "split" => {
            let sp = spec.crop.split.clone().unwrap_or(SplitSpec { top: Point { x: 0.3, y: 0.5 }, bottom: Point { x: 0.7, y: 0.5 }, zoom: 1.0 });
            let half = even(oh as f64 / 2.0);
            let rect = |p: Point| {
                let c = CropSpec { mode: "manual".into(), x: p.x, y: p.y, zoom: sp.zoom, path: None, split: None };
                crop_rect(spec.source_width, spec.source_height, ow, half, &c)
            };
            let (tw, th, tx, ty) = rect(sp.top);
            let (bw, bh, bx, by) = rect(sp.bottom);
            g.push(format!("[cv]fps={fps},split=2[st][sb]"));
            g.push(format!("[st]crop={tw}:{th}:{tx}:{ty},scale={ow}:{half}:flags=lanczos,setsar=1[top]"));
            g.push(format!("[sb]crop={bw}:{bh}:{bx}:{by},scale={ow}:{h2}:flags=lanczos,setsar=1[bot]", h2 = oh - half));
            g.push("[top][bot]vstack=inputs=2,format=yuv420p[vout]".into());
        }
        _ => {
            let (cw, ch, x, y) = crop_rect(spec.source_width, spec.source_height, ow, oh, &spec.crop);
            match &aux.sendcmd {
                Some(f) => g.push(format!("[cv]fps={fps},sendcmd=f={},crop@cam={cw}:{ch}:{x}:{y},scale={ow}:{oh}:flags=lanczos,setsar=1,format=yuv420p[vout]", fq(f))),
                None => g.push(format!("[cv]fps={fps},crop={cw}:{ch}:{x}:{y},scale={ow}:{oh}:flags=lanczos,setsar=1,format=yuv420p[vout]")),
            }
        }
    }

    // 3. pictures on top of the vertical frame
    let mut last = "vout".to_string();
    for (k, o) in spec.overlays.iter().enumerate() {
        let iw = even(o.width.clamp(0.02, 1.0) * ow as f64);
        let (st, en) = (o.start.max(0.0), o.end.min(total).max(o.start + 0.05));
        let mut chain = format!("[{}:v]format=rgba,scale={iw}:-2:flags=lanczos", first_img + k);
        if o.opacity < 0.999 {
            chain.push_str(&format!(",colorchannelmixer=aa={:.3}", o.opacity.clamp(0.0, 1.0)));
        }
        if o.animation != "none" && o.fade_in > 0.0 {
            chain.push_str(&format!(",fade=t=in:st={st:.3}:d={:.3}:alpha=1", o.fade_in));
        }
        if o.animation != "none" && o.fade_out > 0.0 {
            chain.push_str(&format!(",fade=t=out:st={:.3}:d={:.3}:alpha=1", (en - o.fade_out).max(st), o.fade_out));
        }
        chain.push_str(&format!("[img{k}]"));
        g.push(chain);
        let cx = o.x * ow as f64;
        let cy = o.y * oh as f64;
        let y_expr = if o.animation == "slide" && o.fade_in > 0.0 {
            format!("{cy:.1}-h/2+max(0,1-(t-{st:.3})/{:.3})*160", o.fade_in)
        } else {
            format!("{cy:.1}-h/2")
        };
        g.push(format!("[{last}][img{k}]overlay=x={cx:.1}-w/2:y='{y_expr}':enable='between(t,{st:.3},{en:.3})':eof_action=pass[ov{k}]"));
        last = format!("ov{k}");
    }
    // 4. subtitles and text / CTA on top of everything
    if let Some(ass) = &aux.ass {
        let fonts = aux.fonts_dir.as_ref().map(|d| format!(":fontsdir={}", fq(d))).unwrap_or_default();
        g.push(format!("[{last}]ass=filename={}{fonts}[vfinal]", fq(ass)));
        last = "vfinal".into();
    }

    // 3. audio
    if spec.has_audio {
        g.push("[ca]aresample=48000[aout]".into());
    }

    a.push("-filter_complex".into());
    a.push(g.join(";"));
    a.push("-map".into());
    a.push(format!("[{last}]"));
    a.push("-map".into());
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
    let aux_dir = std::env::temp_dir().join(format!("clipmaker-export-{}", ctx.id));
    if !safe_for_filter(&aux_dir) {
        bail!("Временная папка имеет недопустимые символы: {}", aux_dir.display());
    }
    std::fs::create_dir_all(&aux_dir)?;
    let mut aux = AuxFiles::default();
    let tracking = matches!(spec.crop.mode.as_str(), "smart" | "face" | "speaker");
    if let (true, Some(keys)) = (tracking, spec.crop.path.as_ref().filter(|k| !k.is_empty())) {
        let f = aux_dir.join("camera.txt");
        let script = sendcmd_script(keys, spec.source_width, spec.source_height, spec.output.width, spec.output.height, spec.crop.zoom, total, spec.output.fps);
        std::fs::write(&f, script)?;
        aux.sendcmd = Some(f);
    }
    if let Some(ass) = spec.ass.as_ref().filter(|a| a.contains("Dialogue:")) {
        if !tools::has_filter("ass") {
            bail!("Эта сборка FFmpeg не умеет рисовать субтитры (нет libass). Запустите scripts/build-ffmpeg.sh или переустановите приложение.");
        }
        let f = aux_dir.join("subs.ass");
        std::fs::write(&f, ass)?;
        aux.ass = Some(f);
        aux.fonts_dir = match tools::fonts_dir() {
            Some(d) if safe_for_filter(&d) => Some(d),
            Some(d) => {
                // Copy fonts next to the subtitle file (path without special characters).
                let to = aux_dir.join("fonts");
                std::fs::create_dir_all(&to)?;
                for e in std::fs::read_dir(&d)?.flatten() {
                    if e.path().extension().map(|x| x == "ttf" || x == "otf").unwrap_or(false) {
                        std::fs::copy(e.path(), to.join(e.file_name()))?;
                    }
                }
                Some(to)
            }
            None => None,
        };
    }
    for o in &spec.overlays {
        if !Path::new(&o.path).is_file() {
            bail!("Не найдено изображение для наложения: {}", o.path);
        }
    }
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args(build_args(spec, &tmp, &aux));
    ctx.progress_msg(0.0, "Рендеринг…");
    let c = ctx.clone();
    let res = ctx
        .run(cmd, move |line| {
            if let Some(t) = ffmpeg_progress_seconds(line) {
                c.progress_msg(t / total.max(0.001), format!("Рендеринг {:.0} / {:.0} с", t.min(total), total));
            }
        })
        .await;
    let _ = std::fs::remove_dir_all(&aux_dir);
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
        CropSpec { mode: mode.into(), x, y: 0.5, zoom, path: None, split: None }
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
        cmd.args(["-c:v", "h264_videotoolbox", "-b:v", "4M", "-pix_fmt", "yuv420p", "-shortest"]).arg(&out);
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
            ass: None,
            overlays: vec![],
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

    #[test]
    fn sendcmd_script_moves_window_and_skips_duplicates() {
        let keys = vec![CropKey { t: 0.0, x: 0.0, y: 0.5 }, CropKey { t: 1.0, x: 1.0, y: 0.5 }];
        let s = sendcmd_script(&keys, 1920, 1080, 1080, 1920, 1.0, 2.0, 10);
        let lines: Vec<&str> = s.lines().collect();
        assert!(lines[0].starts_with("0.0000 crop@cam x 0, crop@cam y 0;"));
        assert!(lines.last().unwrap().contains("x 1312"), "{}", lines.last().unwrap());
        // after t=1 the window no longer moves → no extra lines
        assert!(lines.len() <= 11, "{} lines", lines.len());
    }

    #[tokio::test]
    async fn renders_tracking_split_and_overlay() {
        let d = tmpdir("track");
        let src = make_test_video(&d, true).await;
        // red PNG logo with alpha
        let logo = d.join("logo.png");
        let ffmpeg = tools::require("ffmpeg").unwrap();
        assert!(std::process::Command::new(&ffmpeg)
            .args(["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=red@0.8:s=200x100,format=rgba", "-frames:v", "1"])
            .arg(&logo).status().unwrap().success());

        // 1. tracking path + image overlay
        let mut sp = spec(&src, true, vec![Segment { start: 0.0, end: 4.0 }], "face", "h264");
        sp.crop.path = Some(vec![CropKey { t: 0.0, x: 0.2, y: 0.5 }, CropKey { t: 4.0, x: 0.8, y: 0.5 }]);
        sp.overlays = vec![ImageOverlay { path: logo.display().to_string(), x: 0.8, y: 0.1, width: 0.3, opacity: 0.9, start: 1.0, end: 3.0, fade_in: 0.3, fade_out: 0.3, animation: "slide".into() }];
        let m = render_and_probe(sp, &d.join("track.mp4")).await;
        assert_eq!((m.width, m.height), (720, 1280));
        assert!((m.duration - 4.0).abs() < 0.2);

        // 2. split screen
        let mut sp2 = spec(&src, true, vec![Segment { start: 0.0, end: 3.0 }], "split", "h264");
        sp2.crop.split = Some(SplitSpec { top: Point { x: 0.25, y: 0.5 }, bottom: Point { x: 0.75, y: 0.5 }, zoom: 1.0 });
        let m2 = render_and_probe(sp2, &d.join("split.mp4")).await;
        assert_eq!((m2.width, m2.height), (720, 1280));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[tokio::test]
    async fn burns_subtitles_when_libass_available() {
        if !tools::has_filter("ass") {
            eprintln!("skipped: ffmpeg without libass");
            return;
        }
        let d = tmpdir("ass");
        let src = make_test_video(&d, true).await;
        let mut sp = spec(&src, true, vec![Segment { start: 0.0, end: 3.0 }], "center", "h264");
        sp.ass = Some("[Script Info]\nScriptType: v4.00+\nPlayResX: 1080\nPlayResY: 1920\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Sub,Montserrat ExtraBold,90,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,5,0,5,40,40,40,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:03.00,Sub,,0,0,0,,{\\an5\\pos(540,1300)}Привет, мир!\n".into());
        let m = render_and_probe(sp, &d.join("subs.mp4")).await;
        assert_eq!((m.width, m.height), (720, 1280));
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
