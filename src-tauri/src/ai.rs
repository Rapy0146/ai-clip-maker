//! AI analysis on top of the transcript: highlights, natural-language search,
//! titles/descriptions/hashtags/hooks.
//!
//! Clip boundaries always fall on sentence boundaries, so speech is never cut
//! mid-sentence; lengths are then fitted to the requested duration range.

use crate::jobs::JobCtx;
use crate::llm::Llm;
use crate::transcribe::Word;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

// ---------------------------------------------------------------- sentences

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sentence {
    pub s: f64,
    pub e: f64,
    pub text: String,
    /// Word index range [w0, w1)
    pub w0: usize,
    pub w1: usize,
}

const MAX_PAUSE: f64 = 1.2;
const MAX_SENTENCE: f64 = 30.0;

fn ends_sentence(t: &str) -> bool {
    let t = t.trim_end_matches(['"', '»', ')', '\'', '”']);
    t.ends_with('.') || t.ends_with('!') || t.ends_with('?') || t.ends_with('…')
}

pub fn sentences(words: &[Word]) -> Vec<Sentence> {
    let mut out = Vec::new();
    let mut start = 0;
    for i in 0..words.len() {
        let last = i + 1 == words.len();
        let gap = if last { 0.0 } else { words[i + 1].s - words[i].e };
        let long = words[i].e - words[start].s > MAX_SENTENCE;
        if last || ends_sentence(&words[i].t) || gap > MAX_PAUSE || long {
            let text = words[start..=i].iter().map(|w| w.t.as_str()).collect::<Vec<_>>().join(" ");
            out.push(Sentence { s: words[start].s, e: words[i].e, text, w0: start, w1: i + 1 });
            start = i + 1;
        }
    }
    out
}

// ---------------------------------------------------------------- signals

#[derive(Clone, Debug, Default)]
pub struct Signals {
    /// Loudness z-score per sentence.
    pub energy: Vec<f64>,
}

impl Signals {
    pub fn compute(sents: &[Sentence], envelope: Option<&[f32]>, window: f64) -> Self {
        let Some(env) = envelope else { return Self { energy: vec![0.0; sents.len()] } };
        let raw: Vec<f64> = sents
            .iter()
            .map(|s| {
                let a = ((s.s / window) as usize).min(env.len().saturating_sub(1));
                let b = ((s.e / window).ceil() as usize).clamp(a + 1, env.len());
                let v = &env[a..b];
                v.iter().map(|x| *x as f64).sum::<f64>() / v.len().max(1) as f64
            })
            .collect();
        let n = raw.len().max(1) as f64;
        let mean = raw.iter().sum::<f64>() / n;
        let sd = (raw.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / n).sqrt().max(0.5);
        Self { energy: raw.iter().map(|x| (x - mean) / sd).collect() }
    }

    /// 0..100 "liveliness" of a sentence range: energy, exclamations, laughter.
    pub fn score(&self, sents: &[Sentence], a: usize, b: usize) -> f64 {
        let range = &sents[a..=b];
        let energy = self.energy.get(a..=b).map(|e| e.iter().sum::<f64>() / e.len() as f64).unwrap_or(0.0);
        let text: String = range.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ").to_lowercase();
        let excl = text.matches('!').count() as f64;
        let quest = text.matches('?').count() as f64;
        let laugh = ["смех", "laugh", "хаха", "ха-ха", "haha", "(смеётся)", "[смех]"].iter().map(|k| text.matches(k).count()).sum::<usize>() as f64;
        (50.0 + energy * 15.0 + excl * 6.0 + quest * 3.0 + laugh * 12.0).clamp(0.0, 100.0)
    }
}

// ---------------------------------------------------------------- fitting

