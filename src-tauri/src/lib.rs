//! Redline's Rust side.
//!
//! The interface gets no plugin with file, network, shell or updater permissions
//! (FIRST-BUILD-SPEC F13). Every action is a command defined in this crate, and a
//! command takes an id, never a path or a web address.

pub mod catalogue;
pub mod game;
pub mod mods;
pub mod state;
mod window;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::Emitter as _;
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
    /// Fetched live from the API, verified, and saved to the local signed cache.
    Live,
    /// Loaded from the verified local signed cache (`catalogue-cache.json`).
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
    #[serde(rename_all = "camelCase")]
    Verified {
        catalogue: catalogue::Catalogue,
        stale: bool,
        expired_for_downloads: bool,
        offline: bool,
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

/// Loads the verified local signed cache if present and valid.
fn load_verified_cache(dir: &Path) -> Option<catalogue::cache::CachedCatalogue> {
    let keys = catalogue::fetch::resolve_verification_keys();
    if keys.is_empty() {
        return None;
    }
    let saved = state::load_state(dir);
    let now_secs = mods::installer::current_unix_secs();
    catalogue::cache::load_signed_catalogue_cache_with_keys(
        dir,
        &keys,
        saved.last_seen_catalogue_number,
        now_secs,
    )
    .ok()
    .flatten()
}

/// Returns the best locally available verified catalogue (signed local cache first,
/// falling back to `dev-browse.json` in developer builds when no cache exists yet).
fn fallback_catalogue_status(dir: &Path, offline: bool) -> CatalogueStatus {
    if let Some(cached) = load_verified_cache(dir) {
        return CatalogueStatus::Verified {
            catalogue: cached.catalogue,
            stale: cached.stale,
            expired_for_downloads: cached.expired_for_downloads,
            offline,
            source: CatalogueSource::Cache,
        };
    }

    #[cfg(dev)]
    {
        match catalogue::dev_catalogue::load_dev_catalogue() {
            Ok(catalogue) => CatalogueStatus::Verified {
                catalogue,
                stale: false,
                expired_for_downloads: false,
                offline,
                source: CatalogueSource::Dev,
            },
            Err(error) => CatalogueStatus::Failed {
                reason: error.to_string(),
            },
        }
    }
    #[cfg(not(dev))]
    {
        let _ = offline;
        CatalogueStatus::Failed {
            reason: "Can't reach the mods list.".to_string(),
        }
    }
}

/// The mods list, checked before anything else sees it.
///
/// Loads from the verified local signed cache immediately (or the real-only dev
/// fixture in developer builds before the first live fetch). Call
/// [`refresh_catalogue`] to fetch, verify, and cache the latest signed list.
#[tauri::command]
fn get_catalogue(app: tauri::AppHandle) -> CatalogueStatus {
    match state_dir(&app) {
        Ok(dir) => fallback_catalogue_status(&dir, false),
        Err(reason) => CatalogueStatus::Failed { reason },
    }
}

/// Fetches the latest signed catalogue from the API, verifies its Ed25519
/// signature and monotonic number, atomically updates the local cache, and falls
/// back cleanly to the verified local cache when offline.
#[tauri::command]
async fn refresh_catalogue(app: tauri::AppHandle) -> CatalogueStatus {
    let dir = match state_dir(&app) {
        Ok(dir) => dir,
        Err(reason) => return CatalogueStatus::Failed { reason },
    };

    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let keys = catalogue::fetch::resolve_verification_keys();
    let now_secs = mods::installer::current_unix_secs();

    match catalogue::fetch::fetch_and_cache_catalogue(&api_base, policy, &dir, &keys, now_secs)
        .await
    {
        catalogue::fetch::FetchCatalogueOutcome::Live(cached) => CatalogueStatus::Verified {
            catalogue: cached.catalogue,
            stale: cached.stale,
            expired_for_downloads: cached.expired_for_downloads,
            offline: false,
            source: CatalogueSource::Live,
        },
        catalogue::fetch::FetchCatalogueOutcome::NotModified(cached) => CatalogueStatus::Verified {
            catalogue: cached.catalogue,
            stale: cached.stale,
            expired_for_downloads: cached.expired_for_downloads,
            offline: false,
            source: CatalogueSource::Live,
        },
        catalogue::fetch::FetchCatalogueOutcome::Unreachable(_) => {
            fallback_catalogue_status(&dir, true)
        }
        catalogue::fetch::FetchCatalogueOutcome::Rejected(reason) => {
            CatalogueStatus::Failed { reason }
        }
    }
}

/// Fetches display-only download counts from the API (`GET /downloads/counts`).
/// Takes no arguments (F13) and returns an empty map gracefully when offline.
#[tauri::command]
async fn get_download_counts() -> BTreeMap<String, catalogue::fetch::DownloadCountSummary> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    catalogue::fetch::fetch_download_counts(&api_base, policy).await
}

