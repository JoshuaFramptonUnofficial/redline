//! Redline's Rust side.
//!
//! The interface gets no plugin with file, network, shell or updater permissions
//! (FIRST-BUILD-SPEC F13). Every action is a command defined in this crate, and a
//! command takes an id, never a path or a web address.

pub mod account;
pub mod catalogue;
pub mod creator;
pub mod deep_link;
pub mod game;
pub mod logging;
pub mod metrics;
pub mod mods;
pub mod openrh;
pub mod platform;
pub mod reports;
pub mod state;
pub mod updater;
pub mod versions;
pub mod video;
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
    theme: String,
    intent: Option<String>,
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

/// How far looking for the game's Wine prefix and data folder got (Linux, PLAN-16).
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "camelCase")]
enum LinuxLayoutStatus {
    /// Game folder, Wine prefix and the game's data folder are all there.
    Found,
    /// The prefix is there but the game has never run in it, so it has no data folder yet.
    NeverRun,
    /// A game folder, but no Wine prefix for it.
    NoPrefix,
    /// No game folder saved or found through Steam.
    NoGame,
    /// Not a Linux system: there is no Wine prefix to look for.
    Unsupported,
}

/// What looking for the game on Linux found. Paths are for display only.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct LinuxLayoutSnapshot {
    status: LinuxLayoutStatus,
    game_folder: Option<String>,
    source: Option<game::GameSource>,
    build: Option<u64>,
    prefix: Option<String>,
    data_dir: Option<String>,
    /// The data folder as Windows would write it, `C:\users\<name>\AppData\LocalLow\...`.
    windows_path: Option<String>,
    launch_options: &'static str,
}

impl LinuxLayoutSnapshot {
    fn empty(status: LinuxLayoutStatus) -> Self {
        Self {
            status,
            game_folder: None,
            source: None,
            build: None,
            prefix: None,
            data_dir: None,
            windows_path: None,
            launch_options: game::linux_layout::LAUNCH_OPTIONS,
        }
    }
}

