//! AI model catalog and downloads.
//!
//! Models live in ~/Movies/AI Clip Maker/Models. Downloads use the system
//! `curl` (resumable with `-C -`, pausable via the job queue) and are verified
//! against the published SHA-256 before being put in place.

use crate::jobs::JobCtx;
use crate::paths;
use anyhow::{bail, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum ModelKind {
    Whisper,
    Vad,
    Llm,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelSpec {
    pub id: &'static str,
    pub kind: ModelKind,
    pub name: &'static str,
    pub description: &'static str,
    pub file_name: &'static str,
    pub url: &'static str,
    pub size: u64,
    pub sha256: &'static str,
    /// Approximate RAM while in use.
    pub ram_mb: u32,
    pub license: &'static str,
}

pub const CATALOG: &[ModelSpec] = &[
    ModelSpec {
        id: "whisper-turbo",
        kind: ModelKind::Whisper,
        name: "Whisper Large v3 Turbo",
        description: "Точное распознавание речи, ~100 языков. Рекомендуется.",
        file_name: "ggml-large-v3-turbo-q5_0.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
        size: 574_041_195,
        sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        ram_mb: 900,
        license: "MIT",
    },
    ModelSpec {
        id: "whisper-small",
        kind: ModelKind::Whisper,
        name: "Whisper Small",
        description: "Быстрое распознавание, ниже точность. Для режима «Быстрый».",
        file_name: "ggml-small-q5_1.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
        size: 190_085_487,
        sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
        ram_mb: 400,
        license: "MIT",
    },
    ModelSpec {
        id: "vad-silero",
        kind: ModelKind::Vad,
        name: "Silero VAD",
        description: "Определяет участки с речью — меньше ошибок на тишине и музыке.",
        file_name: "ggml-silero-v6.2.0.bin",
        url: "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin",
        size: 885_098,
        sha256: "2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987",
        ram_mb: 20,
        license: "MIT",
    },
    ModelSpec {
        id: "llm-qwen35-4b",
        kind: ModelKind::Llm,
        name: "Qwen3.5 4B",
        description: "Анализ смысла: хайлайты, заголовки, описания. Рекомендуется.",
        file_name: "Qwen3.5-4B-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf",
        size: 2_740_937_888,
        sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
        ram_mb: 3300,
        license: "Apache-2.0",
    },
    ModelSpec {
        id: "llm-qwen35-2b",
        kind: ModelKind::Llm,
        name: "Qwen3.5 2B",
        description: "Лёгкая модель для режима «Быстрый»: меньше памяти, проще анализ.",
        file_name: "Qwen3.5-2B-Q4_K_M.gguf",
        url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/main/Qwen3.5-2B-Q4_K_M.gguf",
        size: 1_280_835_840,
        sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
        ram_mb: 1700,
        license: "Apache-2.0",
    },
];

pub fn models_dir() -> PathBuf {
    paths::app_root().join("Models")
}

pub fn spec(id: &str) -> Result<&'static ModelSpec> {
    CATALOG.iter().find(|m| m.id == id).with_context(|| format!("Неизвестная модель: {id}"))
}

pub fn path_of(m: &ModelSpec) -> PathBuf {
    models_dir().join(m.file_name)
}

/// A model is installed when its file exists with the exact expected size
/// (the hash was checked when it was downloaded).
pub fn installed(m: &ModelSpec) -> bool {
    std::fs::metadata(path_of(m)).map(|md| md.len() == m.size).unwrap_or(false)
}

/// Path of an installed model, or a friendly error.
pub fn require(id: &str) -> Result<PathBuf> {
    let m = spec(id)?;
    if !installed(m) {
        bail!("Модель «{}» не загружена. Загрузите её в Настройках → AI-модели.", m.name);
    }
    Ok(path_of(m))
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    #[serde(flatten)]
    pub spec: ModelSpec,
    pub installed: bool,
    /// Bytes of an interrupted download that can be resumed.
    pub partial: u64,
}

pub fn status() -> Vec<ModelStatus> {
    CATALOG
        .iter()
        .map(|m| ModelStatus {
            spec: m.clone(),
            installed: installed(m),
            partial: std::fs::metadata(part_path(m)).map(|md| md.len()).unwrap_or(0),
        })
        .collect()
}

fn part_path(m: &ModelSpec) -> PathBuf {
    models_dir().join(format!("{}.part", m.file_name))
}

pub fn sha256_file(path: &Path) -> Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(format!("{:x}", h.finalize()))
}