/// Grow/shrink a sentence range so the clip lasts between min and max
/// seconds. Grows forward first (finish the thought), then backward;
/// shrinks from the end (keep the hook at the start).
pub fn fit_range(sents: &[Sentence], mut a: usize, mut b: usize, min: f64, max: f64) -> (usize, usize) {
    let n = sents.len();
    if n == 0 {
        return (0, 0);
    }
    a = a.min(n - 1);
    b = b.clamp(a, n - 1);
    let dur = |a: usize, b: usize| sents[b].e - sents[a].s;
    while dur(a, b) < min {
        let can_fwd = b + 1 < n && dur(a, b + 1) <= max;
        let can_back = a > 0 && dur(a - 1, b) <= max;
        if can_fwd {
            b += 1;
        } else if can_back {
            a -= 1;
        } else {
            break;
        }
    }
    while dur(a, b) > max && b > a {
        b -= 1;
    }
    while dur(a, b) > max && a < b {
        a += 1;
    }
    (a, b)
}

/// After fitting into [min, max], keep adding whole sentences while that
/// brings the length closer to an explicit target ("make it 45 seconds").
pub fn fit_target(sents: &[Sentence], a: usize, b: usize, target: f64, max: f64) -> (usize, usize) {
    let (mut a, mut b) = (a, b);
    let dur = |a: usize, b: usize| sents[b].e - sents[a].s;
    loop {
        let cur = (dur(a, b) - target).abs();
        let fwd = (b + 1 < sents.len()).then(|| dur(a, b + 1)).filter(|d| *d <= max && (d - target).abs() < cur);
        let back = (a > 0).then(|| dur(a - 1, b)).filter(|d| *d <= max && (d - target).abs() < cur);
        match (fwd, back) {
            (Some(f), Some(bk)) if (bk - target).abs() < (f - target).abs() => a -= 1,
            (Some(_), _) => b += 1,
            (None, Some(_)) => a -= 1,
            (None, None) => break,
        }
    }
    (a, b)
}