fn display_path(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Turns a detection into what the interface shows. `remembered` is the data folder Redline
/// saved earlier (a chosen prefix); it stands in for a lookup that found nothing better.
fn linux_layout_snapshot(
    detection: &game::linux_layout::Detection,
    remembered: Option<&Path>,
) -> LinuxLayoutSnapshot {
    use game::linux_layout::DataDirLookup;

    let mut snapshot = LinuxLayoutSnapshot::empty(LinuxLayoutStatus::NoGame);
    if let Some(folder) = detection.game_folder.as_deref() {
        snapshot.game_folder = Some(display_path(folder));
        if let Ok(inspected) = game::inspect_game_folder(folder) {
            snapshot.source = Some(inspected.source);
            snapshot.build = inspected.build;
        }
    }

    let (status, prefix, data_dir) = match (&detection.lookup, remembered) {
        (DataDirLookup::Found { prefix, data_dir }, _) => (
            LinuxLayoutStatus::Found,
            Some(prefix.clone()),
            Some(data_dir.clone()),
        ),
        (_, Some(data_dir)) => (
            LinuxLayoutStatus::Found,
            game::linux_layout::prefix_before_drive_c(data_dir),
            Some(data_dir.to_path_buf()),
        ),
        (DataDirLookup::GameNeverRun { prefix }, None) => {
            (LinuxLayoutStatus::NeverRun, Some(prefix.clone()), None)
        }
        (DataDirLookup::NothingFound, None) => {
            let status = if detection.game_folder.is_some() {
                LinuxLayoutStatus::NoPrefix
            } else {
                LinuxLayoutStatus::NoGame
            };
            (status, None, None)
        }
    };
    snapshot.status = status;
    snapshot.prefix = prefix.as_deref().map(display_path);
    snapshot.windows_path = data_dir
        .as_deref()
        .and_then(game::linux_layout::windows_style_path);
    snapshot.data_dir = data_dir.as_deref().map(display_path);
    snapshot
}

/// Outcome of the native Wine-prefix picker (Linux).
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
enum WinePrefixPickResult {
    Cancelled,
    /// The folder is not a Wine prefix (no `drive_c` and `system.reg`).
    #[serde(rename_all = "camelCase")]
    NotAPrefix {
        folder_display: String,
    },
    /// A prefix, but the game has never run in it. Nothing was saved.
    #[serde(rename_all = "camelCase")]
    NeverRun {
        prefix: String,
    },
    /// The prefix holds the game's data folder, and Redline saved it.
    #[serde(rename_all = "camelCase")]
    Found {
        prefix: String,
        data_dir: String,
        windows_path: Option<String>,
    },
}

/// Where the game's files and Redline's own folders are, for Settings ("Where things are").
/// Paths are for display only. Fields are `None` when they cannot be worked out yet.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct WhereThingsAre {
    game_folder: Option<String>,
    mods_folder: Option<String>,
    /// Settings, `state.json` and logs: `%APPDATA%\Redline`, `~/.config/redline` on Linux.
    redline_config_folder: Option<String>,
    /// Downloaded Tools, overlay copies and updates: `%LOCALAPPDATA%\Redline`,
    /// `~/.local/share/redline` on Linux.
    redline_data_folder: Option<String>,
    /// Linux only: the data folder as Windows would write it.
    windows_path: Option<String>,
    /// The Steam launch options that let MelonLoader and ReShade load under Wine (Linux).
    launch_options: &'static str,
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
        catalogue::fetch::FetchCatalogueOutcome::Live(cached) => {
            maybe_report_newer_steam_build(&dir, &cached.catalogue, &api_base, policy);
            let number = cached.catalogue.number.to_string();
            logging::log_event(
                &dir,
                "catalogue_refresh",
                &[("outcome", "live"), ("number", &number)],
            );
            CatalogueStatus::Verified {
                catalogue: cached.catalogue,
                stale: cached.stale,
                expired_for_downloads: cached.expired_for_downloads,
                offline: false,
                source: CatalogueSource::Live,
            }
        }
        catalogue::fetch::FetchCatalogueOutcome::NotModified(cached) => {
            maybe_report_newer_steam_build(&dir, &cached.catalogue, &api_base, policy);
            let number = cached.catalogue.number.to_string();
            logging::log_event(
                &dir,
                "catalogue_refresh",
                &[("outcome", "not_modified"), ("number", &number)],
            );
            CatalogueStatus::Verified {
                catalogue: cached.catalogue,
                stale: cached.stale,
                expired_for_downloads: cached.expired_for_downloads,
                offline: false,
                source: CatalogueSource::Live,
            }
        }
        catalogue::fetch::FetchCatalogueOutcome::Unreachable(reason) => {
            logging::log_error(
                &dir,
                "catalogue_refresh",
                &[("outcome", "offline")],
                &reason,
            );
            fallback_catalogue_status(&dir, true)
        }
        catalogue::fetch::FetchCatalogueOutcome::Rejected(reason) => {
            logging::log_error(
                &dir,
                "catalogue_refresh",
                &[("outcome", "rejected")],
                &reason,
            );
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

/// Fires an anonymous, privacy-friendly metrics ping (`launcher_open`, `mod_view` or
/// `feature_use`) in a detached background task, unless the player switched usage counts off. Takes no paths or URLs (F13) and silently ignores errors.
#[tauri::command]
fn ping_metrics(
    event: String,
    listing_id: Option<String>,
    feature: Option<String>,
    app: tauri::AppHandle,
) {
    let Ok(dir) = state_dir(&app) else { return };
    if !state::load_state(&dir).may_count() {
        return;
    }
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    match event.as_str() {
        "launcher_open" => metrics::send_launcher_open_ping(dir, api_base, policy),
        "feature_use" => {
            if let Some(feature) = feature {
                metrics::send_feature_ping(dir, &feature, api_base, policy);
            }
        }
        "mod_view" => {
            if let Some(id) = listing_id {
                metrics::send_mod_view_ping(id, api_base, policy);
            }
        }
        _ => {}
    }
}

/// Reports a strictly newer Steam-read game build at most once per launcher session
/// in a detached background task (PLAN-10 D8). Never runs for manual build picks.
fn maybe_report_newer_steam_build(
    dir: &Path,
    catalogue: &catalogue::Catalogue,
    api_base: &str,
    policy: catalogue::fetch::ApiHostPolicy,
) {
    static REPORTED_BUILDS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<u64>>> =
        std::sync::OnceLock::new();

    let saved = state::load_state(dir);
    let Some(saved_folder) = saved.game_folder.as_deref() else {
        return;
    };
    let Ok(inspected) = game::inspect_game_folder(Path::new(saved_folder)) else {
        return;
    };
    if inspected.source != game::GameSource::Steam {
        return;
    }
    let Some(steam_build) = inspected.build else {
        return;
    };
    let max_known = catalogue.builds.iter().map(|b| b.build).max().unwrap_or(0);
    if steam_build <= max_known {
        return;
    }

    let seen_set =
        REPORTED_BUILDS.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let should_send = match seen_set.lock() {
        Ok(mut guard) => guard.insert(steam_build),
        Err(_) => false,
    };
    if !should_send {
        return;
    }

    let api_base = api_base.to_string();
    let dir = dir.to_path_buf();
    tauri::async_runtime::spawn(async move {
        let _ = catalogue::fetch::report_seen_build(&api_base, policy, &dir, steam_build).await;
    });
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

/// `%APPDATA%\Redline` on Windows (FIRST-BUILD-SPEC §3.2); `~/.config/redline` on Linux.
fn state_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if !cfg!(windows) {
        return platform::state_dir_without_app();
    }
    app.path()
        .config_dir()
        .map(|dir| dir.join(platform::APP_DIR_NAME))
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
        theme: mods::normalize_theme(&saved.theme),
        intent: mods::normalize_intent(saved.intent.as_deref()),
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
    {
        let _write_guard = state::lock_state_writes();
        let mut saved = state::load_state(&dir);
        saved.terms_accepted_version = state::CURRENT_TERMS_VERSION;
        saved.crash_reports = crash_reports;
        state::save_state(&dir, &saved)?;
    }
    build_setup_snapshot(&app, &runtime)
}

/// Saves the interface colour theme (`"dark"` or `"light"`) atomically in `state.json`.
#[tauri::command]
fn set_theme(
    theme: String,
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    mods::validate_theme(&theme)?;
    let dir = state_dir(&app)?;
    {
        let _write_guard = state::lock_state_writes();
        let mut saved = state::load_state(&dir);
        saved.theme = theme;
        state::save_state(&dir, &saved)?;
    }
    build_setup_snapshot(&app, &runtime)
}

/// Saves the local-only walkthrough intent (`"playing"`, `"creating"`, `"research"`, or `None`).
/// Never sent to the server.
#[tauri::command]
fn set_intent(
    intent: Option<String>,
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<SetupSnapshot, String> {
    mods::validate_intent(intent.as_deref())?;
    let dir = state_dir(&app)?;
    {
        let _write_guard = state::lock_state_writes();
        let mut saved = state::load_state(&dir);
        saved.intent = intent;
        state::save_state(&dir, &saved)?;
    }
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

/// Looks for the game, its Wine prefix and its data folder on Linux (PLAN-16). Uses the saved
/// game folder, else the one waiting in memory from setup, else searches Steam's folders.
///
/// With `apply` true, a data folder found is remembered in `state.json` (`wineDataDir`) and a
/// fresh search replaces a prefix chosen earlier; with `apply` false nothing is written and a
/// remembered one is reported as found. Takes no path (F13). On a system that is not Linux the
/// answer is status `unsupported`.
#[tauri::command]
fn detect_linux_layout(
    apply: bool,
    app: tauri::AppHandle,
    runtime: tauri::State<'_, SetupRuntime>,
) -> Result<LinuxLayoutSnapshot, String> {
    if cfg!(windows) {
        return Ok(LinuxLayoutSnapshot::empty(LinuxLayoutStatus::Unsupported));
    }
    let home =
        platform::home_dir().ok_or_else(|| "Could not locate your home folder.".to_string())?;
    let dir = state_dir(&app)?;
    let _write_guard = state::lock_state_writes();
    let mut saved = state::load_state(&dir);
    let folder = match saved.game_folder.as_deref() {
        Some(saved_folder) => Some(PathBuf::from(saved_folder)),
        None => lock_pending(&runtime)?.clone(),
    };
    let detection = game::linux_layout::detect(&home, folder.as_deref());

    let remembered = saved
        .wine_data_dir
        .as_deref()
        .map(PathBuf::from)
        .filter(|path| !apply && path.is_dir());
    let snapshot = linux_layout_snapshot(&detection, remembered.as_deref());

    if apply && let game::linux_layout::DataDirLookup::Found { data_dir, .. } = &detection.lookup {
        saved.wine_data_dir = Some(display_path(data_dir));
        state::save_state(&dir, &saved)?;
    }
    logging::log_event(
        &dir,
        "detect_linux_layout",
        &[("status", &format!("{:?}", snapshot.status))],
    );
    Ok(snapshot)
}

/// Opens the native folder picker for a different Wine prefix (Linux), checks it in Rust
/// (`drive_c` and `system.reg`, then the game's data folder in it) and remembers the data
/// folder in `state.json` (`wineDataDir`). Takes no path from the interface.
#[tauri::command]
async fn pick_wine_prefix(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
) -> Result<WinePrefixPickResult, String> {
    if cfg!(windows) {
        return Err("Choosing a Wine prefix is only needed on Linux.".to_string());
    }
    let home =
        platform::home_dir().ok_or_else(|| "Could not locate your home folder.".to_string())?;
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Choose the Wine prefix the game runs in")
        .set_directory(game::linux_layout::prefix_picker_start_dir(&home))
        .set_parent(&window)
        .pick_folder()
        .await;
    let Some(picked) = handle else {
        return Ok(WinePrefixPickResult::Cancelled);
    };

    let chosen = picked.path().to_path_buf();
    let Some(prefix) = game::linux_layout::resolve_chosen_prefix(&chosen) else {
        return Ok(WinePrefixPickResult::NotAPrefix {
            folder_display: display_path(&chosen),
        });
    };
    match game::linux_layout::find_data_dir(&prefix) {
        game::linux_layout::DataDirLookup::Found { prefix, data_dir } => {
            let dir = state_dir(&app)?;
            {
                let _write_guard = state::lock_state_writes();
                let mut saved = state::load_state(&dir);
                saved.wine_data_dir = Some(display_path(&data_dir));
                state::save_state(&dir, &saved)?;
            }
            logging::log_event(&dir, "pick_wine_prefix", &[("outcome", "found")]);
            Ok(WinePrefixPickResult::Found {
                prefix: display_path(&prefix),
                windows_path: game::linux_layout::windows_style_path(&data_dir),
                data_dir: display_path(&data_dir),
            })
        }
        game::linux_layout::DataDirLookup::GameNeverRun { prefix } => {
            Ok(WinePrefixPickResult::NeverRun {
                prefix: display_path(&prefix),
            })
        }
        game::linux_layout::DataDirLookup::NothingFound => Ok(WinePrefixPickResult::NotAPrefix {
            folder_display: display_path(&chosen),
        }),
    }
}

/// Reports where the game, its Mods folder and Redline's own folders are, plus the Steam
/// launch options line. Takes no argument; the paths are for display only.
#[tauri::command]
fn get_where_things_are(app: tauri::AppHandle) -> Result<WhereThingsAre, String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    let data_dir = mods::resolve_default_data_dir().ok();
    let windows_path = if cfg!(windows) {
        None
    } else {
        data_dir
            .as_deref()
            .and_then(game::linux_layout::windows_style_path)
    };
    Ok(WhereThingsAre {
        game_folder: saved.game_folder,
        mods_folder: data_dir
            .as_deref()
            .map(|data| display_path(&mods::scanner::mods_dir_for(data))),
        redline_config_folder: Some(display_path(&dir)),
        redline_data_folder: mods::tools::resolve_local_app_data_dir()
            .ok()
            .map(|local| display_path(&local.join(platform::APP_DIR_NAME))),
        windows_path,
        launch_options: game::linux_layout::LAUNCH_OPTIONS,
    })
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

    let folder_text = target.to_string_lossy().into_owned();
    if saved
        .game_folder
        .as_deref()
        .is_some_and(|old| old != folder_text)
    {
        // A different game folder: the Wine data folder remembered for the old one is stale.
        saved.wine_data_dir = None;
    }
    saved.game_folder = Some(folder_text);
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
///
/// A `.wotwmod` whose SHA-256 is not known yet is listed as pending, and a background thread
/// works the hashes out (never on the window's thread); the interface reads the list again
/// when it announces `redline://mods-hashed`.
#[tauri::command]
fn list_installed_mods(
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstalledModsSnapshot, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let game_running = mods::process::is_game_running();
    let _ = mods::reconcile_keep_enabled_in_dir(&data_dir, &dir, game_running);
    let saved = state::load_state(&dir);
    let snapshot = mods::build_installed_snapshot(&data_dir, &saved, game_running)?;
    if snapshot.mods.iter().any(|item| item.hash_pending) {
        let emit_app = app.clone();
        mods_runtime.start_background_hashing(data_dir, dir, move || {
            let _ = emit_app.emit(mods::hashing::MODS_HASHED_EVENT, ());
        });
    }
    Ok(snapshot)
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
    let enabled_str = if enabled { "true" } else { "false" };
    let res = mods::set_mod_enabled_in_dir(
        &data_dir,
        &dir,
        &mod_id,
        enabled,
        mods::process::is_game_running(),
    );
    match &res {
        Ok(mods::ModActionResult::Ok { .. }) => logging::log_event(
            &dir,
            "switch",
            &[
                ("mod", &mod_id),
                ("enabled", enabled_str),
                ("outcome", "ok"),
            ],
        ),
        Ok(mods::ModActionResult::GameRunning { .. }) => logging::log_event(
            &dir,
            "switch",
            &[
                ("mod", &mod_id),
                ("enabled", enabled_str),
                ("outcome", "game_running"),
            ],
        ),
        Ok(mods::ModActionResult::Error { reason, .. }) => logging::log_error(
            &dir,
            "switch",
            &[("mod", &mod_id), ("enabled", enabled_str)],
            reason,
        ),
        Err(reason) => logging::log_error(
            &dir,
            "switch",
            &[("mod", &mod_id), ("enabled", enabled_str)],
            reason,
        ),
    }
    res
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
    let enabled_str = if enabled { "true" } else { "false" };
    let count_str = mod_ids.len().to_string();
    let res = mods::set_mods_enabled_in_dir(
        &data_dir,
        &dir,
        &mod_ids,
        enabled,
        mods::process::is_game_running(),
    );
    match &res {
        Ok(mods::ModActionResult::Ok { .. }) => logging::log_event(
            &dir,
            "switch",
            &[
                ("count", &count_str),
                ("enabled", enabled_str),
                ("outcome", "ok"),
            ],
        ),
        Ok(mods::ModActionResult::GameRunning { .. }) => logging::log_event(
            &dir,
            "switch",
            &[
                ("count", &count_str),
                ("enabled", enabled_str),
                ("outcome", "game_running"),
            ],
        ),
        Ok(mods::ModActionResult::Error { reason, .. }) => logging::log_error(
            &dir,
            "switch",
            &[("count", &count_str), ("enabled", enabled_str)],
            reason,
        ),
        Err(reason) => logging::log_error(
            &dir,
            "switch",
            &[("count", &count_str), ("enabled", enabled_str)],
            reason,
        ),
    }
    res
}

/// Downloads, verifies, optionally Defender-scans, and installs a mod from the verified catalogue.
#[tauri::command]
async fn install_mod(
    mod_id: String,
    version: Option<String>,
    scan_with_defender: Option<bool>,
    ignore_low_space: Option<bool>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstallModResult, String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let saved = state::load_state(&dir);

    let was_installed = mods::build_installed_snapshot(&data_dir, &saved, false)
        .ok()
        .is_some_and(|snap| snap.mods.iter().any(|item| item.id == mod_id));
    let action_name = if was_installed { "update" } else { "install" };

    let (_slot_guard, cancel_flag) = match mods_runtime.acquire_install(&mod_id) {
        Ok(pair) => pair,
        Err(reason) => {
            logging::log_error(&dir, action_name, &[("mod", &mod_id)], &reason);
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
            logging::log_error(&dir, action_name, &[("mod", &mod_id)], &reason);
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

    let outcome = mods::installer::install_mod_into_dirs_with_control(
        &data_dir,
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &mod_id,
        version.as_deref(),
        scan_enabled,
        ignore_low_space.unwrap_or(false),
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
                logging::log_event(
                    &dir,
                    action_name,
                    &[
                        ("mod", &mod_id),
                        ("version", &installed.version),
                        ("outcome", "ok"),
                    ],
                );
                spawn_report_verified_download(mod_id.clone(), installed.version.clone());
            } else {
                logging::log_event(&dir, action_name, &[("mod", &mod_id), ("outcome", "ok")]);
            }
            Ok(mods::InstallModResult::Installed {
                snapshot,
                scanned,
                defender_notice,
                kept_files: Vec::new(),
            })
        }
        mods::installer::InstallPipelineOutcome::GameRunning => {
            logging::log_event(
                &dir,
                action_name,
                &[("mod", &mod_id), ("outcome", "game_running")],
            );
            Ok(mods::InstallModResult::GameRunning { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Paused {
            downloaded_bytes,
            total_bytes,
            percent,
        } => {
            logging::log_event(
                &dir,
                action_name,
                &[("mod", &mod_id), ("outcome", "paused")],
            );
            Ok(mods::InstallModResult::Paused {
                downloaded_bytes,
                total_bytes,
                percent,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::Cancelled => {
            logging::log_event(
                &dir,
                action_name,
                &[("mod", &mod_id), ("outcome", "cancelled")],
            );
            Ok(mods::InstallModResult::Cancelled { snapshot })
        }
        mods::installer::InstallPipelineOutcome::LowDiskSpace {
            available_bytes,
            required_bytes,
        } => {
            logging::log_event(
                &dir,
                action_name,
                &[("mod", &mod_id), ("outcome", "low_disk_space")],
            );
            Ok(mods::InstallModResult::LowDiskSpace {
                available_bytes,
                required_bytes,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::DefenderCancelled {
            reason,
            uac_cancelled,
        } => {
            logging::log_event(
                &dir,
                action_name,
                &[("mod", &mod_id), ("outcome", "defender_cancelled")],
            );
            Ok(mods::InstallModResult::DefenderCancelled {
                reason,
                uac_cancelled,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::Failed(reason) => {
            logging::log_error(&dir, action_name, &[("mod", &mod_id)], &reason);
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
    ignore_low_space: Option<bool>,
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

    let outcome = mods::installer::install_pack_into_dirs_with_control(
        &data_dir,
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &pack_id,
        &part_ids,
        scan_enabled,
        ignore_low_space.unwrap_or(false),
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
            let parts_str = part_ids.len().to_string();
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("parts", &parts_str), ("outcome", "ok")],
            );
            for part_id in &part_ids {
                if let Some(installed) = snapshot.mods.iter().find(|item| item.id == *part_id) {
                    spawn_report_verified_download(part_id.clone(), installed.version.clone());
                }
            }
            Ok(mods::InstallModResult::Installed {
                snapshot,
                scanned,
                defender_notice,
                kept_files: Vec::new(),
            })
        }
        mods::installer::InstallPipelineOutcome::GameRunning => {
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("outcome", "game_running")],
            );
            Ok(mods::InstallModResult::GameRunning { snapshot })
        }
        mods::installer::InstallPipelineOutcome::Paused {
            downloaded_bytes,
            total_bytes,
            percent,
        } => {
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("outcome", "paused")],
            );
            Ok(mods::InstallModResult::Paused {
                downloaded_bytes,
                total_bytes,
                percent,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::Cancelled => {
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("outcome", "cancelled")],
            );
            Ok(mods::InstallModResult::Cancelled { snapshot })
        }
        mods::installer::InstallPipelineOutcome::LowDiskSpace {
            available_bytes,
            required_bytes,
        } => {
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("outcome", "low_disk_space")],
            );
            Ok(mods::InstallModResult::LowDiskSpace {
                available_bytes,
                required_bytes,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::DefenderCancelled {
            reason,
            uac_cancelled,
        } => {
            logging::log_event(
                &dir,
                "install_pack",
                &[("pack", &pack_id), ("outcome", "defender_cancelled")],
            );
            Ok(mods::InstallModResult::DefenderCancelled {
                reason,
                uac_cancelled,
                snapshot,
            })
        }
        mods::installer::InstallPipelineOutcome::Failed(reason) => {
            logging::log_error(&dir, "install_pack", &[("pack", &pack_id)], &reason);
            Ok(mods::InstallModResult::Failed { reason, snapshot })
        }
    }
}

/// All directories where resumable `.part` downloads may live.
fn all_partial_download_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Ok(data_dir) = mods::resolve_default_data_dir() {
        dirs.push(mods::installer::partial_downloads_dir(&data_dir));
    }
    if let Ok(tools_root) = mods::tools::resolve_tools_root_dir() {
        dirs.extend(mods::installer::addon_download_dirs(&tools_root));
    }
    if let Ok(overlays_root) = mods::overlays::resolve_overlays_root_dir() {
        dirs.extend(mods::installer::addon_download_dirs(&overlays_root));
    }
    dirs
}

/// Signals an in-progress install for `mod_id` to pause cleanly, keeping its `.part` file
/// and sidecar on disk so it can be resumed later.
#[tauri::command]
fn pause_install(
    mod_id: String,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<(), String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let _ = mods_runtime.pause_install(&mod_id)?;
    Ok(())
}

/// Lists all paused partial downloads currently saved on disk (excluding actively running ones).
#[tauri::command]
fn list_paused_downloads(
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<Vec<mods::PausedDownloadInfo>, String> {
    let active = mods_runtime.active_install_ids();
    let mut by_id: BTreeMap<String, mods::PausedDownloadInfo> = BTreeMap::new();
    for dir in all_partial_download_dirs() {
        for item in mods::installer::list_paused_downloads_in_dir(&dir) {
            if active.contains(&item.listing_id) {
                continue;
            }
            let replace = by_id
                .get(&item.listing_id)
                .is_none_or(|prev| item.downloaded_bytes > prev.downloaded_bytes);
            if replace {
                by_id.insert(item.listing_id.clone(), item);
            }
        }
    }
    Ok(by_id.into_values().collect())
}

/// Signals an in-progress install for `mod_id` to stop and clean up its partial file,
/// or deletes any paused `.part` + `.part.json` for `mod_id` when not actively running.
#[tauri::command]
fn cancel_install(
    mod_id: String,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<(), String> {
    if !catalogue::is_valid_mod_id(&mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let was_active = mods_runtime.cancel_install(&mod_id)?;
    if !was_active {
        for dir in all_partial_download_dirs() {
            let _ = mods::installer::remove_paused_downloads_for_mod(&dir, &mod_id);
        }
    }
    Ok(())
}

/// Disables an installed mod in `profile.json` and deletes it from `Mods\`.
#[tauri::command]
fn remove_mod(mod_id: String, app: tauri::AppHandle) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    // The catalogue lets Redline forget a pack once none of its parts is left.
    let catalogue = load_verified_catalogue(&dir).ok();
    let res = mods::remove_mods_forgetting_packs(
        &data_dir,
        &dir,
        std::slice::from_ref(&mod_id),
        mods::process::is_game_running(),
        catalogue.as_ref(),
    );
    match &res {
        Ok(mods::ModActionResult::Ok { .. }) => {
            logging::log_event(&dir, "remove", &[("mod", &mod_id), ("outcome", "ok")])
        }
        Ok(mods::ModActionResult::GameRunning { .. }) => logging::log_event(
            &dir,
            "remove",
            &[("mod", &mod_id), ("outcome", "game_running")],
        ),
        Ok(mods::ModActionResult::Error { reason, .. }) => {
            logging::log_error(&dir, "remove", &[("mod", &mod_id)], reason)
        }
        Err(reason) => logging::log_error(&dir, "remove", &[("mod", &mod_id)], reason),
    }
    res
}

/// Disables multiple installed mods in `profile.json` and deletes them from `Mods\`.
#[tauri::command]
fn remove_mods(
    mod_ids: Vec<String>,
    app: tauri::AppHandle,
) -> Result<mods::ModActionResult, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let count_str = mod_ids.len().to_string();
    let catalogue = load_verified_catalogue(&dir).ok();
    let res = mods::remove_mods_forgetting_packs(
        &data_dir,
        &dir,
        &mod_ids,
        mods::process::is_game_running(),
        catalogue.as_ref(),
    );
    match &res {
        Ok(mods::ModActionResult::Ok { .. }) => {
            logging::log_event(&dir, "remove", &[("count", &count_str), ("outcome", "ok")])
        }
        Ok(mods::ModActionResult::GameRunning { .. }) => logging::log_event(
            &dir,
            "remove",
            &[("count", &count_str), ("outcome", "game_running")],
        ),
        Ok(mods::ModActionResult::Error { reason, .. }) => {
            logging::log_error(&dir, "remove", &[("count", &count_str)], reason)
        }
        Err(reason) => logging::log_error(&dir, "remove", &[("count", &count_str)], reason),
    }
    res
}

/// Opens the game's user `Mods\` folder in Windows Explorer (the file manager on Linux). Takes
/// no arguments (F13).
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

/// Starts what the player picked for Play: the game through Steam
/// (`steam://rungameid/5266200`, Steam installs only), or the exe of a kept version or of the
/// installed game directly (`versions`), after the saves were copied aside.
#[tauri::command]
async fn launch_game(app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    let res = tokio::task::spawn_blocking(move || match versions::resolve_start(&saved)? {
        versions::Start::Steam => mods::launch_steam_game(&saved),
        versions::Start::Direct(folder) => {
            if mods::process::is_game_running() {
                return Err("The game is already running.".to_string());
            }
            versions::copy_saves(
                &mods::resolve_default_data_dir()?,
                &versions::save_copies_dir()?,
            )?;
            versions::start_directly(&folder)
        }
    })
    .await
    .map_err(|error| format!("Could not start the game: {error}"))?;
    if let Err(reason) = &res {
        logging::log_error(&dir, "launch_game", &[], reason);
    }
    res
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

/// Opens the native file picker for a `.wotwmod` or `.zip` and scans that one file with
/// Windows Defender, removing and installing nothing (the admin portal's "Scan on this PC").
/// Takes no path: the picker runs in Rust, so no path crosses into the WebView (F13).
#[tauri::command]
async fn scan_file(window: tauri::WebviewWindow) -> Result<mods::defender::PickedFileScan, String> {
    let Some(picked) = rfd::AsyncFileDialog::new()
        .set_title("Scan a file with Windows Defender")
        .add_filter("Mod files and ZIP archives", &["wotwmod", "zip"])
        .set_parent(&window)
        .pick_file()
        .await
    else {
        return Ok(mods::defender::PickedFileScan::Cancelled);
    };

    let file_name = picked
        .path()
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let path = picked.path().to_path_buf();
    let outcome =
        tokio::task::spawn_blocking(move || mods::defender::scan_file_with_defender(&path))
            .await
            .map_err(|error| format!("The scan could not start: {error}"))?;
    Ok(mods::defender::picked_file_scan(outcome, file_name))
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

/// Fetches public bug reports via `GET /reports` or `GET /reports/:modId`,
/// caching them locally and returning cached entries when offline.
#[tauri::command]
async fn list_bug_reports(
    filter: Option<reports::ListReportsFilter>,
    app: tauri::AppHandle,
) -> reports::PagedBugReports {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let effective = filter.unwrap_or_default();
    match state_dir(&app) {
        Ok(dir) => reports::list_reports_with_cache(&dir, &api_base, policy, &effective).await,
        Err(_) => reports::api::list_reports(&api_base, policy, &effective).await,
    }
}

/// Fetches public open + known report counts per listing (`GET /reports/counts`).
#[tauri::command]
async fn get_report_counts() -> reports::ReportCountsRecord {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::api::fetch_report_counts(&api_base, policy).await
}

/// Searches similar open/known bug reports for a mod (`GET /reports/:modId/similar`)
/// or Redline (`GET /reports/redline/similar`).
#[tauri::command]
async fn find_similar_reports(
    subject: Option<reports::ReportSubject>,
    mod_id: Option<String>,
    query: String,
    limit: Option<u32>,
) -> Vec<reports::SimilarBugReport> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::api::find_similar_reports(
        &api_base,
        policy,
        subject.unwrap_or(reports::ReportSubject::Mod),
        mod_id.as_deref(),
        &query,
        limit,
    )
    .await
}

/// Fetches live statuses for bug reports submitted from this PC and merges locally
/// queued offline reports plus local "Me too" and flagged IDs.
#[tauri::command]
async fn get_my_reports(app: tauri::AppHandle) -> Result<reports::MyReportsSnapshot, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    Ok(reports::build_my_reports_snapshot(&dir, &api_base, policy).await)
}

/// Opens the native Windows file picker modal to the main window, validates magic
/// bytes / size / count limits, stages bytes under opaque IDs in Rust memory,
/// and never exposes local paths to the WebView (F13).
#[tauri::command]
async fn pick_report_attachments(
    kind: reports::DraftAttachmentKind,
    window: tauri::WebviewWindow,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::PickAttachmentsResult, String> {
    let chosen_paths: Vec<PathBuf> = match kind {
        reports::DraftAttachmentKind::Image => {
            let handles = rfd::AsyncFileDialog::new()
                .set_title("Choose screenshots")
                .add_filter("Images (PNG, JPEG, WebP)", &["png", "jpg", "jpeg", "webp"])
                .set_parent(&window)
                .pick_files()
                .await;
            match handles {
                Some(list) => list.into_iter().map(|h| h.path().to_path_buf()).collect(),
                None => {
                    return Ok(reports::PickAttachmentsResult {
                        attachments: reports_runtime.list_draft_attachments()?,
                        rejected_reason: None,
                    });
                }
            }
        }
        reports::DraftAttachmentKind::Clip => {
            let handle = rfd::AsyncFileDialog::new()
                .set_title("Choose a short clip")
                .add_filter("Video clips (MP4, WebM)", &["mp4", "webm"])
                .set_parent(&window)
                .pick_file()
                .await;
            match handle {
                Some(picked) => vec![picked.path().to_path_buf()],
                None => {
                    return Ok(reports::PickAttachmentsResult {
                        attachments: reports_runtime.list_draft_attachments()?,
                        rejected_reason: None,
                    });
                }
            }
        }
    };

    reports::attachments::stage_attachment_files_from_paths(&reports_runtime, kind, &chosen_paths)
}

/// Removes one staged draft attachment by its opaque ID.
#[tauri::command]
fn remove_draft_attachment(
    attachment_id: String,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<Vec<reports::DraftAttachment>, String> {
    reports_runtime.remove_draft_attachment(&attachment_id)
}

/// Clears all staged draft attachments and any staged game log from Rust memory.
#[tauri::command]
fn clear_draft_attachments(
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<(), String> {
    reports_runtime.clear_draft_attachments()
}

/// Reads `Player.log` (or `Player-prev.log`), scrubs personal identifiers, stages
/// the scrubbed bytes in Rust memory, and returns a capped preview summary (F9).
#[tauri::command]
fn prepare_recent_log(
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::PreparedLogSummary, String> {
    let data_dir = mods::resolve_default_data_dir()?;
    reports::scrub::prepare_recent_log_in_dir(&data_dir, &reports_runtime)
}

/// Reads Redline's rotating launcher log (`%APPDATA%\Redline\logs\redline.log`),
/// scrubs it with the report PII scrubber, stages the scrubbed bytes in Rust memory,
/// and returns a capped preview summary (D19). Takes no paths (F13).
#[tauri::command]
fn prepare_launcher_log(
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::PreparedLogSummary, String> {
    let dir = state_dir(&app)?;
    logging::read_launcher_log_for_report(&dir, &reports_runtime)
}

/// Returns the current Redline launcher version from `Cargo.toml`.
#[tauri::command]
fn get_launcher_version() -> String {
    logging::LAUNCHER_VERSION.to_string()
}

/// Submits an anonymous bug report (or durably queues it offline if unreachable).
#[tauri::command]
async fn submit_bug_report(
    input: reports::SubmitBugReportInput,
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::SubmitBugReportResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let subject_str = input.subject.as_str();
    let mod_ref = input.mod_id.clone();
    let res =
        reports::submit_bug_report_with_outbox(&dir, &api_base, policy, &reports_runtime, input)
            .await;
    // Log only subject/id/outcome — never report title, description, steps, or handles (D19).
    let mut base_fields: Vec<(&str, &str)> = vec![("subject", subject_str)];
    if let Some(mod_id) = mod_ref.as_deref()
        && !mod_id.is_empty()
    {
        base_fields.push(("mod", mod_id));
    }
    match &res {
        Ok(reports::SubmitBugReportResult::Submitted { id, .. }) => {
            base_fields.push(("id", id));
            base_fields.push(("outcome", "submitted"));
            logging::log_event(&dir, "report_submit", &base_fields);
        }
        Ok(reports::SubmitBugReportResult::Queued { queue_id, .. }) => {
            base_fields.push(("queue_id", queue_id));
            base_fields.push(("outcome", "queued"));
            logging::log_event(&dir, "report_submit", &base_fields);
        }
        Ok(reports::SubmitBugReportResult::TurnstileRequired { .. }) => {
            base_fields.push(("outcome", "turnstile_required"));
            logging::log_event(&dir, "report_submit", &base_fields);
        }
        Ok(reports::SubmitBugReportResult::RateLimited { .. }) => {
            base_fields.push(("outcome", "rate_limited"));
            logging::log_event(&dir, "report_submit", &base_fields);
        }
        Ok(reports::SubmitBugReportResult::Failed { message, .. }) => {
            logging::log_error(&dir, "report_submit", &base_fields, message);
        }
        Err(reason) => {
            logging::log_error(&dir, "report_submit", &base_fields, reason);
        }
    }
    res
}

/// Records "Me too" on a bug report and persists the report ID in local `state.json`.
#[tauri::command]
async fn me_too_report(
    report_id: String,
    app: tauri::AppHandle,
) -> Result<reports::MeTooResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let result = reports::api::send_me_too(&api_base, policy, &report_id).await?;
    let mut saved = state::load_state(&dir);
    saved.record_me_too_report_id(&result.report_id);
    let _ = state::save_state(&dir, &saved);
    Ok(result)
}

/// Flags a bug report for moderator review and records the flagged ID locally on success.
#[tauri::command]
async fn flag_report(
    report_id: String,
    reason: String,
    app: tauri::AppHandle,
) -> Result<reports::FlagReportResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let result = reports::api::send_flag_report(&api_base, policy, &report_id, &reason).await;
    if matches!(result, reports::FlagReportResult::Flagged) {
        let mut saved = state::load_state(&dir);
        saved.record_flagged_report_id(&report_id);
        let _ = state::save_state(&dir, &saved);
    }
    Ok(result)
}

/// Fetches a public image attachment via Rust, validates magic bytes + 5 MiB limit,
/// and returns a `data:` URI so images render safely under the locked F13 CSP.
#[tauri::command]
async fn get_report_attachment_preview(
    attachment_id: String,
) -> Option<reports::AttachmentPreviewResult> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::api::fetch_attachment_preview(&api_base, policy, &attachment_id).await
}

/// Fetches a sanitized clip's poster thumbnail via Rust, validates magic bytes + 1 MiB
/// limit, and returns a `data:` URI so posters render safely under the locked F13 CSP.
#[tauri::command]
async fn load_report_attachment_poster(
    attachment_id: String,
) -> Option<reports::AttachmentPreviewResult> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::api::fetch_attachment_poster(&api_base, policy, &attachment_id).await
}

/// Fetches a sanitized public clip via Rust (`<= 15 MiB`, strict host policy, no
/// redirects, verified `video/mp4`/`video/webm` header + magic bytes) for safe
/// click-to-play `blob:` playback inside the WebView.
#[tauri::command]
async fn load_report_clip(attachment_id: String) -> Option<reports::ClipMediaPayload> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::api::fetch_sanitized_clip(&api_base, policy, &attachment_id).await
}

/// Downloads a public attachment (<= 15 MiB) and opens a native Save As dialog
/// modal to the window so no local path ever crosses the WebView boundary (F13).
#[tauri::command]
async fn save_report_attachment(
    attachment_id: String,
    window: tauri::WebviewWindow,
) -> reports::SaveAttachmentResult {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let fetched =
        match reports::api::fetch_attachment_for_save(&api_base, policy, &attachment_id).await {
            Ok(fetched) => fetched,
            Err(message) => return reports::SaveAttachmentResult::Failed { message },
        };

    let suggested_name = fetched.file_name.clone();
    let handle = rfd::AsyncFileDialog::new()
        .set_title("Save attachment")
        .set_file_name(&suggested_name)
        .set_parent(&window)
        .save_file()
        .await;

    let Some(destination) = handle else {
        return reports::SaveAttachmentResult::Cancelled;
    };

    let target_path = destination.path().to_path_buf();
    let bytes = fetched.bytes;
    let write_outcome = tokio::task::spawn_blocking(move || std::fs::write(&target_path, &bytes))
        .await
        .map_err(|error| format!("Could not save attachment: {error}"));

    match write_outcome {
        Ok(Ok(())) => reports::SaveAttachmentResult::Saved {
            file_name: suggested_name,
        },
        Ok(Err(error)) => reports::SaveAttachmentResult::Failed {
            message: format!("Could not save attachment: {error}"),
        },
        Err(message) => reports::SaveAttachmentResult::Failed { message },
    }
}

/// Flushes queued offline bug reports and support requests sequentially.
#[tauri::command]
async fn flush_queued_submissions(
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::FlushOutboxResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let _guard = reports_runtime.lock_outbox().await;
    let res = reports::outbox::flush_outbox(&dir, &api_base, policy).await;
    if res.sent_reports > 0 || res.sent_support > 0 {
        let sent_reports = res.sent_reports.to_string();
        let sent_support = res.sent_support.to_string();
        logging::log_event(
            &dir,
            "outbox_flush",
            &[
                ("sent_reports", &sent_reports),
                ("sent_support", &sent_support),
            ],
        );
    }
    Ok(res)
}

/// What the log says about one "Verify and send": the outcome only, never the token.
fn log_send_queued(
    dir: &std::path::Path,
    kind: &str,
    queue_id: &str,
    res: &reports::SendQueuedResult,
) {
    let outcome = match res.outcome {
        reports::SendQueuedOutcome::Sent => "sent",
        reports::SendQueuedOutcome::NeedsVerification => "needs_verification",
        reports::SendQueuedOutcome::RateLimited => "rate_limited",
        reports::SendQueuedOutcome::Unreachable => "unreachable",
        reports::SendQueuedOutcome::Failed => "failed",
    };
    logging::log_event(
        dir,
        "outbox_send_one",
        &[("kind", kind), ("queue_id", queue_id), ("outcome", outcome)],
    );
}

/// Sends one queued bug report with a fresh human-check token ("Verify and send"). The token
/// goes into the request and nowhere else: it is not stored, logged or returned.
#[tauri::command]
async fn send_queued_report(
    queue_id: String,
    turnstile_token: String,
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::SendQueuedResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let _guard = reports_runtime.lock_outbox().await;
    let res =
        reports::outbox::send_queued_report(&dir, &api_base, policy, &queue_id, &turnstile_token)
            .await;
    log_send_queued(&dir, "report", &queue_id, &res);
    Ok(res)
}

/// Sends one queued support request with a fresh human-check token ("Verify and send").
#[tauri::command]
async fn send_queued_support(
    queue_id: String,
    turnstile_token: String,
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::SendQueuedResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let _guard = reports_runtime.lock_outbox().await;
    let res =
        reports::outbox::send_queued_support(&dir, &api_base, policy, &queue_id, &turnstile_token)
            .await;
    log_send_queued(&dir, "support", &queue_id, &res);
    Ok(res)
}

/// Cancels a queued offline bug report or support request and removes its blobs.
#[tauri::command]
async fn cancel_queued_submission(
    queue_id: String,
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::QueuedSubmissionsSnapshot, String> {
    let dir = state_dir(&app)?;
    let _guard = reports_runtime.lock_outbox().await;
    reports::outbox::cancel_queued_submission(&dir, &queue_id)
}

/// Submits a support request (or durably queues it offline if unreachable).
#[tauri::command]
async fn submit_support_request(
    input: reports::SubmitSupportInput,
    app: tauri::AppHandle,
    reports_runtime: tauri::State<'_, reports::ReportsRuntime>,
) -> Result<reports::SubmitSupportResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    reports::submit_support_with_outbox(&dir, &api_base, policy, &reports_runtime, input).await
}

/// Lists locally queued offline support requests.
#[tauri::command]
fn list_queued_support_requests(
    app: tauri::AppHandle,
) -> Result<Vec<reports::QueuedSupportRequest>, String> {
    let dir = state_dir(&app)?;
    Ok(reports::outbox::snapshot_outbox(&dir).support)
}

/// Reads the F12 launcher settings out of saved state.
fn launcher_settings_from_state(saved: &state::LauncherState) -> mods::LauncherSettings {
    mods::LauncherSettings {
        start_page: saved.start_page.clone(),
        glass_enabled: saved.glass_enabled,
        crash_reports: saved.crash_reports,
        cache_auto_clean: saved.cache_auto_clean,
        video_in_app: saved.video_in_app,
        ui_scale: mods::normalize_ui_scale(&saved.ui_scale),
        theme: mods::normalize_theme(&saved.theme),
        intent: mods::normalize_intent(saved.intent.as_deref()),
        auto_download_launcher_updates: saved.auto_download_launcher_updates,
        skipped_update_version: mods::sanitize_skipped_update_version(
            saved.skipped_update_version.as_deref(),
        ),
        minimize_on_play: saved.minimize_on_play,
        usage_counts: saved.usage_counts,
        account_prompt_dismissed: saved.account_prompt_dismissed,
    }
}

/// Returns the persisted F12 settings: start page, frosted glass, crash reports and
/// PackageCache auto-clean.
#[tauri::command]
fn get_launcher_settings(app: tauri::AppHandle) -> Result<mods::LauncherSettings, String> {
    let dir = state_dir(&app)?;
    Ok(launcher_settings_from_state(&state::load_state(&dir)))
}

/// Saves the F12 settings atomically in `state.json` and returns them. Refuses a start
/// page other than `home`, `browse` or `my-mods`.
#[tauri::command]
fn set_launcher_settings(
    mut settings: mods::LauncherSettings,
    app: tauri::AppHandle,
) -> Result<mods::LauncherSettings, String> {
    mods::validate_start_page(&settings.start_page)?;
    mods::validate_ui_scale(&settings.ui_scale)?;
    mods::validate_theme(&settings.theme)?;
    mods::validate_intent(settings.intent.as_deref())?;
    settings.skipped_update_version =
        mods::sanitize_skipped_update_version(settings.skipped_update_version.as_deref());
    let dir = state_dir(&app)?;
    let _write_guard = state::lock_state_writes();
    let mut saved = state::load_state(&dir);
    saved.start_page = settings.start_page.clone();
    saved.glass_enabled = settings.glass_enabled;
    saved.crash_reports = settings.crash_reports;
    saved.cache_auto_clean = settings.cache_auto_clean;
    saved.video_in_app = settings.video_in_app;
    saved.ui_scale = settings.ui_scale.clone();
    saved.theme = settings.theme.clone();
    saved.intent = settings.intent.clone();
    saved.auto_download_launcher_updates = settings.auto_download_launcher_updates;
    saved.skipped_update_version = settings.skipped_update_version.clone();
    saved.minimize_on_play = settings.minimize_on_play;
    saved.usage_counts = settings.usage_counts;
    if settings.account_prompt_dismissed {
        saved.account_prompt_dismissed = true;
    }
    state::save_state(&dir, &saved)?;
    Ok(launcher_settings_from_state(&saved))
}

/// Returns the signed-in Discord player account, refreshing from `/api/player/me` when online.
#[tauri::command]
async fn account_get_session(
    app: tauri::AppHandle,
    creator: tauri::State<'_, creator::CreatorRuntime>,
) -> Result<Option<account::PlayerAccount>, String> {
    let Ok(dir) = state_dir(&app) else {
        return Ok(None);
    };
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let account = account::get_session_with_refresh(&dir, &api_base, policy).await;
    if account.is_none() {
        creator.lock();
    }
    Ok(account)
}

/// Starts Discord sign-in: asks the API for a validated Discord OAuth URL and opens it in the
/// player's default system browser. Takes no URL or path from the interface (F13).
#[tauri::command]
async fn account_start_discord_login(
    app: tauri::AppHandle,
    sign_in: tauri::State<'_, account::SignInRuntime>,
) -> Result<account::StartLoginResult, String> {
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let started = account::start_discord_login(&sign_in, &api_base, policy).await?;
    account::open_authorize_url_in_browser(&started.authorize_url).inspect_err(|_| {
        sign_in.cancel();
    })?;
    if let Ok(dir) = state_dir(&app) {
        logging::log_event(&dir, "account_login_start", &[("outcome", "ok")]);
    }
    Ok(started)
}

/// Stops waiting for a started sign-in: a code or link that comes later does nothing.
#[tauri::command]
fn account_cancel_login(sign_in: tauri::State<'_, account::SignInRuntime>) {
    sign_in.cancel();
}

/// Exchanges a one-time sign-in code for a persistent player session stored in `player-session.json`.
#[tauri::command]
async fn account_complete_login(
    code: String,
    app: tauri::AppHandle,
    sign_in: tauri::State<'_, account::SignInRuntime>,
) -> Result<account::PlayerAccount, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    let account = account::complete_login(&sign_in, &dir, &api_base, policy, &code).await?;
    {
        let _write_guard = state::lock_state_writes();
        let mut saved = state::load_state(&dir);
        if !saved.account_prompt_dismissed {
            saved.account_prompt_dismissed = true;
            let _ = state::save_state(&dir, &saved);
        }
    }
    logging::log_event(&dir, "account_login_complete", &[("outcome", "ok")]);
    Ok(account)
}

/// Signs out of the player account (best-effort server revocation + local session delete).
#[tauri::command]
async fn account_logout(
    app: tauri::AppHandle,
    creator: tauri::State<'_, creator::CreatorRuntime>,
) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    creator::files::forget_here(&creator);
    if let Ok(server) = creator::commands::server(&app) {
        creator::session::lock(&server, &creator).await;
    }
    account::logout(&dir, &api_base, policy).await;
    logging::log_event(&dir, "account_logout", &[("outcome", "ok")]);
    Ok(())
}

/// Permanently dismisses the one-time Discord sign-in welcome prompt in `state.json`.
#[tauri::command]
fn account_dismiss_prompt(app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let _write_guard = state::lock_state_writes();
    let mut saved = state::load_state(&dir);
    saved.account_prompt_dismissed = true;
    state::save_state(&dir, &saved)
}

/// Pulls cloud-synced favourites, loadouts, and non-path preferences (`GET /api/player/sync`).
#[tauri::command]
async fn account_pull_sync(app: tauri::AppHandle) -> Result<account::CloudSyncData, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::pull_sync(&dir, &api_base, policy).await
}

/// Pushes cloud-synced favourites, loadouts, and non-path preferences (`PUT /api/player/sync`).
#[tauri::command]
async fn account_push_sync(
    payload: account::CloudSyncPushPayload,
    app: tauri::AppHandle,
) -> Result<account::CloudSyncData, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::push_sync(&dir, &api_base, policy, &payload).await
}

/// Lists bug reports owned by the signed-in player (`GET /api/player/reports`).
#[tauri::command]
async fn account_list_reports(
    app: tauri::AppHandle,
) -> Result<Vec<account::PlayerReportSummary>, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::list_reports(&dir, &api_base, policy).await
}

/// Edits an open bug report owned by the signed-in player (`PATCH /api/player/reports/:id`).
#[tauri::command]
async fn account_edit_report(
    report_id: String,
    patch: account::EditReportInput,
    app: tauri::AppHandle,
) -> Result<account::PlayerReportSummary, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::edit_report(&dir, &api_base, policy, &report_id, &patch).await
}

/// Withdraws an open bug report owned by the signed-in player (`DELETE /api/player/reports/:id`).
#[tauri::command]
async fn account_delete_report(report_id: String, app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::delete_report(&dir, &api_base, policy, &report_id).await
}

/// Lists support requests owned by the signed-in player (`GET /api/player/support`).
#[tauri::command]
async fn account_list_support(
    app: tauri::AppHandle,
) -> Result<Vec<account::PlayerSupportSummary>, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::list_support(&dir, &api_base, policy).await
}

/// Loads one support conversation thread (`GET /api/player/support/:id`).
#[tauri::command]
async fn account_get_support_thread(
    ticket_id: String,
    app: tauri::AppHandle,
) -> Result<account::SupportThreadDetail, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::get_support_thread(&dir, &api_base, policy, &ticket_id).await
}

/// Sends a player reply on an open support conversation (`POST /api/player/support/:id/messages`).
#[tauri::command]
async fn account_reply_support(
    ticket_id: String,
    body: String,
    app: tauri::AppHandle,
) -> Result<account::SupportReplyResult, String> {
    let dir = state_dir(&app)?;
    let (api_base, policy) = catalogue::fetch::resolve_runtime_api();
    account::reply_support(&dir, &api_base, policy, &ticket_id, &body).await
}

/// Zooms the launcher's one webview to `factor` (the interface size). Clamped here to
/// 0.75..2.5, so the page cannot ask for an unusable size. Does nothing else.
#[tauri::command]
fn set_ui_scale(factor: f64, window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != window::MAIN_WINDOW {
        return Err("Only the main window can change the interface size.".to_string());
    }
    window
        .set_zoom(window::clamp_ui_scale(factor))
        .map_err(|error| format!("Could not change the interface size: {error}"))
}

/// Opens a listing's video in the player's default browser. Takes only the listing id: Rust
/// finds the video in the verified catalogue, re-checks its 11-character id and builds the
/// YouTube address itself, so no address ever comes from the page.
#[tauri::command]
fn open_listing_video(listing_id: String, app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let catalogue = load_verified_catalogue(&dir)?;
    let res = video::open_listing_video_in_browser(&catalogue, &listing_id);
    match &res {
        Ok(()) => logging::log_event(
            &dir,
            "open_listing_video",
            &[("listing", &listing_id), ("outcome", "ok")],
        ),
        Err(reason) => logging::log_error(
            &dir,
            "open_listing_video",
            &[("listing", &listing_id)],
            reason,
        ),
    }
    res
}

/// The 11-character video id of a listing for the in-Redline player. Refused
/// while the setting is off, so nothing can ask for a frame address unless the player chose it.
#[tauri::command]
fn get_listing_video_id(listing_id: String, app: tauri::AppHandle) -> Result<String, String> {
    let dir = state_dir(&app)?;
    if !state::load_state(&dir).video_in_app {
        return Err("Playing videos in Redline is turned off in Settings.".to_string());
    }
    let catalogue = load_verified_catalogue(&dir)?;
    video::listing_video_id(&catalogue, &listing_id)
}

/// Opens a listing's source code repository link in the player's default browser.
/// Takes only the listing id (F13): Rust looks up `source_url` in the verified catalogue
/// and re-validates that it is an allowlisted HTTPS source host.
#[tauri::command]
fn open_listing_source_url(listing_id: String, app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let catalogue = load_verified_catalogue(&dir)?;
    let res = video::open_listing_source_in_browser(&catalogue, &listing_id);
    match &res {
        Ok(()) => logging::log_event(
            &dir,
            "open_listing_source_url",
            &[("listing", &listing_id), ("outcome", "ok")],
        ),
        Err(reason) => logging::log_error(
            &dir,
            "open_listing_source_url",
            &[("listing", &listing_id)],
            reason,
        ),
    }
    res
}

/// Measures the game's `PackageCache\v1` folder (F10): total and reclaimable bytes.
#[tauri::command]
async fn get_cache_status(app: tauri::AppHandle) -> Result<mods::cache::CacheStatus, String> {
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    tokio::task::spawn_blocking(move || {
        let saved = state::load_state(&dir);
        mods::cache::inspect_package_cache(&data_dir, &saved)
    })
    .await
    .map_err(|error| format!("Could not measure the cache: {error}"))?
}

/// Deletes the unused `PackageCache\v1\<sha>` folders (F10). Keeps every version now in
/// `Mods\`; refuses while the game runs. Never takes a path.
#[tauri::command]
async fn clean_cache(app: tauri::AppHandle) -> mods::cache::CleanCacheResult {
    let (dir, data_dir) = match (state_dir(&app), mods::resolve_default_data_dir()) {
        (Ok(dir), Ok(data_dir)) => (dir, data_dir),
        (Err(reason), _) | (_, Err(reason)) => {
            return mods::cache::CleanCacheResult::Error { reason };
        }
    };
    let log_dir = dir.clone();
    let result = tokio::task::spawn_blocking(move || {
        let saved = state::load_state(&dir);
        mods::cache::clean_package_cache(&data_dir, &saved, false, mods::process::is_game_running())
    })
    .await;
    match result {
        Ok(Ok(cleaned)) => {
            if let mods::cache::CleanCacheResult::Cleaned {
                freed_bytes,
                removed_count,
                ..
            } = &cleaned
            {
                let freed = freed_bytes.to_string();
                let removed = removed_count.to_string();
                logging::log_event(
                    &log_dir,
                    "cache_clean",
                    &[("freed_bytes", &freed), ("removed", &removed)],
                );
            }
            cleaned
        }
        Ok(Err(reason)) => {
            logging::log_error(&log_dir, "cache_clean", &[], &reason);
            mods::cache::CleanCacheResult::Error { reason }
        }
        Err(error) => mods::cache::CleanCacheResult::Error {
            reason: format!("Could not clean the cache: {error}"),
        },
    }
}

/// Checks the signed update endpoint (F11). Never fails: offline, or a build with no
/// updater key yet, is reported as `unavailable`.
#[tauri::command]
async fn check_launcher_update(
    updater_runtime: tauri::State<'_, updater::UpdaterRuntime>,
) -> Result<updater::LauncherUpdateStatus, String> {
    Ok(updater::check_launcher_update_status(&updater_runtime).await)
}

/// Downloads and verifies the update found by the last check, emitting
/// `redline://update-progress` (`{ percent }`). Takes no URL: Rust uses the signed one.
#[tauri::command]
async fn download_launcher_update(
    app: tauri::AppHandle,
    updater_runtime: tauri::State<'_, updater::UpdaterRuntime>,
) -> Result<updater::DownloadUpdateResult, String> {
    let emit_app = app.clone();
    let result = updater::download_launcher_update(&updater_runtime, move |percent| {
        let _ = emit_app.emit(
            updater::UPDATE_PROGRESS_EVENT,
            updater::UpdateProgressEvent { percent },
        );
    })
    .await;
    if let Ok(dir) = state_dir(&app) {
        match &result {
            updater::DownloadUpdateResult::Ready { version, .. } => {
                logging::log_event(
                    &dir,
                    "update_download",
                    &[("version", version), ("outcome", "ok")],
                );
            }
            updater::DownloadUpdateResult::Failed { reason } => {
                logging::log_error(&dir, "update_download", &[], reason);
            }
            updater::DownloadUpdateResult::NoUpdateAvailable => {}
        }
    }
    Ok(result)
}

/// Starts the verified, already downloaded installer and closes Redline so it can replace
/// the app (F11). Takes nothing from the interface.
#[tauri::command]
async fn restart_to_install_update(app: tauri::AppHandle) -> Result<(), String> {
    let worker_app = app.clone();
    let launched = tokio::task::spawn_blocking(move || {
        let runtime = worker_app.state::<updater::UpdaterRuntime>();
        updater::launch_verified_update_installer(&runtime)
    })
    .await
    .map_err(|error| format!("Could not start the update: {error}"))?;
    match launched {
        Ok(version) => {
            if let Ok(dir) = state_dir(&app) {
                logging::log_event(&dir, "update_install", &[("version", &version)]);
            }
            app.exit(0);
            Ok(())
        }
        Err(reason) => {
            if let Ok(dir) = state_dir(&app) {
                logging::log_error(&dir, "update_install", &[], &reason);
            }
            Err(reason)
        }
    }
}

/// The version of an installed tool or overlay, as Redline wrote it down after the install.
fn installed_extra_version(saved: &state::LauncherState, kind: &str, id: &str) -> Option<String> {
    match kind {
        "tool" => saved
            .installed_tools
            .get(id)
            .map(|tool| tool.version.clone()),
        "overlay" => saved
            .installed_overlays
            .get(id)
            .map(|overlay| overlay.version.clone()),
        _ => None,
    }
}

/// Logs and maps the pipeline outcome of a Tool or Overlay install to the interface's
/// result. `kind` is `"tool"` or `"overlay"`.
fn map_extra_install_outcome(
    dir: &Path,
    action: &str,
    kind: &str,
    id: &str,
    outcome: mods::installer::InstallPipelineOutcome,
    snapshot: mods::InstalledModsSnapshot,
) -> mods::InstallModResult {
    use mods::installer::InstallPipelineOutcome as Outcome;

    match outcome {
        Outcome::Installed {
            scanned,
            defender_notice,
        } => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "ok")]);
            if let Some(version) = installed_extra_version(&state::load_state(dir), kind, id) {
                spawn_report_verified_download(id.to_string(), version);
            }
            mods::InstallModResult::Installed {
                snapshot,
                scanned,
                defender_notice,
                kept_files: Vec::new(),
            }
        }
        Outcome::GameRunning => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "game_running")]);
            mods::InstallModResult::GameRunning { snapshot }
        }
        Outcome::Paused {
            downloaded_bytes,
            total_bytes,
            percent,
        } => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "paused")]);
            mods::InstallModResult::Paused {
                downloaded_bytes,
                total_bytes,
                percent,
                snapshot,
            }
        }
        Outcome::Cancelled => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "cancelled")]);
            mods::InstallModResult::Cancelled { snapshot }
        }
        Outcome::LowDiskSpace {
            available_bytes,
            required_bytes,
        } => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "low_disk_space")]);
            mods::InstallModResult::LowDiskSpace {
                available_bytes,
                required_bytes,
                snapshot,
            }
        }
        Outcome::DefenderCancelled {
            reason,
            uac_cancelled,
        } => {
            let outcome_name = if uac_cancelled {
                "uac_cancelled"
            } else {
                "defender_exception_failed"
            };
            logging::log_event(dir, action, &[(kind, id), ("outcome", outcome_name)]);
            mods::InstallModResult::DefenderCancelled {
                reason,
                uac_cancelled,
                snapshot,
            }
        }
        Outcome::Failed(reason) if mods::overlays::is_overlay_conflict_error(&reason) => {
            logging::log_event(dir, action, &[(kind, id), ("outcome", "conflict")]);
            mods::InstallModResult::Conflict {
                conflict_with: mods::overlays::overlay_conflict_id(&reason),
                reason,
                snapshot,
            }
        }
        Outcome::Failed(reason) => {
            logging::log_error(dir, action, &[(kind, id)], &reason);
            mods::InstallModResult::Failed { reason, snapshot }
        }
    }
}

