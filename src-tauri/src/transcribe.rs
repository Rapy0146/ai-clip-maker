//! Speech → text with per-word timings (whisper.cpp, Metal GPU).
//!
//! Pipeline: ffmpeg extracts 16 kHz mono WAV → whisper-cli with Silero VAD
//! (skips silence/music, fewer hallucinations) → tokens are merged into words.
//! The transcript is stored next to the project (not in the cache), so user
//! corrections survive "clear temporary files".

use crate::jobs::{ffmpeg_progress_seconds, JobCtx};
use crate::{models, paths, tools};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Word {
    /// Text including attached punctuation, e.g. "привет,"
    pub t: String,
    /// Start / end in seconds.
    pub s: f64,
    pub e: f64,
    /// Recognition confidence 0..1
    pub p: f32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    pub version: u32,
    pub media_id: String,
    pub language: String,
    pub model: String,
    pub created_at: i64,
    pub words: Vec<Word>,
    /// True once the user edited words by hand.
    #[serde(default)]
    pub edited: bool,
}

pub fn transcript_path(project_id: &str, media_id: &str) -> Result<PathBuf> {
    paths::validate_id(media_id)?;
    Ok(paths::project_dir(project_id)?.join("transcripts").join(format!("{media_id}.json")))
}

pub fn audio_path(project_id: &str, media_id: &str) -> Result<PathBuf> {
    paths::validate_id(media_id)?;
    Ok(paths::project_cache_dir(project_id)?.join("audio").join(format!("{media_id}.wav")))
}

pub fn load(project_id: &str, media_id: &str) -> Result<Option<Transcript>> {
    let p = transcript_path(project_id, media_id)?;
    if !p.exists() {
        return Ok(None);
    }
    let t = std::fs::read_to_string(&p)?;
    Ok(Some(serde_json::from_str(&t).context("Файл транскрипта повреждён")?))
}

pub fn save(project_id: &str, t: &Transcript) -> Result<()> {
    let p = transcript_path(project_id, &t.media_id)?;
    paths::write_atomic(&p, &serde_json::to_vec(t)?)
}

/// whisper `-ojf` JSON → words. BPE tokens without a leading space continue
/// the previous word ("за" + "работал"); special tokens are dropped.
pub fn words_from_whisper_json(v: &Value) -> Vec<Word> {
    let mut words: Vec<Word> = Vec::new();
    for seg in v["transcription"].as_array().into_iter().flatten() {
        let mut first_in_segment = true;
        for tok in seg["tokens"].as_array().into_iter().flatten() {
            let text = tok["text"].as_str().unwrap_or("");
            if text.is_empty() || (text.starts_with("[_") && text.ends_with(']')) {
                continue;
            }
            let s = tok["offsets"]["from"].as_f64().unwrap_or(0.0) / 1000.0;
            let e = tok["offsets"]["to"].as_f64().unwrap_or(0.0) / 1000.0;
            let p = tok["p"].as_f64().unwrap_or(1.0) as f32;
            let starts_word = text.starts_with(' ') || first_in_segment || words.is_empty();
            let is_punct = text.trim().chars().all(|c| !c.is_alphanumeric());
            first_in_segment = false;
            if starts_word && !(is_punct && !words.is_empty() && !text.starts_with(' ')) {
                words.push(Word { t: text.trim().to_string(), s, e: e.max(s), p });
            } else if let Some(w) = words.last_mut() {
                w.t.push_str(text.trim_end());
                if !is_punct {
                    w.e = w.e.max(e);
                    w.p = w.p.min(p);
                }
            }
        }
    }
    // Drop empties, keep times monotonic.
    words.retain(|w| !w.t.trim().is_empty());
    for i in 1..words.len() {
        if words[i].s < words[i - 1].s {
            words[i].s = words[i - 1].s;
        }
        if words[i].e < words[i].s {
            words[i].e = words[i].s;
        }
    }
    words
}

pub async fn extract_audio(ctx: &JobCtx, input: &Path, out: &Path, duration: f64, span: (f64, f64)) -> Result<()> {
    let ffmpeg = tools::require("ffmpeg")?;
    if let Some(d) = out.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = out.with_extension("part.wav");
    let mut cmd = tokio::process::Command::new(ffmpeg);
    cmd.args(["-y", "-v", "error", "-nostats", "-progress", "pipe:1", "-i"])
        .arg(input)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"])
        .arg(&tmp);
    let c = ctx.clone();
    let res = ctx
        .run(cmd, move |l| {
            if let Some(t) = ffmpeg_progress_seconds(l) {
                c.progress_msg(span.0 + (t / duration.max(0.1)).min(1.0) * (span.1 - span.0), "Извлечение звука…");
            }
        })
        .await;
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, out)?;
    Ok(())
}

pub struct Options {
    pub project_id: String,
    pub media_id: String,
    pub source: PathBuf,
    pub duration: f64,
    /// "auto", "ru", "en", …
    pub language: String,
    pub model_id: String,
}