// ---------------------------------------------------------------- highlights

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Highlight {
    pub id: String,
    pub start: f64,
    pub end: f64,
    pub title: String,
    pub description: String,
    pub reason: String,
    pub score: u32,
    pub clip_title: String,
    pub category: String,
    pub first_sentence: usize,
    pub last_sentence: usize,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HighlightOptions {
    pub min_duration: f64,
    pub max_duration: f64,
    pub count: usize,
    pub language: String,
}

const CATEGORIES: &[&str] = &["funny", "story", "insight", "conflict", "emotion", "advice", "twist", "quote"];

fn fmt_ts(t: f64) -> String {
    let t = t.max(0.0) as u64;
    if t >= 3600 {
        format!("{}:{:02}:{:02}", t / 3600, t / 60 % 60, t % 60)
    } else {
        format!("{:02}:{:02}", t / 60, t % 60)
    }
}

/// Split sentences into overlapping blocks small enough for an 8k context.
pub fn blocks(sents: &[Sentence], max_chars: usize, overlap: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut a = 0;
    while a < sents.len() {
        let mut b = a;
        let mut chars = 0;
        while b < sents.len() && (chars + sents[b].text.chars().count() <= max_chars || b == a) {
            chars += sents[b].text.chars().count() + 16;
            b += 1;
        }
        out.push((a, b - 1));
        if b >= sents.len() {
            break;
        }
        a = (b - overlap.min(b - a - 1)).max(a + 1);
    }
    out
}

fn numbered(sents: &[Sentence], a: usize, b: usize) -> String {
    (a..=b)
        .map(|i| format!("[{}] ({}, {:.0}s) {}", i, fmt_ts(sents[i].s), sents[i].e - sents[i].s, sents[i].text))
        .collect::<Vec<_>>()
        .join("\n")
}

const EDITOR_SYSTEM: &str = "You are an expert editor of short vertical videos (TikTok, Instagram Reels, YouTube Shorts). \
You read numbered transcripts of long videos (podcasts, interviews, streams, lectures) and find moments that work as standalone clips. \
You judge by meaning, not only by emotion: funny stories and jokes, strong or controversial opinions, quotable thoughts, conflicts and disagreements, \
surprising twists, vivid personal stories, emotional reactions, genuinely useful advice. Be selective and honest with scores.";

fn moments_schema(max_items: usize) -> Value {
    json!({
        "type": "object",
        "properties": {
            "moments": {
                "type": "array",
                "maxItems": max_items,
                "items": {
                    "type": "object",
                    "properties": {
                        "start": {"type": "integer"},
                        "end": {"type": "integer"},
                        "title": {"type": "string", "maxLength": 60},
                        "description": {"type": "string", "maxLength": 140},
                        "reason": {"type": "string", "maxLength": 160},
                        "score": {"type": "integer", "minimum": 1, "maximum": 100},
                        "clip_title": {"type": "string", "maxLength": 70},
                        "category": {"type": "string", "enum": CATEGORIES}
                    },
                    "required": ["start", "end", "title", "description", "reason", "score", "clip_title", "category"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["moments"],
        "additionalProperties": false
    })
}

fn lang_name(code: &str) -> &str {
    match code {
        "ru" => "Russian",
        "en" => "English",
        "uk" => "Ukrainian",
        "de" => "German",
        "es" => "Spanish",
        "fr" => "French",
        _ => "the same language as the transcript",
    }
}

pub async fn find_highlights(ctx: &JobCtx, llm: &Llm, words: &[Word], envelope: Option<&[f32]>, o: &HighlightOptions) -> Result<Vec<Highlight>> {
    let sents = sentences(words);
    if sents.is_empty() {
        anyhow::bail!("В транскрипте нет речи");
    }
    let sig = Signals::compute(&sents, envelope, 0.25);
    let blocks = blocks(&sents, 3200, 2);
    let per_block = ((o.count as f64 * 1.6) / blocks.len() as f64).ceil().clamp(1.0, 6.0) as usize;
    let lang = lang_name(&o.language);
    let mut cands: Vec<Highlight> = Vec::new();

    for (bi, &(a, b)) in blocks.iter().enumerate() {
        ctx.check()?;
        ctx.progress_msg(bi as f64 / blocks.len() as f64 * 0.95, format!("AI анализирует фрагмент {} из {}…", bi + 1, blocks.len()));
        let user = format!(
            "Transcript part {part}/{total} of a video ({lang}).\n\
             Target clip length: {min:.0}–{max:.0} seconds (each line shows its start time and duration).\n\
             Pick up to {k} best moments from this part. Rules:\n\
             - A moment must be understandable on its own: start where a thought or story begins (not mid-thought, not with words referring back), \
               end where it is complete. Never end in the middle of a story or argument.\n\
             - The first sentence should hook the viewer.\n\
             - Skip greetings, introductions, small talk, filler, ads, and goodbyes.\n\
             - If nothing here is genuinely interesting, return an empty list.\n\
             - title and clip_title in {lang}; description and reason in Russian, one short sentence each (max ~15 words).\n\
             - start/end are sentence numbers from the transcript (end inclusive).\n\
             - score: integer from 1 to 100 — how likely this clip is to go viral (90+ exceptional, 70–89 strong, 50–69 average, below 50 weak).\n\n\
             Transcript:\n{text}",
            part = bi + 1,
            total = blocks.len(),
            min = o.min_duration,
            max = o.max_duration,
            k = per_block,
            text = numbered(&sents, a, b)
        );
        let v = llm.json(Some(ctx), EDITOR_SYSTEM, &user, &moments_schema(per_block), 280 * per_block as u32 + 80).await?;
        for m in v["moments"].as_array().into_iter().flatten() {
            let (Some(ms), Some(me)) = (m["start"].as_u64(), m["end"].as_u64()) else { continue };
            let (ms, me) = (ms as usize, me as usize);
            if ms < a || ms > b || me < ms {
                continue; // model referenced sentences outside this block
            }
            let (fa, fb) = fit_range(&sents, ms, me.min(sents.len() - 1), o.min_duration, o.max_duration);
            let llm_score = m["score"].as_u64().unwrap_or(50).min(100) as f64;
            let score = (llm_score * 0.85 + sig.score(&sents, fa, fb) * 0.15).round() as u32;
            cands.push(Highlight {
                id: uuid::Uuid::new_v4().to_string(),
                start: sents[fa].s,
                end: sents[fb].e,
                title: m["title"].as_str().unwrap_or("").trim().to_string(),
                description: m["description"].as_str().unwrap_or("").trim().to_string(),
                reason: m["reason"].as_str().unwrap_or("").trim().to_string(),
                score,
                clip_title: m["clip_title"].as_str().unwrap_or("").trim().to_string(),
                category: m["category"].as_str().unwrap_or("story").to_string(),
                first_sentence: fa,
                last_sentence: fb,
            });
        }
    }
    Ok(dedupe_and_rank(cands, o.count))
}

/// Remove near-duplicates (overlapping > 40%), keep the best `count`.
pub fn dedupe_and_rank(mut c: Vec<Highlight>, count: usize) -> Vec<Highlight> {
    c.sort_by(|a, b| b.score.cmp(&a.score));
    let mut out: Vec<Highlight> = Vec::new();
    for h in c {
        let dup = out.iter().any(|o| {
            let inter = (h.end.min(o.end) - h.start.max(o.start)).max(0.0);
            inter / (h.end - h.start).min(o.end - o.start).max(0.1) > 0.4
        });
        if !dup {
            out.push(h);
        }
        if out.len() >= count {
            break;
        }
    }
    out
}

// ---------------------------------------------------------------- NL search

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ParsedQuery {
    pub topic: String,
    #[serde(alias = "after_sec")]
    pub after_sec: Option<f64>,
    #[serde(alias = "before_sec")]
    pub before_sec: Option<f64>,
    #[serde(alias = "duration_sec")]
    pub duration_sec: Option<f64>,
}

pub async fn parse_query(ctx: &JobCtx, llm: &Llm, query: &str, video_duration: f64) -> Result<ParsedQuery> {
    let schema = json!({
        "type": "object",
        "properties": {
            "topic": {"type": "string"},
            "after_sec": {"type": ["number", "null"]},
            "before_sec": {"type": ["number", "null"]},
            "duration_sec": {"type": ["number", "null"]}
        },
        "required": ["topic", "after_sec", "before_sec", "duration_sec"],
        "additionalProperties": false
    });
    let user = format!(
        "A user asks to find a moment in a video that is {:.0} seconds long ({}).\n\
         Request: \"{}\"\n\
         Extract: topic — what the moment is about, rephrased as a short description (keep the request's language); \
         after_sec / before_sec — time limits in seconds if the user mentioned them (\"after the 20th minute\" → after_sec 1200), else null; \
         duration_sec — desired clip length in seconds if mentioned, else null.",
        video_duration,
        fmt_ts(video_duration),
        query
    );
    let v = llm.json(Some(ctx), "You convert user requests into structured search parameters. Answer only with JSON.", &user, &schema, 300).await?;
    Ok(serde_json::from_value(v)?)
}

pub async fn search_moment(
    ctx: &JobCtx,
    llm: &Llm,
    words: &[Word],
    query: &str,
    video_duration: f64,
    default_range: (f64, f64),
) -> Result<(ParsedQuery, Vec<Highlight>)> {
    ctx.progress_msg(0.02, "AI разбирает запрос…");
    let q = parse_query(ctx, llm, query, video_duration).await?;
    let sents = sentences(words);
    let after = q.after_sec.unwrap_or(0.0);
    let before = q.before_sec.unwrap_or(f64::MAX);
    let idx: Vec<usize> = (0..sents.len()).filter(|&i| sents[i].e > after && sents[i].s < before).collect();
    if idx.is_empty() {
        anyhow::bail!("В указанном промежутке времени нет речи");
    }
    let (min, max) = match q.duration_sec {
        Some(d) if d > 3.0 => ((d * 0.8).max(3.0), d * 1.25),
        _ => default_range,
    };
    let schema = json!({
        "type": "object",
        "properties": {
            "found": {"type": "boolean"},
            "start": {"type": "integer"},
            "end": {"type": "integer"},
            "title": {"type": "string", "maxLength": 70},
            "reason": {"type": "string", "maxLength": 200},
            "relevance": {"type": "integer", "minimum": 0, "maximum": 100}
        },
        "required": ["found", "start", "end", "title", "reason", "relevance"],
        "additionalProperties": false
    });
    let sub_blocks = blocks(&sents[idx[0]..=idx[idx.len() - 1]], 3200, 2);
    let mut cands = Vec::new();
    for (bi, &(ra, rb)) in sub_blocks.iter().enumerate() {
        ctx.check()?;
        let (a, b) = (idx[0] + ra, idx[0] + rb);
        ctx.progress_msg(0.1 + bi as f64 / sub_blocks.len() as f64 * 0.85, format!("AI ищет: фрагмент {} из {}…", bi + 1, sub_blocks.len()));
        let user = format!(
            "Find the passage in this transcript that best matches: \"{}\".\n\
             If no passage really matches, set found=false. start/end are sentence numbers (end inclusive); \
             include the whole story/answer about the topic. title: short title in the transcript language; reason: one sentence in Russian, why this passage matches. \
             relevance: integer 0–100, how well it matches the request (100 = exactly what was asked).\n\n\
             Transcript:\n{}",
            q.topic,
            numbered(&sents, a, b)
        );
        let v = llm.json(Some(ctx), EDITOR_SYSTEM, &user, &schema, 400).await?;
        if !v["found"].as_bool().unwrap_or(false) {
            continue;
        }
        let (Some(ms), Some(me)) = (v["start"].as_u64(), v["end"].as_u64()) else { continue };
        let (ms, me) = (ms as usize, me as usize);
        if ms < a || ms > b || me < ms {
            continue;
        }
        let (mut fa, mut fb) = fit_range(&sents, ms, me.min(sents.len() - 1), min, max);
        if let Some(d) = q.duration_sec.filter(|d| *d > 3.0) {
            (fa, fb) = fit_target(&sents, fa, fb, d, max);
        }
        cands.push(Highlight {
            id: uuid::Uuid::new_v4().to_string(),
            start: sents[fa].s,
            end: sents[fb].e,
            title: v["title"].as_str().unwrap_or("").to_string(),
            description: q.topic.clone(),
            reason: v["reason"].as_str().unwrap_or("").to_string(),
            score: v["relevance"].as_u64().unwrap_or(0) as u32,
            clip_title: v["title"].as_str().unwrap_or("").to_string(),
            category: "search".into(),
            first_sentence: fa,
            last_sentence: fb,
        });
    }
    Ok((q, dedupe_and_rank(cands, 3)))
}

// ---------------------------------------------------------------- texts

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClipTexts {
    pub titles: Vec<String>,
    pub description: String,
    pub hashtags: Vec<String>,
    pub hooks: Vec<Hook>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Hook {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
}

pub async fn clip_texts(ctx: &JobCtx, llm: &Llm, transcript_text: &str, language: &str) -> Result<ClipTexts> {
    let schema = json!({
        "type": "object",
        "properties": {
            "titles": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 5},
            "description": {"type": "string"},
            "hashtags": {"type": "array", "items": {"type": "string"}, "minItems": 5, "maxItems": 12},
            "hooks": {
                "type": "array", "minItems": 4, "maxItems": 4,
                "items": {
                    "type": "object",
                    "properties": {
                        "type": {"type": "string", "enum": ["provocative", "question", "fact", "quote"]},
                        "text": {"type": "string"}
                    },
                    "required": ["type", "text"],
                    "additionalProperties": false
                }
            }
        },
        "required": ["titles", "description", "hashtags", "hooks"],
        "additionalProperties": false
    });
    let lang = lang_name(language);
    let user = format!(
        "Here is the transcript of a short vertical clip. Write everything in {lang}.\n\
         - titles: 5 catchy titles for TikTok/Reels/Shorts (max ~60 characters, no clickbait lies, no emojis spam).\n\
         - description: 1–3 sentences for the post description.\n\
         - hashtags: relevant topical hashtags with #, mix of broad and specific.\n\
         - hooks: 4 opening lines to put on screen in the first seconds — one provocative statement, one intriguing question, \
           one surprising fact taken from the clip, one strong quote taken verbatim from the clip. Max ~80 characters each. Do not invent facts.\n\n\
         Transcript:\n{transcript_text}"
    );
    ctx.progress_msg(0.1, "AI пишет заголовки и описание…");
    let v = llm.json(Some(ctx), EDITOR_SYSTEM, &user, &schema, 900).await?;
    let mut t: ClipTexts = serde_json::from_value(v)?;
    t.hashtags = t
        .hashtags
        .into_iter()
        .map(|h| {
            let h = h.trim().replace(' ', "");
            if h.starts_with('#') { h } else { format!("#{h}") }
        })
        .filter(|h| h.len() > 1)
        .collect();
    Ok(t)
}

// ---------------------------------------------------------------- overlays

/// Turn "show the banner at the bottom from 5 to 12 s" into placement values.
pub async fn overlay_from_command(ctx: &JobCtx, llm: &Llm, command: &str, kind: &str, clip_duration: f64) -> Result<Value> {
    let schema = json!({
        "type": "object",
        "properties": {
            "x": {"type": "number", "minimum": 0, "maximum": 1},
            "y": {"type": "number", "minimum": 0, "maximum": 1},
            "width": {"type": "number", "minimum": 0.05, "maximum": 1},
            "start": {"type": "number", "minimum": 0},
            "end": {"type": ["number", "null"]},
            "opacity": {"type": "number", "minimum": 0.05, "maximum": 1},
            "animation": {"type": "string", "enum": ["none", "fade", "slide", "pop"]},
            "text": {"type": ["string", "null"]}
        },
        "required": ["x", "y", "width", "start", "end", "opacity", "animation", "text"],
        "additionalProperties": false
    });
    let user = format!(
        "A vertical 1080x1920 video clip lasts {clip_duration:.1} seconds. The user places a {kind} element (image banner/logo, or a text label / call-to-action button) and says:\n\
         \"{command}\"\n\
         Return the placement. Coordinates are the CENTRE of the element as fractions of the frame (x: 0 left … 1 right, y: 0 top … 1 bottom). \
         Reference points: top-left corner x 0.18 y 0.08; top-right x 0.82 y 0.08; top-centre x 0.5 y 0.08; centre x 0.5 y 0.5; \
         bottom-centre x 0.5 y 0.86 (above platform UI); bottom-left x 0.2 y 0.86; bottom-right x 0.8 y 0.86. \
         width: fraction of frame width — logo/watermark ~0.2, banner ~0.8, button ~0.6 (keep the previous meaning if not mentioned). \
         start/end in seconds; \"the whole clip\" → start 0, end null. opacity 1 unless asked (watermark ~0.5). \
         animation: fade unless the user asks otherwise. text: only if the user dictates the label text, else null."
    );
    ctx.progress_msg(0.1, "AI размещает элемент…");
    let v = llm.json(Some(ctx), "You convert placement instructions for video overlays into JSON. Answer only with JSON.", &user, &schema, 200).await?;
    Ok(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(t: &str, s: f64, e: f64) -> Word {
        Word { t: t.into(), s, e, p: 1.0 }
    }

    fn sample() -> Vec<Word> {
        vec![
            w("Привет.", 0.0, 0.5),
            w("Это", 0.6, 0.8),
            w("история!", 0.8, 1.5),
            w("Пауза", 4.0, 4.5), // >1.2 s gap → new sentence even without a period
            w("тут", 4.6, 5.0),
            w("А", 5.1, 5.2),
            w("вопрос?", 5.2, 6.0),
        ]
    }

    #[test]
    fn splits_sentences_on_punctuation_and_pauses() {
        let s = sentences(&sample());
        let t: Vec<&str> = s.iter().map(|x| x.text.as_str()).collect();
        assert_eq!(t, vec!["Привет.", "Это история!", "Пауза тут А вопрос?"]);
        assert_eq!((s[1].s, s[1].e), (0.6, 1.5));
    }

    fn sents(durs: &[f64]) -> Vec<Sentence> {
        let mut t = 0.0;
        durs.iter()
            .enumerate()
            .map(|(i, d)| {
                let s = Sentence { s: t, e: t + d, text: format!("s{i}"), w0: i, w1: i + 1 };
                t += d + 0.3;
                s
            })
            .collect()
    }

    #[test]
    fn fit_grows_forward_then_back_and_shrinks_from_end() {
        let s = sents(&[5.0, 5.0, 5.0, 5.0, 5.0, 5.0]);
        // too short → grow forward
        assert_eq!(fit_range(&s, 1, 1, 14.0, 20.0), (1, 3));
        // at the end → grow backward
        assert_eq!(fit_range(&s, 5, 5, 14.0, 20.0), (3, 5));
        // too long → drop sentences from the end, keep the start
        assert_eq!(fit_range(&s, 0, 5, 5.0, 11.0), (0, 1));
    }

    #[test]
    fn fit_target_approaches_requested_length() {
        let s = sents(&[8.0; 10]); // 8 s sentences, 0.3 s gaps
        let (a, b) = fit_target(&s, 2, 5, 45.0, 56.0); // starts at 32.9 s
        let d = s[b].e - s[a].s;
        assert!((d - 45.0).abs() < 5.0, "got {d}");
    }

    #[test]
    fn blocks_overlap_and_cover_everything() {
        let s = sents(&[1.0; 50]);
        let b = blocks(&s, 60, 2);
        assert_eq!(b.first().unwrap().0, 0);
        assert_eq!(b.last().unwrap().1, 49);
        for win in b.windows(2) {
            assert!(win[1].0 <= win[0].1, "blocks overlap");
            assert!(win[1].0 > win[0].0, "progress");
        }
    }

    #[test]
    fn schema_keeps_field_order() {
        // The model writes fields in schema order: it must pick the range
        // and explain it before scoring (alphabetical order broke scores).
        let s = moments_schema(3);
        let keys: Vec<&String> = s["properties"]["moments"]["items"]["properties"].as_object().unwrap().keys().collect();
        assert_eq!(keys[0], "start");
        assert_eq!(keys[1], "end");
        let pos = |k: &str| keys.iter().position(|x| *x == k).unwrap();
        assert!(pos("reason") < pos("score"));
    }

    #[test]
    fn parsed_query_accepts_model_field_names() {
        let v = serde_json::json!({"topic": "x", "after_sec": 1200.0, "before_sec": null, "duration_sec": 45});
        let q: ParsedQuery = serde_json::from_value(v).unwrap();
        assert_eq!(q.after_sec, Some(1200.0));
        assert_eq!(q.duration_sec, Some(45.0));
    }

    #[test]
    fn dedupe_keeps_best() {
        let h = |s: f64, e: f64, sc: u32| Highlight {
            id: String::new(), start: s, end: e, title: String::new(), description: String::new(), reason: String::new(),
            score: sc, clip_title: String::new(), category: String::new(), first_sentence: 0, last_sentence: 0,
        };
        let r = dedupe_and_rank(vec![h(0.0, 30.0, 60), h(5.0, 35.0, 90), h(100.0, 130.0, 70)], 5);
        assert_eq!(r.iter().map(|x| x.score).collect::<Vec<_>>(), vec![90, 70]);
    }

    #[test]
    fn signals_reward_laughter_and_exclamations() {
        let s = vec![
            Sentence { s: 0.0, e: 1.0, text: "обычная фраза".into(), w0: 0, w1: 1 },
            Sentence { s: 1.0, e: 2.0, text: "ха-ха, вот это да!".into(), w0: 1, w1: 2 },
        ];
        let sig = Signals::compute(&s, None, 0.25);
        assert!(sig.score(&s, 1, 1) > sig.score(&s, 0, 0));
    }
}
