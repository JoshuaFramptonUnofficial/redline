//! The commands for kept game versions. The interface passes ids and names; every folder is
//! picked in a window that Rust opens (F13).

use tauri::Emitter as _;
use tauri::Manager as _;

use crate::logging;
use crate::mods;
use crate::mods::process::is_game_running;
use crate::state;

use super::CheckResult;
use super::PickedPlace;
use super::Stop;
use super::VersionResult;
use super::VersionsRuntime;
use super::VersionsSnapshot;

/// Runs `work` off the window's thread, with the settings folder and the shared runtime.
async fn blocking<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce(&std::path::Path, &VersionsRuntime) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let dir = crate::state_dir(&app)?;
    tokio::task::spawn_blocking(move || work(&dir, &app.state::<VersionsRuntime>()))
        .await
        .map_err(|error| format!("Redline stopped in the middle of that: {error}"))?
}

fn log_outcome(dir: &std::path::Path, action: &str, error: Option<&str>) {
    match error {
        None => logging::log_event(dir, action, &[]),
        Some(reason) => logging::log_error(dir, action, &[], reason),
    }
}

/// Turns the end of a change into the answer for the interface.
fn finish(
    dir: &std::path::Path,
    runtime: &VersionsRuntime,
    action: &str,
    result: Result<(), Stop>,
) -> VersionResult {
    let snapshot = super::snapshot(dir, runtime);
    match result {
        Ok(()) => {
            log_outcome(dir, action, None);
            VersionResult::Done { snapshot }
        }
        Err(Stop::Cancelled) => VersionResult::Cancelled { snapshot },
        Err(Stop::Failed(reason)) => {
            log_outcome(dir, action, Some(&reason));
            VersionResult::Failed { reason, snapshot }
        }
    }
}

#[tauri::command]
pub async fn versions_list(app: tauri::AppHandle) -> Result<VersionsSnapshot, String> {
    blocking(app, |dir, runtime| {
        super::clean_left_over(dir, runtime);
        Ok(super::snapshot(dir, runtime))
    })
    .await
}

/// Asks where the next copy goes and remembers the folder for [`versions_keep`].
#[tauri::command]
pub async fn versions_pick_place(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<PickedPlace, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Where should Redline keep this game version?")
        .set_parent(&window)
        .pick_folder()
        .await;
    let Some(picked) = picked else {
        return Ok(PickedPlace::Cancelled);
    };
    let place = picked.path().to_path_buf();
    blocking(app, move |dir, runtime| {
        let saved = state::load_state(dir);
        let Some(game) = saved.game_folder else {
            return Err("Set up your game folder first.".to_string());
        };
        let answer = super::check_place(std::path::Path::new(&game), &place);
        let usable = matches!(answer, PickedPlace::Ready { enough: true, .. });
        runtime.set_place(usable.then_some(place));
        Ok(answer)
    })
    .await
}

/// Copies the installed game to the picked place. Takes minutes; progress comes as events.
#[tauri::command]
pub async fn versions_keep(app: tauri::AppHandle) -> Result<VersionResult, String> {
    let events = app.clone();
    blocking(app, move |dir, runtime| {
        let result = (|| {
            let _guard = runtime.begin()?;
            let saved = state::load_state(dir);
            let game = saved
                .game_folder
                .ok_or_else(|| "Set up your game folder first.".to_string())?;
            let place = runtime
                .place()
                .ok_or_else(|| "Pick a folder first.".to_string())?;
            runtime.set_place(None);
            super::keep(
                dir,
                std::path::Path::new(&game),
                saved.manual_build,
                &place,
                runtime,
                &is_game_running,
                &|progress| {
                    let _ = events.emit(super::PROGRESS_EVENT, progress);
                },
            )
            .map(|_| ())
        })();
        Ok(finish(dir, runtime, "keep_version", result))
    })
    .await
}