pub async fn run(ctx: &JobCtx, o: Options) -> Result<Transcript> {
    let whisper = tools::require("whisper-cli")?;
    let model = models::require(&o.model_id)?;
    let vad = models::require("vad-silero").ok();
    // Never keep the language model in memory while whisper runs (8 GB Macs).
    crate::llm::shutdown().await;

    let wav = audio_path(&o.project_id, &o.media_id)?;
    if !wav.exists() {
        extract_audio(ctx, &o.source, &wav, o.duration, (0.0, 0.08)).await?;
    }
    ctx.check()?;

    let out_base = wav.with_file_name(format!("{}.whisper", o.media_id));
    let out_json = out_base.with_extension("whisper.json");
    let _ = std::fs::remove_file(&out_json);
    let lang = if o.language.is_empty() { "auto".to_string() } else { o.language.clone() };
    if !lang.chars().all(|c| c.is_ascii_alphabetic()) || lang.len() > 5 {
        bail!("Некорректный язык: {lang}");
    }
    let mut cmd = tokio::process::Command::new(whisper);
    cmd.arg("-m").arg(&model).arg("-f").arg(&wav).args(["-l", &lang, "-t", "4", "-ojf", "-pp", "-np", "-of"]).arg(&out_base);
    if let Some(v) = &vad {
        cmd.arg("--vad").arg("-vm").arg(v);
    }
    ctx.progress_msg(0.1, "Распознавание речи…");
    let c = ctx.clone();
    let detected = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
    let d2 = detected.clone();
    ctx.run_full(cmd, |_| {}, move |l| {
        if let Some(p) = l.split("progress =").nth(1).and_then(|x| x.trim().trim_end_matches('%').trim().parse::<f64>().ok()) {
            c.progress_msg(0.1 + p / 100.0 * 0.88, format!("Распознавание речи… {p:.0}%"));
        }
        // "whisper_full_with_state: auto-detected language: ru (p = 0.99)"
        if let Some(rest) = l.split("auto-detected language:").nth(1) {
            *d2.lock().unwrap() = rest.split_whitespace().next().map(String::from);
        }
    })
    .await?;

    let text = std::fs::read_to_string(&out_json).context("whisper не создал результат")?;
    let v: Value = serde_json::from_str(&text)?;
    let _ = std::fs::remove_file(&out_json);
    let words = words_from_whisper_json(&v);
    let language = detected.lock().unwrap().clone().or_else(|| v["result"]["language"].as_str().map(String::from)).unwrap_or(lang);
    let t = Transcript {
        version: 1,
        media_id: o.media_id.clone(),
        language,
        model: o.model_id.clone(),
        created_at: chrono::Utc::now().timestamp_millis(),
        words,
        edited: false,
    };
    save(&o.project_id, &t)?;
    Ok(t)
}

/// Loudness envelope of the extracted WAV: RMS in dBFS per `window` seconds.
/// Used as a cheap "emotion/energy" signal for highlight ranking.
pub fn loudness_envelope(wav: &Path, window: f64) -> Result<Vec<f32>> {
    let bytes = std::fs::read(wav)?;
    // Find the "data" chunk of a PCM16 WAV.
    let mut i = 12;
    let mut data: &[u8] = &[];
    while i + 8 <= bytes.len() {
        let id = &bytes[i..i + 4];
        let len = u32::from_le_bytes(bytes[i + 4..i + 8].try_into().unwrap()) as usize;
        if id == b"data" {
            data = &bytes[i + 8..(i + 8 + len).min(bytes.len())];
            break;
        }
        i += 8 + len + (len & 1);
    }
    if data.is_empty() {
        bail!("WAV без данных");
    }
    let per = (16000.0 * window) as usize;
    let samples: Vec<i16> = data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
    Ok(samples
        .chunks(per.max(1))
        .map(|c| {
            let ms = c.iter().map(|&x| (x as f64 / 32768.0).powi(2)).sum::<f64>() / c.len() as f64;
            (10.0 * (ms.max(1e-10)).log10()) as f32
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tok(text: &str, from: i64, to: i64) -> Value {
        json!({"text": text, "offsets": {"from": from, "to": to}, "p": 0.9})
    }

    #[test]
    fn merges_subword_tokens_and_punctuation() {
        let v = json!({"transcription": [
            {"tokens": [tok("[_BEG_]", 0, 0), tok(" Всем", 50, 200), tok(" при", 260, 400), tok("вет", 400, 520), tok(",", 780, 780), tok(" это", 860, 970)]},
            {"tokens": [tok("Новый", 2000, 2300), tok(" сегмент", 2300, 2700), tok("!", 2700, 2700), tok("[_TT_150]", 3000, 3000)]}
        ]});
        let w = words_from_whisper_json(&v);
        let texts: Vec<&str> = w.iter().map(|x| x.t.as_str()).collect();
        assert_eq!(texts, vec!["Всем", "привет,", "это", "Новый", "сегмент!"]);
        assert_eq!((w[1].s, w[1].e), (0.26, 0.52), "punctuation does not stretch the word");
        assert_eq!(w[3].s, 2.0);
    }

    #[test]
    fn loudness_of_generated_wav() {
        // 1 s silence + 1 s full-scale square wave
        let mut pcm: Vec<u8> = Vec::new();
        for i in 0..32000 {
            let v: i16 = if i < 16000 { 0 } else if i % 2 == 0 { 16000 } else { -16000 };
            pcm.extend_from_slice(&v.to_le_bytes());
        }
        let mut wav = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&[1, 0, 1, 0]);
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&32000u32.to_le_bytes());
        wav.extend_from_slice(&[2, 0, 16, 0]);
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&(pcm.len() as u32).to_le_bytes());
        wav.extend_from_slice(&pcm);
        let p = std::env::temp_dir().join(format!("clipmaker-loud-{}.wav", std::process::id()));
        std::fs::write(&p, wav).unwrap();
        let env = loudness_envelope(&p, 0.5).unwrap();
        assert_eq!(env.len(), 4);
        assert!(env[0] < -90.0 && env[3] > -7.0, "{env:?}");
        let _ = std::fs::remove_file(p);
    }
}
