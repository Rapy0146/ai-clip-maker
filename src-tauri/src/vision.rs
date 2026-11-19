//! Face / person / saliency detection through the native Apple Vision helper
//! (native/vision-helper, Swift). Results are stored per clip, in clip time,
//! so the camera path can be recomputed instantly when settings change.

use crate::export::Segment;
use crate::jobs::JobCtx;
use crate::{paths, tools};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub fn samples_path(project_id: &str, clip_id: &str) -> Result<PathBuf> {
    paths::validate_id(clip_id)?;
    Ok(paths::project_dir(project_id)?.join("vision").join(format!("{clip_id}.json")))
}

pub fn load(project_id: &str, clip_id: &str) -> Result<Option<Value>> {
    let p = samples_path(project_id, clip_id)?;
    if !p.exists() {
        return Ok(None);
    }
    Ok(Some(serde_json::from_str(&std::fs::read_to_string(p)?)?))
}

/// Analyze every segment of a clip; returns `{ samples: [...], w, h }` with
/// sample times converted to clip time.
pub async fn analyze_clip(ctx: &JobCtx, video: &Path, segments: &[Segment], fps: f64, project_id: &str, clip_id: &str) -> Result<Value> {
    let helper = tools::require("vision-helper")?;
    let total: f64 = segments.iter().map(|s| (s.end - s.start).max(0.0)).sum();
    if total <= 0.0 {
        bail!("Пустой клип");
    }
    let samples: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let dims: Arc<Mutex<(u64, u64)>> = Arc::new(Mutex::new((0, 0)));
    let mut offset = 0.0;
    let mut done = 0.0;
    for seg in segments {
        ctx.check()?;
        let dur = seg.end - seg.start;
        let mut cmd = tokio::process::Command::new(&helper);
        cmd.arg("analyze")
            .arg("--input")
            .arg(video)
            .args(["--start", &format!("{:.3}", seg.start), "--end", &format!("{:.3}", seg.end), "--fps", &format!("{fps}"), "--max-side", "960"]);
        let (s2, d2, c2) = (samples.clone(), dims.clone(), ctx.clone());
        let (seg_start, off) = (seg.start, offset);
        let base = done / total;
        let share = dur / total;
        ctx.run_full(
            cmd,
            move |line| {
                let Ok(mut v) = serde_json::from_str::<Value>(line) else { return };
                let t = v["t"].as_f64().unwrap_or(seg_start);
                if let (Some(w), Some(h)) = (v["w"].as_u64(), v["h"].as_u64()) {
                    *d2.lock().unwrap() = (w, h);
                }
                v["t"] = json!((t - seg_start).clamp(0.0, dur) + off);
                if let Some(o) = v.as_object_mut() {
                    o.remove("w");
                    o.remove("h");
                }
                s2.lock().unwrap().push(v);
            },
            move |l| {
                if let Some(p) = l.strip_prefix("progress ").and_then(|x| x.trim().parse::<f64>().ok()) {
                    c2.progress_msg((base + p * share) * 0.98, format!("Поиск лиц и людей… {:.0}%", (base + p * share) * 100.0));
                }
            },
        )
        .await
        .context("Анализ изображения не удался")?;
        offset += dur;
        done += dur;
    }
    let (w, h) = *dims.lock().unwrap();
    let mut list = samples.lock().unwrap().clone();
    list.sort_by(|a, b| a["t"].as_f64().partial_cmp(&b["t"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
    let out = json!({ "w": w, "h": h, "fps": fps, "samples": list });
    let p = samples_path(project_id, clip_id)?;
    paths::write_atomic(&p, &serde_json::to_vec(&out)?)?;
    Ok(json!({ "samples": list.len(), "w": w, "h": h }))
}

/// Convert any image (PNG/JPG/WebP/HEIC/SVG) into a PNG with alpha.
pub async fn rasterize(input: &Path, output: &Path, width: Option<u32>) -> Result<(u32, u32)> {
    let helper = tools::require("vision-helper")?;
    if let Some(d) = output.parent() {
        std::fs::create_dir_all(d)?;
    }
    let mut cmd = tokio::process::Command::new(helper);
    cmd.arg("rasterize").arg("--input").arg(input).arg("--output").arg(output);
    if let Some(w) = width {
        cmd.args(["--width", &w.to_string()]);
    }
    let out = cmd.output().await?;
    if !out.status.success() {
        bail!("Не удалось прочитать изображение: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let v: Value = serde_json::from_slice(&out.stdout).context("Некорректный ответ при обработке изображения")?;
    Ok((v["w"].as_u64().unwrap_or(0) as u32, v["h"].as_u64().unwrap_or(0) as u32))
}
