// Prevents an extra console window on Windows in release builds (harmless on macOS).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod applog;
mod commands;
#[cfg(debug_assertions)]
mod devbridge;
mod export;
mod jobs;
mod media;
mod paths;
mod project;
mod tools;
mod youtube;

use std::sync::Arc;
use tauri::Manager;

fn main() {
    #[cfg(debug_assertions)]
    if std::env::var("CLIPMAKER_BRIDGE").is_ok() {
        tools::init(None);
        devbridge::run();
        return;
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            tools::init(app.path().resource_dir().ok());
            paths::ensure_base_dirs()?;
            applog::info(format!("app start v{} ({})", env!("CARGO_PKG_VERSION"), if cfg!(debug_assertions) { "debug" } else { "release" }));
            app.manage(jobs::JobManager::new(Some(app.handle().clone())));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::settings_load,
            commands::settings_save,
            commands::project_list,
            commands::project_load,
            commands::project_save,
            commands::project_close,
            commands::project_trash,
            commands::cache_size,
            commands::cache_clear,
            commands::media_probe,
            commands::media_thumbnail,
            commands::path_exists,
            commands::job_proxy,
            commands::yt_info,
            commands::job_yt_download,
            commands::job_export,
            commands::jobs_list,
            commands::job_pause,
            commands::job_resume,
            commands::job_cancel,
            commands::jobs_clear_finished,
        ])
        .build(tauri::generate_context!())
        .expect("failed to start AI Clip Maker");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            applog::info("app exit");
            handle.state::<Arc<jobs::JobManager>>().kill_all();
        }
    });
}