/// Known builds from the verified signed catalogue, newest first.
fn known_builds(dir: &Path) -> Vec<catalogue::GameBuild> {
    if let Some(cached) = load_verified_cache(dir) {
        return game::sort_known_builds(&cached.catalogue.builds);
    }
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
    let builds = known_builds(&dir);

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
    let builds = known_builds(&dir);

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

/// Loads the verified signed catalogue for commands that need catalogue records.
fn load_verified_catalogue(dir: &Path) -> Result<catalogue::Catalogue, String> {
    if let Some(cached) = load_verified_cache(dir) {
        return Ok(cached.catalogue);
    }
    #[cfg(dev)]
    {
        catalogue::dev_catalogue::load_dev_catalogue().map_err(|error| error.to_string())
    }
    #[cfg(not(dev))]
    {
        Err("Can't reach the mods list.".to_string())
    }
}

/// Fires a best-effort non-blocking download-count ping once after a verified install succeeds.
fn spawn_report_verified_download(mod_id: String, version: String) {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    tauri::async_runtime::spawn(async move {
        let _ =
            catalogue::fetch::report_verified_download(&api_base, policy, &mod_id, &version).await;
    });
}

/// Lists installed mods, `profile.json` state, duplicates, and whether the game is running.
#[tauri::command]
fn list_installed_mods(app: tauri::AppHandle) -> Result<mods::InstalledModsSnapshot, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let game_running = mods::process::is_game_running();
    let _ = mods::reconcile_keep_enabled_in_dir(&data_dir, &dir, game_running);
    let saved = state::load_state(&dir);
    mods::build_installed_snapshot(&data_dir, &saved, game_running)
}

/// Switches an installed mod on or off in `WotWMods\profile.json`.
#[tauri::command]
fn set_mod_enabled(
    mod_id: String,
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    mods::set_mod_enabled_in_dir(
        &data_dir,
        &dir,
        &mod_id,
        enabled,
        mods::process::is_game_running(),
    )
}

/// Switches multiple installed mods on or off in one atomic `WotWMods\profile.json` write.
#[tauri::command]
fn set_mods_enabled(
    mod_ids: Vec<String>,
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    mods::set_mods_enabled_in_dir(
        &data_dir,
        &dir,
        &mod_ids,
        enabled,
        mods::process::is_game_running(),
    )
}