/// Answers an install command that stopped before the pipeline started.
fn early_install_failure(
    dir: &Path,
    data_dir: &Path,
    action: &str,
    kind: &str,
    id: &str,
    reason: String,
) -> Result<mods::InstallModResult, String> {
    logging::log_error(dir, action, &[(kind, id)], &reason);
    let saved = state::load_state(dir);
    let snapshot =
        mods::build_installed_snapshot(data_dir, &saved, mods::process::is_game_running())?;
    Ok(mods::InstallModResult::Failed { reason, snapshot })
}

/// Downloads, verifies and unpacks a standalone Tool into `%LOCALAPPDATA%\Redline\Tools\<id>`
/// after the player's explicit Defender choice (`"scan"` or `"exception"`, F14). Nothing is
/// ever run during the install.
#[tauri::command]
async fn install_tool(
    tool_id: String,
    version: Option<String>,
    defender_choice: mods::defender::DefenderAction,
    ignore_low_space: Option<bool>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstallModResult, String> {
    if !cfg!(windows) {
        return Err(mods::tools::TOOLS_WINDOWS_ONLY_MESSAGE.to_string());
    }
    if !catalogue::is_valid_mod_id(&tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    let saved = state::load_state(&dir);
    let action = if saved.installed_tools.contains_key(&tool_id) {
        "update_tool"
    } else {
        "install_tool"
    };

    let (_slot_guard, cancel_flag) = match mods_runtime.acquire_install(&tool_id) {
        Ok(pair) => pair,
        Err(reason) => {
            return early_install_failure(&dir, &data_dir, action, "tool", &tool_id, reason);
        }
    };
    let catalogue = match load_verified_catalogue(&dir) {
        Ok(catalogue) => catalogue,
        Err(reason) => {
            return early_install_failure(&dir, &data_dir, action, "tool", &tool_id, reason);
        }
    };

    let current_build = mods::resolve_current_game_build(&saved);
    let scanner: mods::installer::DefenderScannerFn =
        std::sync::Arc::new(mods::defender::scan_file_with_defender);
    let excluder = mods_runtime.defender_excluder();
    let emit_app = app.clone();

    let outcome = mods::installer::install_tool_into_dirs(
        &tools_root,
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &tool_id,
        version.as_deref(),
        defender_choice,
        ignore_low_space.unwrap_or(false),
        mods::installer::HostPolicy::Strict,
        Some(cancel_flag.as_ref()),
        scanner,
        excluder,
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
    Ok(map_extra_install_outcome(
        &dir, action, "tool", &tool_id, outcome, snapshot,
    ))
}

/// Starts an installed Tool's own start file. Takes only the tool id; Rust re-checks that
/// the file is a plain, non-link file inside the tool's folder first (F13).
#[tauri::command]
fn open_tool(tool_id: String, app: tauri::AppHandle) -> Result<(), String> {
    if !cfg!(windows) {
        return Err(mods::tools::TOOLS_WINDOWS_ONLY_MESSAGE.to_string());
    }
    if !catalogue::is_valid_mod_id(&tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    let record = saved
        .installed_tools
        .get(&tool_id)
        .ok_or_else(|| "That tool isn't installed.".to_string())?;
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    let res = mods::tools::open_installed_tool(&tools_root, record);
    match &res {
        Ok(()) => logging::log_event(&dir, "open_tool", &[("tool", &tool_id), ("outcome", "ok")]),
        Err(reason) => logging::log_error(&dir, "open_tool", &[("tool", &tool_id)], reason),
    }
    res
}

/// Opens an installed Tool's folder in Explorer (the file manager on Linux). Takes only the
/// tool id.
#[tauri::command]
fn open_tool_folder(tool_id: String) -> Result<(), String> {
    if !catalogue::is_valid_mod_id(&tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    mods::tools::open_tool_folder(&tools_root, &tool_id)
}

/// Removes an installed Tool's folder and its record.
#[tauri::command]
async fn remove_tool(
    tool_id: String,
    app: tauri::AppHandle,
) -> Result<mods::ModActionResult, String> {
    if !catalogue::is_valid_mod_id(&tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    let worker_dir = dir.clone();
    let worker_id = tool_id.clone();
    let res = tokio::task::spawn_blocking(move || {
        mods::remove_tool_in_dirs(&data_dir, &tools_root, &worker_dir, &worker_id)
    })
    .await
    .map_err(|error| format!("Could not remove the tool: {error}"))??;
    match &res {
        mods::ModActionResult::Error { reason, .. } => {
            logging::log_error(&dir, "remove_tool", &[("tool", &tool_id)], reason);
        }
        _ => logging::log_event(
            &dir,
            "remove_tool",
            &[("tool", &tool_id), ("outcome", "ok")],
        ),
    }
    Ok(res)
}

/// OpenRH is switched off by renaming its loader file, which its overlay list does not know.
/// Before Redline changes that overlay the name is put back. `true` when OpenRH was off.
fn restore_openrh_name(overlay_id: &str, saved: &state::LauncherState) -> Result<bool, String> {
    let managed = saved
        .installed_overlays
        .get(overlay_id)
        .is_some_and(|record| record.enabled);
    match saved.game_folder.as_deref() {
        Some(folder)
            if overlay_id == openrh::LISTING_ID && managed && !mods::process::is_game_running() =>
        {
            openrh::restore_proxy_name(Path::new(folder))
        }
        _ => Ok(false),
    }
}

/// Downloads, verifies and stores a game-folder overlay, optionally switching it on
/// (`enable_after`, used for required dependencies), after the player's explicit
/// Defender choice (`"scan"` or `"exception"`, F14). A clash with another enabled overlay
/// answers `conflict`; the overlay stays installed but off.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn install_overlay(
    overlay_id: String,
    version: Option<String>,
    defender_choice: mods::defender::DefenderAction,
    enable_after: bool,
    ignore_low_space: Option<bool>,
    automatic: Option<bool>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::InstallModResult, String> {
    if !catalogue::is_valid_mod_id(&overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let saved = state::load_state(&dir);
    let automatic = automatic.unwrap_or(false);
    let action = if automatic {
        "auto_update_overlay"
    } else if saved.installed_overlays.contains_key(&overlay_id) {
        "update_overlay"
    } else {
        "install_overlay"
    };

    let (_slot_guard, cancel_flag) = match mods_runtime.acquire_install(&overlay_id) {
        Ok(pair) => pair,
        Err(reason) => {
            return early_install_failure(&dir, &data_dir, action, "overlay", &overlay_id, reason);
        }
    };
    let catalogue = match load_verified_catalogue(&dir) {
        Ok(catalogue) => catalogue,
        Err(reason) => {
            return early_install_failure(&dir, &data_dir, action, "overlay", &overlay_id, reason);
        }
    };

    let current_build = mods::resolve_current_game_build(&saved);
    let game_folder = saved.game_folder.as_ref().map(PathBuf::from);
    let scanner: mods::installer::DefenderScannerFn =
        std::sync::Arc::new(mods::defender::scan_file_with_defender);
    let excluder = mods_runtime.defender_excluder();
    let emit_app = app.clone();

    let was_switched_off = restore_openrh_name(&overlay_id, &saved)?;
    let mut extras = mods::installer::OverlayInstallExtras::default();
    let outcome = mods::installer::install_overlay_into_dirs(
        &overlays_root,
        game_folder.as_deref(),
        &dir,
        &catalogue,
        mods::installer::current_unix_secs(),
        current_build,
        &overlay_id,
        version.as_deref(),
        defender_choice,
        enable_after,
        ignore_low_space.unwrap_or(false),
        mods::installer::HostPolicy::Strict,
        Some(cancel_flag.as_ref()),
        mods::process::is_game_running,
        scanner,
        excluder,
        automatic,
        &mut extras,
        move |event| {
            let _ = emit_app.emit(mods::INSTALL_PROGRESS_EVENT, event);
        },
    )
    .await;

    if was_switched_off && let Some(folder) = saved.game_folder.as_deref() {
        // An update keeps OpenRH the way the player had it. The game was closed a moment ago.
        let _ = openrh::set_enabled(Path::new(folder), false, mods::process::is_game_running());
    }

    let refreshed_state = state::load_state(&dir);
    let snapshot = mods::build_installed_snapshot(
        &data_dir,
        &refreshed_state,
        mods::process::is_game_running(),
    )?;
    if extras.waiting_for_player {
        logging::log_event(
            &dir,
            action,
            &[("overlay", &overlay_id), ("outcome", "waiting_for_player")],
        );
        return Ok(mods::InstallModResult::WaitingForPlayer {
            reason: "You changed a file of this overlay, so the update waits for you.".to_string(),
            snapshot,
        });
    }
    let result = map_extra_install_outcome(&dir, action, "overlay", &overlay_id, outcome, snapshot);
    Ok(match result {
        mods::InstallModResult::Installed {
            snapshot,
            scanned,
            defender_notice,
            ..
        } => mods::InstallModResult::Installed {
            snapshot,
            scanned,
            defender_notice,
            kept_files: extras.kept_files,
        },
        other => other,
    })
}

/// The managed files of an installed overlay that the player changed (read only). Rust reads
/// the game folder itself; the interface passes only the id.
#[tauri::command]
async fn overlay_modified_files(
    overlay_id: String,
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    if !catalogue::is_valid_mod_id(&overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let saved = state::load_state(&dir);
    let Some(folder) = saved.game_folder.as_deref().map(PathBuf::from) else {
        return Err("Set up your game folder first.".to_string());
    };
    tokio::task::spawn_blocking(move || {
        mods::overlays::overlay_modified_files(&overlays_root, &folder, &dir, &overlay_id)
    })
    .await
    .map_err(|error| format!("Could not check the overlay: {error}"))?
}

/// "Check files" and "Repair" of an installed overlay. Rust knows the folders; the interface
/// passes only the id and whether to put missing files back.
#[tauri::command]
async fn check_overlay_files(
    overlay_id: String,
    repair: bool,
    app: tauri::AppHandle,
) -> Result<mods::overlays::OverlayFilesCheck, String> {
    if !catalogue::is_valid_mod_id(&overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let saved = state::load_state(&dir);
    let Some(folder) = saved.game_folder.as_deref().map(PathBuf::from) else {
        return Err("Set up your game folder first.".to_string());
    };
    let worker_dir = dir.clone();
    let worker_id = overlay_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        if repair {
            let running = mods::process::is_game_running();
            mods::overlays::repair_overlay_files(
                &overlays_root,
                &folder,
                &worker_dir,
                &worker_id,
                running,
            )
        } else {
            mods::overlays::check_overlay_files(&overlays_root, &folder, &worker_dir, &worker_id)
        }
    })
    .await
    .map_err(|error| format!("Could not check the overlay: {error}"))?;
    let action = if repair {
        "repair_overlay"
    } else {
        "check_overlay"
    };
    match &result {
        Ok(check) => logging::log_event(
            &dir,
            action,
            &[
                ("overlay", &overlay_id),
                ("missing", &check.missing.len().to_string()),
                ("changed", &check.changed.len().to_string()),
                ("needs_download", &check.needs_download.to_string()),
            ],
        ),
        Err(reason) => logging::log_error(&dir, action, &[("overlay", &overlay_id)], reason),
    }
    result
}

/// Switches an installed overlay on (copies its files into `<GameFolder>`, backing up any
/// file it replaces) or off (removes them and restores the backups). Needs the game closed.
#[tauri::command]
async fn set_overlay_enabled(
    overlay_id: String,
    enabled: bool,
    app: tauri::AppHandle,
) -> Result<mods::OverlayActionResult, String> {
    if !catalogue::is_valid_mod_id(&overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let game_running = mods::process::is_game_running();
    let worker_dir = dir.clone();
    let worker_id = overlay_id.clone();
    if !enabled {
        restore_openrh_name(&overlay_id, &state::load_state(&dir))?;
    }
    let res = tokio::task::spawn_blocking(move || {
        mods::set_overlay_enabled_in_dirs(
            &data_dir,
            &overlays_root,
            &worker_dir,
            &worker_id,
            enabled,
            game_running,
        )
    })
    .await
    .map_err(|error| format!("Could not switch the overlay: {error}"))??;

    let enabled_str = if enabled { "true" } else { "false" };
    let fields = [("overlay", overlay_id.as_str()), ("enabled", enabled_str)];
    match &res {
        mods::OverlayActionResult::Ok { .. } => {
            logging::log_event(
                &dir,
                "switch_overlay",
                &[fields[0], fields[1], ("outcome", "ok")],
            );
        }
        mods::OverlayActionResult::GameRunning { .. } => {
            logging::log_event(
                &dir,
                "switch_overlay",
                &[fields[0], fields[1], ("outcome", "game_running")],
            );
        }
        mods::OverlayActionResult::Conflict { .. } => {
            logging::log_event(
                &dir,
                "switch_overlay",
                &[fields[0], fields[1], ("outcome", "conflict")],
            );
        }
        mods::OverlayActionResult::Error { reason, .. } => {
            logging::log_error(&dir, "switch_overlay", &fields, reason);
        }
    }
    Ok(res)
}

/// Removes an overlay: takes its files out of `<GameFolder>`, restores any backed-up
/// originals, prunes folders it created, and deletes its stored copy. Needs the game closed.
#[tauri::command]
async fn remove_overlay(
    overlay_id: String,
    app: tauri::AppHandle,
) -> Result<mods::OverlayActionResult, String> {
    if !catalogue::is_valid_mod_id(&overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let game_running = mods::process::is_game_running();
    let worker_dir = dir.clone();
    let worker_id = overlay_id.clone();
    restore_openrh_name(&overlay_id, &state::load_state(&dir))?;
    let res = tokio::task::spawn_blocking(move || {
        mods::remove_overlay_in_dirs(
            &data_dir,
            &overlays_root,
            &worker_dir,
            &worker_id,
            game_running,
        )
    })
    .await
    .map_err(|error| format!("Could not remove the overlay: {error}"))??;
    match &res {
        mods::OverlayActionResult::Ok { .. } => logging::log_event(
            &dir,
            "remove_overlay",
            &[("overlay", &overlay_id), ("outcome", "ok")],
        ),
        mods::OverlayActionResult::GameRunning { .. } => logging::log_event(
            &dir,
            "remove_overlay",
            &[("overlay", &overlay_id), ("outcome", "game_running")],
        ),
        mods::OverlayActionResult::Conflict { reason, .. }
        | mods::OverlayActionResult::Error { reason, .. } => {
            logging::log_error(&dir, "remove_overlay", &[("overlay", &overlay_id)], reason);
        }
    }
    Ok(res)
}

/// Opens the saved `<GameFolder>` in Explorer (the file manager on Linux), where overlays put
/// their files. Takes no argument (F13).
#[tauri::command]
fn open_overlay_folder(app: tauri::AppHandle) -> Result<(), String> {
    let dir = state_dir(&app)?;
    let saved = state::load_state(&dir);
    mods::open_game_folder_in_explorer(&saved)
}

/// Looks (read only) for catalogue overlays someone dropped into the game folder by hand,
/// and for well-known overlay leftovers nothing explains. Answers with listing ids and fixed
/// labels only, never a path (F13). Not being able to read the mods list or the game folder
/// is an empty answer.
#[tauri::command]
async fn detect_game_folder_overlays(
    app: tauri::AppHandle,
) -> Result<mods::detect::GameFolderDetection, String> {
    let dir = state_dir(&app)?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let Ok(catalogue) = load_verified_catalogue(&dir) else {
        return Ok(mods::detect::GameFolderDetection::default());
    };
    let worker_dir = dir.clone();
    let detection = tokio::task::spawn_blocking(move || {
        mods::detect::detect_overlays_in_dirs(&overlays_root, &worker_dir, &catalogue)
    })
    .await
    .map_err(|error| format!("Could not look in the game folder: {error}"))?;
    logging::log_event(
        &dir,
        "detect_overlays",
        &[
            ("matches", &detection.matches.len().to_string()),
            ("others", &detection.others.len().to_string()),
        ],
    );
    Ok(detection)
}

/// Takes over an overlay found in the game folder so it behaves like any Redline overlay
/// (switch off, remove, update). Copies its files, never moves them. Needs the game closed.
#[tauri::command]
async fn adopt_detected_overlay(
    listing_id: String,
    app: tauri::AppHandle,
) -> Result<mods::OverlayActionResult, String> {
    if !catalogue::is_valid_mod_id(&listing_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let dir = state_dir(&app)?;
    let data_dir = mods::resolve_default_data_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let catalogue = load_verified_catalogue(&dir)?;
    let game_running = mods::process::is_game_running();
    let worker_dir = dir.clone();
    let worker_id = listing_id.clone();
    let res = tokio::task::spawn_blocking(move || {
        mods::adopt_detected_overlay_in_dirs(
            &data_dir,
            &overlays_root,
            &worker_dir,
            &catalogue,
            &worker_id,
            game_running,
        )
    })
    .await
    .map_err(|error| format!("Could not link the overlay: {error}"))??;

    let fields = [("overlay", listing_id.as_str())];
    match &res {
        mods::OverlayActionResult::Ok { .. } => {
            logging::log_event(&dir, "adopt_overlay", &[fields[0], ("outcome", "ok")])
        }
        mods::OverlayActionResult::GameRunning { .. } => logging::log_event(
            &dir,
            "adopt_overlay",
            &[fields[0], ("outcome", "game_running")],
        ),
        mods::OverlayActionResult::Conflict { .. } => {
            logging::log_event(&dir, "adopt_overlay", &[fields[0], ("outcome", "conflict")])
        }
        mods::OverlayActionResult::Error { reason, .. } => {
            logging::log_error(&dir, "adopt_overlay", &fields, reason);
        }
    }
    Ok(res)
}

/// Computes the exact folder paths a Windows Defender exclusion for `targets` covers, for the
/// by-hand instructions in the add-on heads-up dialog. Pure computation: never spawns PowerShell
/// or requests UAC, and accepts only kinds and catalogue ids from the interface (F13).
#[tauri::command]
fn get_defender_exception_folders(
    targets: Vec<mods::defender::DefenderExceptionTarget>,
    app: tauri::AppHandle,
) -> Result<Vec<String>, String> {
    let dir = state_dir(&app)?;
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let game_folder = state::load_state(&dir).game_folder.map(PathBuf::from);
    let folders = mods::defender::exclusion_folders(
        &targets,
        &tools_root,
        &overlays_root,
        game_folder.as_deref(),
    )?;
    Ok(folders.iter().map(|folder| display_path(folder)).collect())
}

/// Asks Windows (UAC, once) to add a Defender exclusion for the folders of every Tool and
/// overlay in `targets` (F14). The interface names only the kind and an id; Rust derives the
/// folders. A declined prompt is `uacCancelled`, never success.
#[tauri::command]
async fn add_defender_exception(
    targets: Vec<mods::defender::DefenderExceptionTarget>,
    app: tauri::AppHandle,
    mods_runtime: tauri::State<'_, mods::ModsRuntime>,
) -> Result<mods::defender::DefenderExclusionResult, String> {
    let dir = state_dir(&app)?;
    let tools_root = mods::tools::resolve_tools_root_dir()?;
    let overlays_root = mods::overlays::resolve_overlays_root_dir()?;
    let game_folder = state::load_state(&dir).game_folder.map(PathBuf::from);
    let folders = mods::defender::exclusion_folders(
        &targets,
        &tools_root,
        &overlays_root,
        game_folder.as_deref(),
    )?;
    for folder in &folders {
        if Some(folder) == game_folder.as_ref() {
            let _ = game::inspect_game_folder(folder)?;
        } else {
            // It must exist to be picked by hand, should Windows not add it.
            mods::scanner::ensure_not_reparse_point(folder)?;
            std::fs::create_dir_all(folder)
                .map_err(|error| format!("Could not create the install folder: {error}"))?;
        }
    }

    let folder_count = folders.len().to_string();
    let excluder = mods_runtime.defender_excluder();
    let outcome = tokio::task::spawn_blocking(move || excluder(&folders))
        .await
        .map_err(|error| format!("Could not ask Windows for permission: {error}"))?;
    let outcome_name = match &outcome {
        mods::defender::DefenderExclusionResult::Added => "added",
        mods::defender::DefenderExclusionResult::Cancelled => "uac_cancelled",
        mods::defender::DefenderExclusionResult::Failed { .. } => "failed",
    };
    logging::log_event(
        &dir,
        "defender_exception",
        &[("folders", &folder_count), ("outcome", outcome_name)],
    );
    Ok(outcome)
}

/// Quiet work at startup that never blocks the window: the optional PackageCache
/// auto-clean (off by default, keeps current and previous versions, never while the game
/// runs) and the launcher update check with a background download.
fn spawn_startup_background_tasks(app: tauri::AppHandle) {
    let clean_app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(dir) = state_dir(&clean_app) else {
            return;
        };
        let saved = state::load_state(&dir);
        if !saved.cache_auto_clean {
            return;
        }
        let Ok(data_dir) = mods::resolve_default_data_dir() else {
            return;
        };
        let _ = tokio::task::spawn_blocking(move || {
            if mods::process::is_game_running() {
                return;
            }
            if let Ok(mods::cache::CleanCacheResult::Cleaned {
                freed_bytes,
                removed_count,
                ..
            }) = mods::cache::clean_package_cache(&data_dir, &saved, true, false)
            {
                let freed = freed_bytes.to_string();
                let removed = removed_count.to_string();
                logging::log_event(
                    &dir,
                    "cache_auto_clean",
                    &[("freed_bytes", &freed), ("removed", &removed)],
                );
            }
        })
        .await;
    });

    tauri::async_runtime::spawn(async move {
        let runtime = app.state::<updater::UpdaterRuntime>();
        let status = updater::check_launcher_update_status(&runtime).await;
        let updater::LauncherUpdateStatus::Available {
            version,
            notes,
            required,
            ..
        } = status
        else {
            return;
        };
        let saved = state_dir(&app)
            .map(|dir| state::load_state(&dir))
            .unwrap_or_default();
        let should_auto_download = required
            || (saved.auto_download_launcher_updates
                && saved.skipped_update_version.as_deref() != Some(version.as_str()));
        if !should_auto_download {
            return;
        }
        let emit_app = app.clone();
        let result = updater::download_launcher_update(&runtime, move |percent| {
            let _ = emit_app.emit(
                updater::UPDATE_PROGRESS_EVENT,
                updater::UpdateProgressEvent { percent },
            );
        })
        .await;
        if matches!(result, updater::DownloadUpdateResult::Ready { .. }) {
            let _ = app.emit(
                updater::UPDATE_READY_EVENT,
                updater::LauncherUpdateStatus::Available {
                    version,
                    notes,
                    required,
                    downloaded: true,
                },
            );
        }
    });
}

/// Starts listening for `wotwmods://mod/<id>` links (deep_link.rs): the link this launch was
/// started with (a cold start), and each one a second launch hands over while Redline runs.
#[cfg(desktop)]
fn setup_deep_link(app: &tauri::App) {
    use tauri_plugin_deep_link::DeepLinkExt as _;

    let handle = app.handle().clone();
    app.deep_link().on_open_url(move |event| {
        let urls = event.urls();
        deep_link::handle_urls(&handle, urls.iter().map(|url| url.as_str()));
    });
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        deep_link::handle_urls(app.handle(), urls.iter().map(|url| url.as_str()));
    }

    // A debug build is not installed, so the link is registered with Windows (for the current
    // user only, under HKCU\Software\Classes\wotwmods) each time `npm run tauri dev` starts. It
    // points at the debug exe; docs/WORKING-NOTES.md says how to remove it. A release build never
    // does this: the installer registers the scheme.
    #[cfg(all(debug_assertions, windows))]
    if let Err(error) = app.deep_link().register_all() {
        eprintln!("[redline] could not register the wotwmods link for this debug build: {error}");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // The two plugins behind the wotwmods:// link (deep_link.rs). Single instance must be the
    // first plugin; with its `deep-link` feature it passes a second launch's link to the deep-link
    // plugin's handler before this callback runs, so all this does is bring the one window forward.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            deep_link::bring_to_front(app);
        }))
        .plugin(tauri_plugin_deep_link::init());

    let builder = builder
        .manage(SetupRuntime::default())
        .manage(mods::ModsRuntime::default())
        .manage(reports::ReportsRuntime::default())
        .manage(updater::UpdaterRuntime::default())
        .manage(deep_link::DeepLinkRuntime::default())
        .manage(account::SignInRuntime::default())
        .manage(creator::CreatorRuntime::default())
        .manage(window::PlaceMemory::default())
        .manage(versions::VersionsRuntime::default())
        .setup(|app| {
            if let Ok(dir) = state_dir(app.handle()) {
                logging::log_event(&dir, "startup", &[("version", logging::LAUNCHER_VERSION)]);
            }
            #[cfg(desktop)]
            setup_deep_link(app);
            let handle = app.handle().clone();
            app.state::<creator::CreatorRuntime>().on_locked(move || {
                let _ = handle.emit(creator::LOCKED_EVENT, ());
            });
            let place_file = state_dir(app.handle())
                .ok()
                .map(|dir| dir.join(window::PLACE_FILE));
            window::create(app, place_file)?;
            spawn_startup_background_tasks(app.handle().clone());
            Ok(())
        });

    #[cfg(dev)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_download_counts,
        ping_metrics,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        set_theme,
        set_intent,
        pick_game_folder,
        confirm_game_folder,
        detect_linux_layout,
        pick_wine_prefix,
        get_where_things_are,
        recheck_game,
        reset_first_run,
        list_installed_mods,
        set_mod_enabled,
        set_mods_enabled,
        install_mod,
        install_pack,
        pause_install,
        list_paused_downloads,
        cancel_install,
        remove_mod,
        remove_mods,
        open_mods_folder,
        close_game,
        launch_game,
        get_defender_preference,
        set_defender_preference,
        scan_file,
        get_update_preferences,
        set_update_preferences,
        list_bug_reports,
        get_report_counts,
        find_similar_reports,
        get_my_reports,
        pick_report_attachments,
        remove_draft_attachment,
        clear_draft_attachments,
        prepare_recent_log,
        prepare_launcher_log,
        get_launcher_version,
        submit_bug_report,
        me_too_report,
        flag_report,
        get_report_attachment_preview,
        load_report_attachment_poster,
        load_report_clip,
        save_report_attachment,
        flush_queued_submissions,
        cancel_queued_submission,
        send_queued_report,
        send_queued_support,
        submit_support_request,
        list_queued_support_requests,
        get_launcher_settings,
        set_launcher_settings,
        set_ui_scale,
        open_listing_video,
        get_listing_video_id,
        open_listing_source_url,
        get_cache_status,
        clean_cache,
        check_launcher_update,
        download_launcher_update,
        restart_to_install_update,
        install_tool,
        open_tool,
        open_tool_folder,
        remove_tool,
        install_overlay,
        set_overlay_enabled,
        remove_overlay,
        overlay_modified_files,
        check_overlay_files,
        open_overlay_folder,
        detect_game_folder_overlays,
        adopt_detected_overlay,
        get_defender_exception_folders,
        add_defender_exception,
        openrh::commands::openrh_status,
        openrh::commands::openrh_set_enabled,
        openrh::commands::openrh_read_log,
        openrh::commands::openrh_settings,
        openrh::commands::openrh_set_setting,
        openrh::commands::openrh_reset_settings,
        openrh::commands::openrh_set_console_window,
        openrh::commands::openrh_set_patch_enabled,
        openrh::commands::openrh_open_folder,
        versions::commands::versions_list,
        versions::commands::versions_pick_place,
        versions::commands::versions_keep,
        versions::commands::versions_cancel,
        versions::commands::versions_add_existing,
        versions::commands::versions_check,
        versions::commands::versions_remove,
        versions::commands::versions_find,
        versions::commands::versions_rename,
        versions::commands::versions_select,
        versions::commands::versions_open_folder,
        versions::commands::versions_open_save_copies,
        deep_link::deep_link_ready,
        deep_link::auth_deep_link_ready,
        account_get_session,
        account_start_discord_login,
        account_cancel_login,
        account_complete_login,
        account_logout,
        account_dismiss_prompt,
        account_pull_sync,
        account_push_sync,
        account_list_reports,
        account_edit_report,
        account_delete_report,
        account_list_support,
        account_get_support_thread,
        account_reply_support,
        creator::commands::creator_status,
        creator::commands::creator_open,
        creator::commands::creator_list_mods,
        creator::commands::creator_open_mod,
        creator::commands::creator_save_mod,
        creator::commands::creator_save_version,
        creator::commands::creator_save_pictures,
        creator::commands::creator_add_pictures,
        creator::commands::creator_pick_mod_file,
        creator::commands::creator_upload_mod_file,
        creator::commands::creator_control_upload,
        creator::commands::creator_forget_mod_file,
        creator::commands::creator_send_version,
        creator::commands::creator_list_submissions,
        creator::commands::creator_cancel_submission,
        creator::commands::creator_list_builds,
        creator::commands::creator_list_reports,
        creator::commands::creator_open_report,
        creator::commands::creator_reply_report,
        creator::commands::creator_set_report_status,
        creator::commands::creator_set_report_resolution,
        creator::commands::creator_set_report_game_bug,
        creator::commands::creator_set_report_suggestion,
        creator::commands::creator_open_portal
    ]);

    #[cfg(not(dev))]
    let builder = builder.invoke_handler(tauri::generate_handler![
        get_catalogue,
        refresh_catalogue,
        get_download_counts,
        ping_metrics,
        get_favourites,
        set_favourite,
        get_setup_state,
        accept_terms,
        set_theme,
        set_intent,
        pick_game_folder,
        confirm_game_folder,
        detect_linux_layout,
        pick_wine_prefix,
        get_where_things_are,
        recheck_game,
        list_installed_mods,
        set_mod_enabled,
        set_mods_enabled,
        install_mod,
        install_pack,
        pause_install,
        list_paused_downloads,
        cancel_install,
        remove_mod,
        remove_mods,
        open_mods_folder,
        close_game,
        launch_game,
        get_defender_preference,
        set_defender_preference,
        scan_file,
        get_update_preferences,
        set_update_preferences,
        list_bug_reports,
        get_report_counts,
        find_similar_reports,
        get_my_reports,
        pick_report_attachments,
        remove_draft_attachment,
        clear_draft_attachments,
        prepare_recent_log,
        prepare_launcher_log,
        get_launcher_version,
        submit_bug_report,
        me_too_report,
        flag_report,
        get_report_attachment_preview,
        load_report_attachment_poster,
        load_report_clip,
        save_report_attachment,
        flush_queued_submissions,
        cancel_queued_submission,
        send_queued_report,
        send_queued_support,
        submit_support_request,
        list_queued_support_requests,
        get_launcher_settings,
        set_launcher_settings,
        set_ui_scale,
        open_listing_video,
        get_listing_video_id,
        open_listing_source_url,
        get_cache_status,
        clean_cache,
        check_launcher_update,
        download_launcher_update,
        restart_to_install_update,
        install_tool,
        open_tool,
        open_tool_folder,
        remove_tool,
        install_overlay,
        set_overlay_enabled,
        remove_overlay,
        overlay_modified_files,
        check_overlay_files,
        open_overlay_folder,
        detect_game_folder_overlays,
        adopt_detected_overlay,
        get_defender_exception_folders,
        add_defender_exception,
        openrh::commands::openrh_status,
        openrh::commands::openrh_set_enabled,
        openrh::commands::openrh_read_log,
        openrh::commands::openrh_settings,
        openrh::commands::openrh_set_setting,
        openrh::commands::openrh_reset_settings,
        openrh::commands::openrh_set_console_window,
        openrh::commands::openrh_set_patch_enabled,
        openrh::commands::openrh_open_folder,
        versions::commands::versions_list,
        versions::commands::versions_pick_place,
        versions::commands::versions_keep,
        versions::commands::versions_cancel,
        versions::commands::versions_add_existing,
        versions::commands::versions_check,
        versions::commands::versions_remove,
        versions::commands::versions_find,
        versions::commands::versions_rename,
        versions::commands::versions_select,
        versions::commands::versions_open_folder,
        versions::commands::versions_open_save_copies,
        deep_link::deep_link_ready,
        deep_link::auth_deep_link_ready,
        account_get_session,
        account_start_discord_login,
        account_cancel_login,
        account_complete_login,
        account_logout,
        account_dismiss_prompt,
        account_pull_sync,
        account_push_sync,
        account_list_reports,
        account_edit_report,
        account_delete_report,
        account_list_support,
        account_get_support_thread,
        account_reply_support,
        creator::commands::creator_status,
        creator::commands::creator_open,
        creator::commands::creator_list_mods,
        creator::commands::creator_open_mod,
        creator::commands::creator_save_mod,
        creator::commands::creator_save_version,
        creator::commands::creator_save_pictures,
        creator::commands::creator_add_pictures,
        creator::commands::creator_pick_mod_file,
        creator::commands::creator_upload_mod_file,
        creator::commands::creator_control_upload,
        creator::commands::creator_forget_mod_file,
        creator::commands::creator_send_version,
        creator::commands::creator_list_submissions,
        creator::commands::creator_cancel_submission,
        creator::commands::creator_list_builds,
        creator::commands::creator_list_reports,
        creator::commands::creator_open_report,
        creator::commands::creator_reply_report,
        creator::commands::creator_set_report_status,
        creator::commands::creator_set_report_resolution,
        creator::commands::creator_set_report_game_bug,
        creator::commands::creator_set_report_suggestion,
        creator::commands::creator_open_portal
    ]);

    builder
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                window::save_place(app);
                creator::commands::lock_on_exit(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_installed_overlay_or_tool_reports_its_own_version() {
        let mut saved = crate::state::LauncherState::default();
        saved.installed_overlays.insert(
            "reshade".to_string(),
            serde_json::from_str(
                r#"{"id":"reshade","version":"6.9.0","sha256":"","sizeBytes":1,"installedAt":""}"#,
            )
            .expect("overlay record"),
        );
        let version = |kind, id| super::installed_extra_version(&saved, kind, id);
        assert_eq!(version("overlay", "reshade").as_deref(), Some("6.9.0"));
        assert_eq!(version("tool", "reshade"), None);
        assert_eq!(version("overlay", "openrh"), None);
    }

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