pub async fn download(ctx: &JobCtx, m: &'static ModelSpec) -> Result<PathBuf> {
    let dir = models_dir();
    std::fs::create_dir_all(&dir)?;
    let dest = path_of(m);
    if installed(m) {
        return Ok(dest);
    }
    // Need room for the file plus a safety margin.
    if let Some(free) = free_space(&dir) {
        let have = std::fs::metadata(part_path(m)).map(|x| x.len()).unwrap_or(0);
        if free < (m.size - have.min(m.size)) + 500 * 1024 * 1024 {
            bail!("Недостаточно места на диске: нужно {:.1} ГБ, свободно {:.1} ГБ", m.size as f64 / 1e9, free as f64 / 1e9);
        }
    }
    let part = part_path(m);
    let mut cmd = tokio::process::Command::new("/usr/bin/curl");
    cmd.args(["-L", "--fail", "--silent", "--show-error", "--retry", "3", "-C", "-", "-o"])
        .arg(&part)
        .arg(m.url);

    // curl's own progress output isn't line based; watch the file size instead.
    let done = Arc::new(AtomicBool::new(false));
    let (d2, c2, p2, total) = (done.clone(), ctx.clone(), part.clone(), m.size);
    let poller = tokio::spawn(async move {
        let mut last = (std::time::Instant::now(), std::fs::metadata(&p2).map(|x| x.len()).unwrap_or(0));
        while !d2.load(Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            let now = std::fs::metadata(&p2).map(|x| x.len()).unwrap_or(0);
            let dt = last.0.elapsed().as_secs_f64();
            if dt >= 1.5 {
                let speed = (now.saturating_sub(last.1)) as f64 / dt / 1_048_576.0;
                c2.progress_msg(now as f64 / total as f64 * 0.97, format!("Загрузка {:.0} / {:.0} МБ · {:.1} МБ/с", now as f64 / 1_048_576.0, total as f64 / 1_048_576.0, speed));
                last = (std::time::Instant::now(), now);
            } else {
                c2.progress(now as f64 / total as f64 * 0.97);
            }
        }
    });
    ctx.progress_msg(0.0, "Подключение…");
    let res = ctx.run(cmd, |_| {}).await;
    done.store(true, Ordering::SeqCst);
    let _ = poller.await;
    res?; // partial file is kept so the download can resume later

    ctx.progress_msg(0.98, "Проверка целостности…");
    let len = std::fs::metadata(&part)?.len();
    let p3 = part.clone();
    let hash = tokio::task::spawn_blocking(move || sha256_file(&p3)).await??;
    if len != m.size || hash != m.sha256 {
        let _ = std::fs::remove_file(&part);
        bail!("Файл модели повреждён при загрузке (контрольная сумма не совпала). Попробуйте ещё раз.");
    }
    std::fs::rename(&part, &dest)?;
    Ok(dest)
}

pub fn delete(id: &str) -> Result<()> {
    let m = spec(id)?;
    for p in [path_of(m), part_path(m)] {
        if p.exists() {
            std::fs::remove_file(&p)?;
        }
    }
    Ok(())
}

pub fn free_space(dir: &Path) -> Option<u64> {
    use std::ffi::CString;
    let c = CString::new(dir.as_os_str().to_string_lossy().as_bytes()).ok()?;
    let mut st: libc::statfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statfs(c.as_ptr(), &mut st) } != 0 {
        return None;
    }
    Some(st.f_bavail as u64 * st.f_bsize as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_is_consistent() {
        for m in CATALOG {
            assert_eq!(m.sha256.len(), 64, "{}", m.id);
            assert!(m.url.ends_with(m.file_name), "{}", m.id);
            assert!(m.size > 0);
        }
        assert!(spec("whisper-turbo").is_ok());
        assert!(spec("nope").is_err());
    }

    #[test]
    fn sha256_works() {
        let p = std::env::temp_dir().join(format!("clipmaker-sha-{}", std::process::id()));
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(sha256_file(&p).unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn free_space_is_reported() {
        assert!(free_space(Path::new("/")).unwrap() > 0);
    }
}