/// Downloads, verifies, optionally Defender-scans, and installs a mod from the verified catalogue.
#[tauri::command]
async fn install_mod(
    mod_id: String,
    version: Option<String>,
    scan_with_defender: Option<bool>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstallModResult, String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let saved = state::load_state(&dir);

    let (_slot_guard, cancel_flag) = match mods_runtime.acquire_install(&mod_id) {
        Ok(pair) => pair,
        Err(reason) => {
            let snapshot = mods::build_installed_snapshot(
                &data_dir,
                &saved,
                mods::process::is_game_running(),
            )?;
            return Ok(mods::InstallModResult::Failed { reason, snapshot });
        }
    };

    let catalogue = match load_verified_catalogue(&dir) {
        Ok(catalogue) => catalogue,
        Err(reason) => {
            let snapshot = mods::build_installed_snapshot(
                &data_dir,
                &saved,
                mods::process::is_game_running(),
            )?;
            return Ok(mods::InstallModResult::Failed { reason, snapshot });
        }
    };

    let current_build = mods::resolve_current_game_build(&saved);
    let scan_enabled = scan_with_defender.unwrap_or(saved.defender_scan_enabled);
    let scanner: mods::installer::DefenderScannerFn =
        std::sync::Arc::new(mods::defender::scan_file_with_defender);
    let emit_app = app.clone();

    let outcome = mods::installer::install_mod_into_dirs_cancellable(
        &data_dir,
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &mod_id,
        version.as_deref(),
        scan_enabled,
        mods::installer::HostPolicy::Strict,
        Some(cancel_flag.as_ref()),
        mods::process::is_game_running,
        scanner,
        move |event| {
            let _ = emit_app.emit(mods::INSTALL_PROGRESS_EVENT, event);
        },
    )
    .await;

    let refreshed_state = state::load_state(&dir);
    let snapshot = mods::build_installed_snapshot(
        &data_dir,
        &refreshed_state,
        mods::process::is_game_running(),
    )?;

    match outcome {
        mods::installer::InstallPipelineOutcome::Installed {
            scanned,
            defender_notice,
        } => {
            if let Some(installed) = snapshot.mods.iter().find(|item| item.id == mod_id) {
                spawn_report_verified_download(mod_id.clone(), installed.version.clone());
            }
            Ok(mods::InstallModResult::Installed {
                snapshot,
                scanned,
                defender_notice,
            })
        }
        mods::installer::InstallPipelineOutcome::GameRunning => {
            Ok(mods::InstallModResult::GameRunning { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Cancelled => {
            Ok(mods::InstallModResult::Cancelled { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Failed(reason) => {
            Ok(mods::InstallModResult::Failed { reason, snapshot })
        }
    }
}

/// Downloads, verifies, optionally Defender-scans, and installs selected parts of a pack.
#[tauri::command]
async fn install_pack(
    pack_id: String,
    part_ids: Vec<String>,
    scan_with_defender: Option<bool>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstallModResult, String> {
    if !catalogue::is_valid_mod_id(&pack_id) {
        return Err("Invalid mod id.".to_string());
    }
    for part_id in &part_ids {
        if !catalogue::is_valid_mod_id(part_id) {
            return Err("Invalid mod id.".to_string());
        }
    }

    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let saved = state::load_state(&dir);

    let (_slot_guard, cancel_flag) = match mods_runtime.acquire_install(&pack_id) {
        Ok(pair) => pair,
        Err(reason) => {
            let snapshot = mods::build_installed_snapshot(
                &data_dir,
                &saved,
                mods::process::is_game_running(),
            )?;
            return Ok(mods::InstallModResult::Failed { reason, snapshot });
        }
    };

    let catalogue = match load_verified_catalogue(&dir) {
        Ok(catalogue) => catalogue,
        Err(reason) => {
            let snapshot = mods::build_installed_snapshot(
                &data_dir,
                &saved,
                mods::process::is_game_running(),
            )?;
            return Ok(mods::InstallModResult::Failed { reason, snapshot });
        }
    };

    let current_build = mods::resolve_current_game_build(&saved);
    let scan_enabled = scan_with_defender.unwrap_or(saved.defender_scan_enabled);
    let scanner: mods::installer::DefenderScannerFn =
        std::sync::Arc::new(mods::defender::scan_file_with_defender);
    let emit_app = app.clone();

    let outcome = mods::installer::install_pack_into_dirs_cancellable(
        &data_dir,
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &pack_id,
        &part_ids,
        scan_enabled,
        mods::installer::HostPolicy::Strict,
        Some(cancel_flag.as_ref()),
        mods::process::is_game_running,
        scanner,
        move |event| {
            let _ = emit_app.emit(mods::INSTALL_PROGRESS_EVENT, event);
        },
    )
    .await;

    let refreshed_state = state::load_state(&dir);
    let snapshot = mods::build_installed_snapshot(
        &data_dir,
        &refreshed_state,
        mods::process::is_game_running(),
    )?;

    match outcome {
        mods::installer::InstallPipelineOutcome::Installed {
            scanned,
            defender_notice,
        } => {
            for part_id in &part_ids {
                if let Some(installed) = snapshot.mods.iter().find(|item| item.id == *part_id) {
                    spawn_report_verified_download(part_id.clone(), installed.version.clone());
                }
            }
            Ok(mods::InstallModResult::Installed {
                snapshot,
                scanned,
                defender_notice,
            })
        }
        mods::installer::InstallPipelineOutcome::GameRunning => {
            Ok(mods::InstallModResult::GameRunning { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Cancelled => {
            Ok(mods::InstallModResult::Cancelled { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Failed(reason) => {
            Ok(mods::InstallModResult::Failed { reason, snapshot })
        }
    }
}

/// Signals an in-progress install for `mod_id` to stop and clean up its temp file.
#[tauri::command]
fn cancel_install(
    mod_id: String,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<(), String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let _ = mods_runtime.cancel_install(&mod_id)?;
    Ok(())
}

/// Disables an installed mod in `profile.json` and deletes it from `Mods\`.
#[tauri::command]
fn remove_mod(mod_id: String, app: tauri::AppHandle) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    mods::remove_mod_in_dir(&data_dir, &dir, &mod_id, mods::process::is_game_running())
}

/// Disables multiple installed mods in `profile.json` and deletes them from `Mods\`.
#[tauri::command]
fn remove_mods(
    mod_ids: Vec<String>,
    app: tauri::AppHandle,
) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    mods::remove_mods_in_dir(&data_dir, &dir, &mod_ids, mods::process::is_game_running())
}

/// Opens the game's user `Mods\` folder in Windows Explorer. Takes no arguments (F13).
#[tauri::command]
fn open_mods_folder() -> Result<(), String> {
    mods::open_mods_folder_in_explorer()
}

/// Asks `War of the Worlds.exe` to close cleanly via `WM_CLOSE` and waits up to 10s.
#[tauri::command]
async fn close_game() -> Result<mods::CloseGameResult, String> {
    tokio::task::spawn_blocking(|| mods::process::close_game_gracefully(Duration::from_secs(10)))
        .await
        .map_err(|error| format!("Could not check whether the game closed: {error}"))
}

/// Launches the game through Steam (`steam://rungameid/5266200`) for Steam installs only.
#[tauri::command]
fn launch_game(app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    mods::launch_steam_game(&saved)
}

/// Returns whether the player has answered the Defender prompt and whether scanning is on.
#[tauri::command]
fn get_defender_preference(app: tauri::AppHandle) -> Result<mods::DefenderPreference, String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    Ok(mods::DefenderPreference {
        prompted: saved.defender_prompted,
        enabled: saved.defender_scan_enabled,
    })
}

/// Saves the player's Windows Defender download-scan preference and marks the prompt answered.
#[tauri::command]
fn set_defender_preference(
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<mods::DefenderPreference, String> {
    let dir = state_dir(&app)?;
    let mut saved = state::load_state(&dir);
    saved.defender_prompted = true;
    saved.defender_scan_enabled = enabled;
    state::save_state(&dir, &saved)?;
    Ok(mods::DefenderPreference {
        prompted: true,
        enabled,
    })
}

/// Returns the player's saved auto-update and save-version warning preferences.
#[tauri::command]
fn get_update_preferences(app: tauri::AppHandle) -> Result<mods::UpdatePreferences, String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    Ok(mods::UpdatePreferences {
        auto_update_enabled: saved.auto_update_enabled,
        per_mod_overrides: saved.auto_update_overrides,
        save_version_warning: saved.save_version_warning,
    })
}

/// Saves the player's auto-update and save-version warning preferences.
#[tauri::command]
fn set_update_preferences(
    prefs: mods::UpdatePreferences,
    app: tauri::AppHandle,
) -> Result<mods::UpdatePreferences, String> {
    for mod_id in prefs.per_mod_overrides.keys() {
        if !catalogue::is_valid_mod_id(mod_id) {
            return Err("Invalid mod id.".to_string());
        }
    }
    let dir = state_dir(&app)?;
    let mut saved = state::load_state(&dir);
    saved.auto_update_enabled = prefs.auto_update_enabled;
    saved.auto_update_overrides = prefs.per_mod_overrides.clone();
    saved.save_version_warning = prefs.save_version_warning;
    state::save_state(&dir, &saved)?;
    Ok(prefs)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .manage(SetupRuntime::default())
        .manage(mods::ModsRuntime::default())
        .setup(|app| {
            window::create(app)?;
            Ok(())
        });

    #[cfg(dev)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_download_counts,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        pick_game_folder,
        confirm_game_folder,
        recheck_game,
        reset_first_run,
        list_installed_mods,
        set_mod_enabled,
        set_mods_enabled,
        install_mod,
        install_pack,
        cancel_install,
        remove_mod,
        remove_mods,
        open_mods_folder,
        close_game,
        launch_game,
        get_defender_preference,
        set_defender_preference,
        get_update_preferences,
        set_update_preferences
    ]);

    #[cfg(not(dev))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_download_counts,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        pick_game_folder,
        confirm_game_folder,
        recheck_game,
        list_installed_mods,
        set_mod_enabled,
        set_mods_enabled,
        install_mod,
        install_pack,
        cancel_install,
        remove_mod,
        remove_mods,
        open_mods_folder,
        close_game,
        launch_game,
        get_defender_preference,
        set_defender_preference,
        get_update_preferences,
        set_update_preferences
    ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalogue_status_serializes_expired_for_downloads_in_camel_case() {
        let status = CatalogueStatus::Verified {
            catalogue: catalogue::Catalogue {
                schema_version: 1,
                generated_at: "2026-12-14T12:00:00Z".to_string(),
                number: 1,
                status: Vec::new(),
                news: Vec::new(),
                builds: Vec::new(),
                listings: Vec::new(),
            },
            stale: true,
            expired_for_downloads: true,
            offline: true,
            source: CatalogueSource::Cache,
        };
        let value = serde_json::to_value(&status).expect("serialize CatalogueStatus");
        assert_eq!(value["state"], "verified");
        assert_eq!(value["stale"], true);
        assert_eq!(value["expiredForDownloads"], true);
        assert_eq!(value["offline"], true);
        assert_eq!(value["source"], "cache");
    }
}
