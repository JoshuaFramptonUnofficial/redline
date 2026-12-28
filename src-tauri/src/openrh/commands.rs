//! The OpenRH page's commands. They work on the game version Play starts, so a kept version
//! keeps its own OpenRH, its own settings and its own log.

use std::path::PathBuf;

use serde::Serialize;

use crate::logging;
use crate::mods;
use crate::state;
use crate::versions;

use super::Folder;
use super::OpenRhStatus;
use super::SettingsFile;
use super::cfg::CfgValue;
use super::log::LogChunk;

/// The answer to a change: what is there now, and why nothing changed if it did not.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRhChange {
    error: Option<String>,
    status: OpenRhStatus,
}

struct Target {
    folder: PathBuf,
    build: Option<u64>,
    version_name: Option<String>,
}

fn target(app: &tauri::AppHandle) -> Result<Target, String> {
    let saved = state::load_state(&crate::state_dir(app)?);
    if let Some(kept) = versions::selected_kept(&saved) {
        let folder = PathBuf::from(&kept.folder);
        if !folder.is_dir() {
            return Err("That game version is not there. Is its drive connected?".to_string());
        }
        return Ok(Target {
            folder,
            build: kept.build,
            version_name: Some(versions::display_name(kept)),
        });
    }
    let folder = saved
        .game_folder
        .as_ref()
        .map(PathBuf::from)
        .filter(|folder| folder.is_dir())
        .ok_or_else(|| "Set up your game folder first.".to_string())?;
    Ok(Target {
        folder,
        build: mods::resolve_current_game_build(&saved),
        version_name: None,
    })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| format!("Redline stopped in the middle of that: {error}"))?
}

fn read_status(target: Target) -> OpenRhStatus {
    super::status(
        &target.folder,
        target.build,
        target.version_name,
        mods::process::is_game_running(),
    )
}

/// Does one change, logs it, and answers with the state after it.
async fn change(
    app: tauri::AppHandle,
    action: &'static str,
    detail: String,
    work: impl FnOnce(&std::path::Path, bool) -> Result<(), String> + Send + 'static,
) -> Result<OpenRhChange, String> {
    blocking(move || {
        let dir = crate::state_dir(&app)?;
        let target = target(&app)?;
        let error = work(&target.folder, mods::process::is_game_running()).err();
        let fields = [("what", detail.as_str())];
        match &error {
            None => logging::log_event(&dir, action, &fields),
            Some(reason) => logging::log_error(&dir, action, &fields, reason),
        }
        Ok(OpenRhChange {
            error,
            status: read_status(target),
        })
    })
    .await
}

#[tauri::command]
pub async fn openrh_status(app: tauri::AppHandle) -> Result<OpenRhStatus, String> {
    blocking(move || Ok(read_status(target(&app)?))).await
}

#[tauri::command]
pub async fn openrh_set_enabled(
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<OpenRhChange, String> {
    change(
        app,
        "openrh_switch",
        enabled.to_string(),
        move |folder, running| super::set_enabled(folder, enabled, running),
    )
    .await
}

/// The log lines written since `offset`. `run` is `latest` or the id of an older run.
#[tauri::command]
pub async fn openrh_read_log(
    run: String,
    offset: u64,
    head: Option<String>,
    app: tauri::AppHandle,
) -> Result<Option<LogChunk>, String> {
    blocking(move || super::log::read(&target(&app)?.folder, &run, offset, head.as_deref())).await
}

#[tauri::command]
pub async fn openrh_settings(app: tauri::AppHandle) -> Result<Vec<SettingsFile>, String> {
    blocking(move || Ok(super::settings(&target(&app)?.folder))).await
}

#[tauri::command]
pub async fn openrh_set_setting(
    file: String,
    section: String,
    key: String,
    value: CfgValue,
    app: tauri::AppHandle,
) -> Result<OpenRhChange, String> {
    change(
        app,
        "openrh_setting",
        format!("{file} {key}"),
        move |folder, running| super::set_setting(folder, &file, &section, &key, &value, running),
    )
    .await
}

#[tauri::command]
pub async fn openrh_reset_settings(
    file: String,
    app: tauri::AppHandle,
) -> Result<OpenRhChange, String> {
    change(
        app,
        "openrh_reset_settings",
        file.clone(),
        move |folder, running| super::reset_settings(folder, &file, running),
    )
    .await
}

#[tauri::command]
pub async fn openrh_set_console_window(
    shown: bool,
    app: tauri::AppHandle,
) -> Result<OpenRhChange, String> {
    change(
        app,
        "openrh_console_window",
        shown.to_string(),
        move |folder, _| super::set_console_window(folder, shown),
    )
    .await
}

#[tauri::command]
pub async fn openrh_set_patch_enabled(
    patch_id: String,
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<OpenRhChange, String> {
    change(
        app,
        "openrh_patch",
        format!("{patch_id} {enabled}"),
        move |folder, running| super::set_patch_enabled(folder, &patch_id, enabled, running),
    )
    .await
}

#[tauri::command]
pub async fn openrh_open_folder(which: Folder, app: tauri::AppHandle) -> Result<(), String> {
    blocking(move || mods::open_folder(&super::folder_path(&target(&app)?.folder, which)?)).await
}
