//! Redline's Rust side.
//!
//! The interface gets no plugin with file, network, shell or updater permissions
//! (FIRST-BUILD-SPEC F13). Every action is a command defined in this crate, and a
//! command takes an id, never a path or a web address.

pub mod catalogue;
pub mod game;
pub mod state;
mod window;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::Manager as _;

/// In-memory holder for the last validated folder returned by the native picker
/// (or the single standard default Steam path when present). Never filled from
/// the interface, so no command ever accepts a path argument (F13).
#[derive(Default)]
struct SetupRuntime {
    pending_folder: Mutex<Option<PathBuf>>,
}

/// Where a verified catalogue came from.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum CatalogueSource {
    /// Loaded from the local signed cache once the production signing key arrives (Plan 7).
    #[allow(dead_code)]
    Cache,
    /// Loaded from the real-only developer catalogue signed with the dev key.
    #[cfg_attr(not(dev), allow(dead_code))]
    Dev,
}

/// What the shell hands the interface when it asks for the mods list. The interface
/// only ever receives a catalogue that passed every check.
#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum CatalogueStatus {
    /// A release build has no catalogue source until the server and production
    /// signing key exist (Plan 7), so until then only a developer build constructs this.
    #[cfg_attr(not(dev), allow(dead_code))]
    Verified {
        catalogue: catalogue::Catalogue,
        stale: bool,
        source: CatalogueSource,
    },
    Failed {
        reason: String,
    },
}

/// Current game-folder state sent to the interface.
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
enum GameStateSnapshot {
    Unset {
        suggested: Option<game::InspectedGameFolder>,
    },
    #[serde(rename_all = "camelCase")]
    Missing { folder_display: String },
    #[serde(rename_all = "camelCase")]
    Ready {
        folder_display: String,
        source: game::GameSource,
        build: Option<u64>,
        update_waiting: bool,
    },
}

/// Everything the interface needs to show First Run or enter the main window.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupSnapshot {
    terms_version: u32,
    terms_accepted_version: u32,
    crash_reports: bool,
    game: GameStateSnapshot,
    known_builds: Vec<catalogue::GameBuild>,
}

/// Outcome of the native Windows folder picker.
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum FolderPickResult {
    Cancelled,
    #[serde(rename_all = "camelCase")]
    Invalid {
        folder_display: String,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Valid {
        folder_display: String,
        source: game::GameSource,
        build: Option<u64>,
        update_waiting: bool,
    },
}

/// The mods list, checked before anything else sees it.
///
/// A developer build carries the real-only dev catalogue (`dev-browse.json`),
/// signed with the public dev key, because there is no server yet. Any release
/// build has no server or production signing key until Plan 7, and never trusts
/// the dev key or embeds the dev catalogue.
#[tauri::command]
fn get_catalogue() -> CatalogueStatus {
    #[cfg(dev)]
    {
        match catalogue::dev_catalogue::load_dev_catalogue() {
            Ok(catalogue) => CatalogueStatus::Verified {
                catalogue,
                stale: false,
                source: CatalogueSource::Dev,
            },
            Err(error) => CatalogueStatus::Failed {
                reason: error.to_string(),
            },
        }
    }
    #[cfg(not(dev))]
    {
        CatalogueStatus::Failed {
            reason: "Can't reach the mods list.".to_string(),
        }
    }
}

/// Re-checks the mods list on demand (delegates to [`get_catalogue`] until Plan 7 HTTP fetch).
#[tauri::command]
fn refresh_catalogue() -> CatalogueStatus {
    get_catalogue()
}

/// Known builds from the verified signed catalogue, newest first.
fn known_builds() -> Vec<catalogue::GameBuild> {
    #[cfg(dev)]
    {
        match catalogue::dev_catalogue::load_dev_catalogue() {
            Ok(catalogue) => game::sort_known_builds(&catalogue.builds),
            Err(_) => Vec::new(),
        }
    }
    #[cfg(not(dev))]
    {
        Vec::new()
    }
}

/// `%APPDATA%\Redline` on Windows (FIRST-BUILD-SPEC §3.2).
fn state_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .config_dir()
        .map(|dir| dir.join("Redline"))
        .map_err(|_| "Could not locate Redline's settings folder.".to_string())
}

fn lock_pending(
    runtime: &SetupRuntime,
) -> Result<std::sync::MutexGuard<'_, Option<PathBuf>>, String> {
    runtime
        .pending_folder
        .lock()
        .map_err(|_| "Setup state lock failed.".to_string())
}

/// Loads saved state and re-checks the saved game folder (and Steam manifest) on disk.
fn build_setup_snapshot(
    app: &tauri::AppHandle,
    runtime: &SetupRuntime,
) -> Result<SetupSnapshot, String> {
    let dir = state_dir(app)?;
    let saved = state::load_state(&dir);
    let builds = known_builds();

    let game_state = match saved.game_folder.as_deref() {
        Some(saved_folder) => match game::inspect_game_folder(Path::new(saved_folder)) {
            Ok(inspected) => {
                let build = match inspected.source {
                    game::GameSource::Steam => inspected.build,
                    game::GameSource::Manual => saved.manual_build,
                };
                GameStateSnapshot::Ready {
                    folder_display: inspected.folder_display,
                    source: inspected.source,
                    build,
                    update_waiting: inspected.update_waiting,
                }
            }
            Err(_) => GameStateSnapshot::Missing {
                folder_display: saved_folder.to_string(),
            },
        },
        None => {
            let suggestion = game::suggested_default_game_folder();
            let suggested = if let Some((path, inspected)) = suggestion {
                let mut pending = lock_pending(runtime)?;
                if pending.is_none() {
                    *pending = Some(path);
                }
                Some(inspected)
            } else {
                None
            };
            GameStateSnapshot::Unset { suggested }
        }
    };

    Ok(SetupSnapshot {
        terms_version: state::CURRENT_TERMS_VERSION,
        terms_accepted_version: saved.terms_accepted_version,
        crash_reports: saved.crash_reports,
        game: game_state,
        known_builds: builds,
    })
}

