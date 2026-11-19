//! Project storage: one folder per project, `project.json` written atomically.
//!
//! The document schema is owned by the UI (src/lib/types.ts); here we only
//! store it safely and read the few header fields needed for the project list.

use crate::paths;
use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::Value;
use std::path::Path;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub id: String,
    pub name: String,
    pub updated_at: i64,
    pub created_at: i64,
    pub media_count: usize,
    pub clip_count: usize,
    pub thumbnail: Option<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LoadedProject {
    pub data: Value,
    /// The app didn't close this project cleanly last time (crash, force quit).
    pub recovered: bool,
}

fn summary(dir: &Path) -> Option<ProjectSummary> {
    let read = |name: &str| -> Option<Value> { serde_json::from_str(&std::fs::read_to_string(dir.join(name)).ok()?).ok() };
    let v = read("project.json").or_else(|| read("project.json.bak"))?;
    let thumbnail = v["media"]
        .as_array()
        .and_then(|m| m.iter().find_map(|x| x["thumbnail"].as_str()))
        .filter(|p| Path::new(p).exists())
        .map(String::from);
    Some(ProjectSummary {
        id: v["id"].as_str()?.to_string(),
        name: v["name"].as_str().unwrap_or("Без названия").to_string(),
        updated_at: v["updatedAt"].as_i64().unwrap_or(0),
        created_at: v["createdAt"].as_i64().unwrap_or(0),
        media_count: v["media"].as_array().map(|a| a.len()).unwrap_or(0),
        clip_count: v["clips"].as_array().map(|a| a.len()).unwrap_or(0),
        thumbnail,
    })
}

pub fn list() -> Result<Vec<ProjectSummary>> {
    let dir = paths::projects_dir();
    std::fs::create_dir_all(&dir)?;
    let mut out: Vec<ProjectSummary> = std::fs::read_dir(&dir)?
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| summary(&e.path()))
        .collect();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

fn pid_alive(pid: i32) -> bool {
    pid > 0 && unsafe { libc::kill(pid, 0) } == 0
}

pub fn load(id: &str) -> Result<LoadedProject> {
    let dir = paths::project_dir(id)?;
    let file = dir.join("project.json");
    let data: Value = match std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str(&t).ok()) {
        Some(v) => v,
        None => {
            // Main file damaged or missing: fall back to the backup copy.
            let bak = std::fs::read_to_string(dir.join("project.json.bak")).context("Файл проекта не найден")?;
            serde_json::from_str(&bak).context("Файл проекта повреждён")?
        }
    };
    let lock = dir.join(".lock");
    let recovered = std::fs::read_to_string(&lock)
        .ok()
        .and_then(|s| s.trim().parse::<i32>().ok())
        .map(|pid| pid != std::process::id() as i32 && !pid_alive(pid))
        .unwrap_or(false);
    std::fs::write(&lock, std::process::id().to_string())?;
    Ok(LoadedProject { data, recovered })
}

pub fn save(id: &str, data: &Value) -> Result<()> {
    if data["id"].as_str() != Some(id) {
        bail!("Идентификатор проекта не совпадает");
    }
    let dir = paths::project_dir(id)?;
    std::fs::create_dir_all(dir.join("cache"))?;
    std::fs::create_dir_all(dir.join("source"))?;
    let file = dir.join("project.json");
    if file.exists() {
        let _ = std::fs::copy(&file, dir.join("project.json.bak"));
    }
    let bytes = serde_json::to_vec_pretty(data)?;
    paths::write_atomic(&file, &bytes)
}

pub fn close(id: &str) -> Result<()> {
    let lock = paths::project_dir(id)?.join(".lock");
    let _ = std::fs::remove_file(lock);
    Ok(())
}

/// Moves the project folder to the macOS Trash (recoverable).
pub fn trash(id: &str) -> Result<()> {
    let dir = paths::project_dir(id)?;
    if !dir.exists() {
        bail!("Проект не найден");
    }
    trash::delete(&dir).context("Не удалось переместить проект в Корзину")?;
    Ok(())
}

pub fn cache_size(id: Option<&str>) -> Result<u64> {
    Ok(match id {
        Some(id) => paths::dir_size(&paths::project_cache_dir(id)?),
        None => list()?.iter().filter_map(|p| paths::project_cache_dir(&p.id).ok()).map(|d| paths::dir_size(&d)).sum(),
    })
}

pub fn cache_clear(id: Option<&str>) -> Result<()> {
    let ids: Vec<String> = match id {
        Some(id) => vec![id.to_string()],
        None => list()?.into_iter().map(|p| p.id).collect(),
    };
    for id in ids {
        let dir = paths::project_cache_dir(&id)?;
        if dir.exists() {
            std::fs::remove_dir_all(&dir)?;
        }
        std::fs::create_dir_all(&dir)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn save_load_roundtrip_and_crash_detection() {
        let root = std::env::temp_dir().join(format!("clipmaker-proj-{}", std::process::id()));
        std::env::set_var("CLIPMAKER_HOME", &root);
        let id = "test-project-1";
        let doc = json!({"id": id, "name": "Тест", "updatedAt": 5, "createdAt": 1, "media": [], "clips": [{}]});
        save(id, &doc).unwrap();
        save(id, &doc).unwrap(); // creates .bak
        let l = load(id).unwrap();
        assert_eq!(l.data["name"], "Тест");
        assert!(!l.recovered);
        // Simulate a crash: lock left by a dead process.
        std::fs::write(paths::project_dir(id).unwrap().join(".lock"), "999999").unwrap();
        assert!(load(id).unwrap().recovered);
        // Corrupt main file → backup is used.
        std::fs::write(paths::project_dir(id).unwrap().join("project.json"), "{broken").unwrap();
        assert_eq!(load(id).unwrap().data["name"], "Тест");
        let all = list().unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].clip_count, 1);
        assert!(save("other", &doc).is_err(), "id mismatch must be rejected");
        let _ = std::fs::remove_dir_all(&root);
    }
}