#[tauri::command]
pub fn versions_cancel(runtime: tauri::State<'_, VersionsRuntime>) {
    runtime.cancel();
}

/// Asks for a folder that holds the game already and puts it on the list.
#[tauri::command]
pub async fn versions_add_existing(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<VersionResult, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Pick a folder with War of the Worlds.exe in it")
        .set_parent(&window)
        .pick_folder()
        .await;
    let folder = picked.map(|picked| picked.path().to_path_buf());
    blocking(app, move |dir, runtime| {
        let result = match &folder {
            None => Err(Stop::Cancelled),
            Some(folder) => super::add_existing(dir, folder)
                .map(|_| ())
                .map_err(Stop::Failed),
        };
        Ok(finish(dir, runtime, "add_version", result))
    })
    .await
}

#[tauri::command]
pub async fn versions_check(id: String, app: tauri::AppHandle) -> Result<CheckResult, String> {
    let events = app.clone();
    blocking(app, move |dir, runtime| {
        let _guard = runtime.begin()?;
        Ok(super::check(dir, &id, runtime, &|progress| {
            let _ = events.emit(super::PROGRESS_EVENT, progress);
        }))
    })
    .await
}

#[tauri::command]
pub async fn versions_remove(id: String, app: tauri::AppHandle) -> Result<VersionResult, String> {
    blocking(app, move |dir, runtime| {
        let result = runtime
            .begin()
            .and_then(|_guard| super::remove(dir, &id, is_game_running()));
        Ok(finish(
            dir,
            runtime,
            "remove_version",
            result.map_err(Stop::Failed),
        ))
    })
    .await
}

#[tauri::command]
pub async fn versions_rename(
    id: String,
    name: String,
    app: tauri::AppHandle,
) -> Result<VersionResult, String> {
    blocking(app, move |dir, runtime| {
        let result = super::rename(dir, &id, &name).map_err(Stop::Failed);
        Ok(finish(dir, runtime, "rename_version", result))
    })
    .await
}

/// Asks where a version that is not in its folder any more has gone.
#[tauri::command]
pub async fn versions_find(
    id: String,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<VersionResult, String> {
    let picked = rfd::AsyncFileDialog::new()
        .set_title("Where is this game version now?")
        .set_parent(&window)
        .pick_folder()
        .await;
    let folder = picked.map(|picked| picked.path().to_path_buf());
    blocking(app, move |dir, runtime| {
        let result = match &folder {
            None => Err(Stop::Cancelled),
            Some(folder) => super::relink(dir, &id, folder).map_err(Stop::Failed),
        };
        Ok(finish(dir, runtime, "find_version", result))
    })
    .await
}

/// Picks what Play starts: `steam`, `installed` or a kept version's id.
#[tauri::command]
pub async fn versions_select(
    target: String,
    app: tauri::AppHandle,
) -> Result<VersionResult, String> {
    blocking(app, move |dir, runtime| {
        let result = super::select(dir, &target).map_err(Stop::Failed);
        Ok(finish(dir, runtime, "select_version", result))
    })
    .await
}

#[tauri::command]
pub async fn versions_open_folder(id: String, app: tauri::AppHandle) -> Result<(), String> {
    blocking(app, move |dir, _| {
        let kept = super::find(dir, &id)?;
        if !super::is_available(&kept) {
            return Err("That game version is not there. Is its drive connected?".to_string());
        }
        mods::open_folder(std::path::Path::new(&kept.folder))
    })
    .await
}

/// Opens the folder with the saves Redline copied aside.
#[tauri::command]
pub async fn versions_open_save_copies(app: tauri::AppHandle) -> Result<(), String> {
    blocking(app, |_, _| {
        let folder = super::save_copies_dir()?;
        std::fs::create_dir_all(&folder)
            .map_err(|error| format!("Could not create the folder: {error}"))?;
        mods::open_folder(&folder)
    })
    .await
}