/// Startup and setup check: re-reads the saved folder and Steam build on every call.
#[tauri::command]
fn get_setup_state(
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    build_setup_snapshot(&app, &runtime)
}

/// Records terms acceptance (for the current bundled version) and crash-reports opt-in.
#[tauri::command]
fn accept_terms(
    crash_reports: bool,
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    let dir = state_dir(&app)?;
    let mut saved = state::load_state(&dir);
    saved.terms_accepted_version = state::CURRENT_TERMS_VERSION;
    saved.crash_reports = crash_reports;
    state::save_state(&dir, &saved)?;
    build_setup_snapshot(&app, &runtime)
}

/// Opens the native Windows folder picker modal to the main window and validates
/// the chosen folder entirely inside Rust. Takes no path from the interface.
#[tauri::command]
async fn pick_game_folder(
    window: tauri::WebviewWindow,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<FolderPickResult, String> {
    let start_dir = game::picker_start_directory();
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Choose your War of the Worlds folder")
        .set_directory(start_dir)
        .set_parent(&window)
        .pick_folder()
        .await;

    let Some(picked) = handle else {
        return Ok(FolderPickResult::Cancelled);
    };

    let chosen = picked.path().to_path_buf();
    match game::inspect_game_folder(&chosen) {
        Ok(inspected) => {
            *lock_pending(&runtime)? = Some(chosen);
            Ok(FolderPickResult::Valid {
                folder_display: inspected.folder_display,
                source: inspected.source,
                build: inspected.build,
                update_waiting: inspected.update_waiting,
            })
        }
        Err(reason) => {
            *lock_pending(&runtime)? = None;
            Ok(FolderPickResult::Invalid {
                folder_display: chosen.to_string_lossy().into_owned(),
                reason,
            })
        }
    }
}

/// Saves the last validated folder (held in Rust memory) and optional manual build
/// for non-Steam installs. Never accepts a path from the interface.
#[tauri::command]
fn confirm_game_folder(
    manual_build: Option<u64>,
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    let dir = state_dir(&app)?;
    let mut saved = state::load_state(&dir);

    let target = {
        let pending = lock_pending(&runtime)?;
        pending
            .clone()
            .or_else(|| saved.game_folder.as_ref().map(PathBuf::from))
    }
    .ok_or_else(|| game::INVALID_FOLDER_MESSAGE.to_string())?;

    let inspected = game::inspect_game_folder(&target)?;
    let builds = known_builds();

    let next_manual_build = match inspected.source {
        game::GameSource::Steam => None,
        game::GameSource::Manual => {
            if let Some(chosen) = manual_build {
                if !builds.iter().any(|entry| entry.build == chosen) {
                    return Err("Choose a build from the known builds list.".to_string());
                }
                Some(chosen)
            } else if builds.is_empty() {
                None
            } else {
                return Err("Choose a build from the known builds list.".to_string());
            }
        }
    };

    saved.game_folder = Some(target.to_string_lossy().into_owned());
    saved.manual_build = next_manual_build;
    state::save_state(&dir, &saved)?;
    *lock_pending(&runtime)? = None;

    build_setup_snapshot(&app, &runtime)
}

/// Returns the saved list of favourited mod IDs.
#[tauri::command]
fn get_favourites(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = state_dir(&app)?;
    Ok(state::load_state(&dir).favourites)
}

/// Adds or removes a validated mod ID from saved favourites and returns the updated list.
#[tauri::command]
fn set_favourite(
    mod_id: String,
    favourite: bool,
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let dir = state_dir(&app)?;
    let mut saved = state::load_state(&dir);
    if favourite {
        if !saved.favourites.iter().any(|existing| existing == &mod_id) {
            saved.favourites.push(mod_id);
        }
    } else {
        saved.favourites.retain(|existing| existing != &mod_id);
    }
    state::save_state(&dir, &saved)?;
    Ok(saved.favourites)
}

/// Re-checks the saved game folder and Steam manifest on demand.
#[tauri::command]
fn recheck_game(
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    build_setup_snapshot(&app, &runtime)
}

/// Developer builds only: deletes saved state so First Run can be tried again cleanly.
#[cfg(dev)]
#[tauri::command]
fn reset_first_run(
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    let dir = state_dir(&app)?;
    state::remove_state(&dir)?;
    *lock_pending(&runtime)? = None;
    build_setup_snapshot(&app, &runtime)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(SetupRuntime::default())
        .setup(|app| {
            window::create(app)?;
            Ok(())
        });

    #[cfg(dev)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        pick_game_folder,
        confirm_game_folder,
        recheck_game,
        reset_first_run
    ]);

    #[cfg(not(dev))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        pick_game_folder,
        confirm_game_folder,
        recheck_game
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
