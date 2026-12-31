//! Mod installation, switching, removal, folder opening, and Steam launch.
//!
//! Every serialization type in this module matches `src/bridge/types.ts`
//! (`ModsBridge`) field-for-field in camelCase.

pub mod cache;
pub mod defender;
pub mod detect;
pub mod hashing;
pub mod installer;
pub mod overlays;
pub mod process;
pub mod profile;
pub mod scanner;
pub mod tools;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU8;
use std::sync::atomic::Ordering;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::Catalogue;
use crate::catalogue::ListingKind;
use crate::catalogue::is_valid_mod_id;
use crate::game;
use crate::state;
use crate::state::LauncherState;

use self::profile::apply_disable_id;
use self::profile::apply_set_enabled;
use self::profile::read_profile;
use self::profile::write_profile;
use self::scanner::DiskMod;
use self::scanner::collect_duplicate_ids;
use self::scanner::ensure_not_reparse_point;
use self::scanner::mods_dir_for;
use self::scanner::profile_path_for;
use self::scanner::read_manifest_from_archive;
use self::scanner::read_manifest_from_folder;
use self::scanner::resolve_game_data_dir;
use self::scanner::scan_mods_dir;

/// Event name emitted to the interface during `install_mod`.
pub const INSTALL_PROGRESS_EVENT: &str = "redline://install-progress";

/// Steam URI used to launch The War of the Worlds: Red Horizon.
pub const STEAM_LAUNCH_URI: &str = "steam://rungameid/5266200";

/// Message returned when launching a manual (non-Steam) copy of the game.
pub const MANUAL_LAUNCH_MESSAGE: &str = "Start the game from its folder.";

/// Why an in-flight install was asked to stop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    None,
    Pause,
    Cancel,
}

/// Thread-safe stop signal shared between [`ModsRuntime`] and an active install task.
/// Once `Cancel` is requested, it cannot be downgraded to `Pause`.
#[derive(Debug, Default)]
pub struct InstallStopControl {
    // 0 = None, 1 = Pause, 2 = Cancel
    state: AtomicU8,
}

impl InstallStopControl {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn request_pause(&self) {
        let _ = self
            .state
            .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire);
    }

    pub fn request_cancel(&self) {
        self.state.store(2, Ordering::Release);
    }

    pub fn reason(&self) -> StopReason {
        match self.state.load(Ordering::Acquire) {
            1 => StopReason::Pause,
            2 => StopReason::Cancel,
            _ => StopReason::None,
        }
    }
}

/// Tracks in-flight mod installations so double-clicking Install cannot race
/// and an active download can be paused or cancelled cleanly by mod ID.
#[derive(Default)]
pub struct ModsRuntime {
    installing: Mutex<HashMap<String, Arc<InstallStopControl>>>,
    /// Folders the player already added a Defender exclusion for in this session, so the
    /// install that follows "Add exception" does not ask Windows for administrator
    /// permission a second time.
    granted_exclusions: Arc<Mutex<HashSet<PathBuf>>>,
    /// True while a background thread is hashing the files in `Mods\`, so only one runs.
    hashing: Arc<AtomicBool>,
}

/// RAII guard that clears an active install entry when the command exits.
pub struct InstallSlotGuard<'a> {
    runtime: &'a ModsRuntime,
    mod_id: String,
}

impl ModsRuntime {
    /// Reserves `mod_id` for an active install and returns a guard plus a shared
    /// stop control, or an error if it is already being installed.
    pub fn acquire_install(
        &self,
        mod_id: &str,
    ) -> Result<(InstallSlotGuard<'_>, Arc<InstallStopControl>), String> {
        let mut active = self
            .installing
            .lock()
            .map_err(|_| "Install state lock failed.".to_string())?;
        if active.contains_key(mod_id) {
            return Err("This mod is already installing.".to_string());
        }
        let control = Arc::new(InstallStopControl::new());
        active.insert(mod_id.to_string(), Arc::clone(&control));
        Ok((
            InstallSlotGuard {
                runtime: self,
                mod_id: mod_id.to_string(),
            },
            control,
        ))
    }

    /// Returns the set of listing IDs currently installing in this session.
    pub fn active_install_ids(&self) -> HashSet<String> {
        self.installing
            .lock()
            .map(|active| active.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Builds the elevated Defender-exclusion step used by Tool and Overlay installs and by
    /// `add_defender_exception`. A folder that was already excluded this session is not
    /// excluded again; a declined UAC prompt is never treated as success.
    pub fn defender_excluder(&self) -> installer::DefenderExcluderFn {
        self.excluder_with(defender::add_defender_exclusion)
    }

    /// [`Self::defender_excluder`] with the step that asks Windows passed in.
    fn excluder_with<F>(&self, add: F) -> installer::DefenderExcluderFn
    where
        F: Fn(&[PathBuf]) -> defender::DefenderExclusionResult + Send + Sync + 'static,
    {
        let granted = Arc::clone(&self.granted_exclusions);
        Arc::new(move |targets: &[PathBuf]| {
            let missing: Vec<PathBuf> = match granted.lock() {
                Ok(set) => targets
                    .iter()
                    .filter(|target| !set.contains(*target))
                    .cloned()
                    .collect(),
                Err(_) => targets.to_vec(),
            };
            if missing.is_empty() {
                return defender::DefenderExclusionResult::Added;
            }
            let outcome = add(&missing);
            if outcome == defender::DefenderExclusionResult::Added
                && let Ok(mut set) = granted.lock()
            {
                set.extend(missing);
            }
            outcome
        })
    }

    /// Starts hashing, on its own thread, every `.wotwmod` in `Mods\` that has no remembered
    /// hash yet, unless that is already going on. `on_hashed` runs after each file is saved (the
    /// interface then reads the mods again). Returns at once; the window never waits for a hash.
    pub fn start_background_hashing<F>(&self, data_dir: PathBuf, state_dir: PathBuf, on_hashed: F)
    where
        F: Fn() + Send + 'static,
    {
        if self.hashing.swap(true, Ordering::AcqRel) {
            return;
        }
        let running = Arc::clone(&self.hashing);
        let spawned = std::thread::Builder::new()
            .name("redline-file-hashing".to_string())
            .spawn({
                let running = Arc::clone(&running);
                move || {
                    loop {
                        let hashed = hashing::hash_pending_files(&data_dir, &state_dir, &on_hashed);
                        running.store(false, Ordering::Release);
                        // A file dropped in while the last scan ran gets its turn too, unless
                        // another thread has already taken over. A pass that hashed nothing
                        // stops here: what is still pending could not be read, and trying
                        // again at once would never end.
                        if hashed == 0 {
                            break;
                        }
                        let saved = state::load_state(&state_dir);
                        if !hashing::has_pending_files(&data_dir, &saved)
                            || running.swap(true, Ordering::AcqRel)
                        {
                            break;
                        }
                    }
                }
            });
        if spawned.is_err() {
            running.store(false, Ordering::Release);
        }
    }

    /// Signals an in-flight install for `mod_id` to pause cleanly, keeping its `.part` file.
    pub fn pause_install(&self, mod_id: &str) -> Result<bool, String> {
        let active = self
            .installing
            .lock()
            .map_err(|_| "Install state lock failed.".to_string())?;
        if let Some(control) = active.get(mod_id) {
            control.request_pause();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Signals an in-flight install for `mod_id` to stop cleanly and discard its `.part` file.
    pub fn cancel_install(&self, mod_id: &str) -> Result<bool, String> {
        let active = self
            .installing
            .lock()
            .map_err(|_| "Install state lock failed.".to_string())?;
        if let Some(control) = active.get(mod_id) {
            control.request_cancel();
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

impl Drop for InstallSlotGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.runtime.installing.lock() {
            active.remove(&self.mod_id);
        }
    }
}

/// One mod found on disk in `LocalLow\FlipSwitch Games\War of the Worlds\Mods`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledModInfo {
    pub id: String,
    pub display_name: String,
    pub version: String,
    pub author: String,
    /// The mod file's own description (plain text, at most 2000 characters, may be empty).
    pub description: String,
    pub slot: String,
    pub enabled: bool,
    pub scanned: bool,
    pub size_bytes: u64,
    pub is_folder: bool,
    /// SHA-256 of the `.wotwmod` file (lower-case hex), the only way the interface recognises
    /// a mod. Null for an unpacked folder, and while the hash is still being worked out.
    pub sha256: Option<String>,
    /// True while this file's hash is being worked out in the background; the interface shows
    /// the mod plainly until it arrives (see [`hashing`]).
    pub hash_pending: bool,
}

/// One installed standalone Tool unpacked under `%LOCALAPPDATA%\Redline\Tools\<id>\`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledToolInfo {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub start_file: Option<String>,
    pub scanned: bool,
    pub excluded_defender: bool,
    pub installed_at: String,
}

/// One installed game-folder overlay tracked under `%LOCALAPPDATA%\Redline\Overlays\<id>\`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledOverlayInfo {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub enabled: bool,
    pub scanned: bool,
    pub excluded_defender: bool,
    pub start_file: Option<String>,
    pub file_count: u32,
    pub installed_at: String,
}

/// Snapshot of installed mods, tools, overlays, and game runtime state read from disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledModsSnapshot {
    pub mods: Vec<InstalledModInfo>,
    pub tools: Vec<InstalledToolInfo>,
    pub overlays: Vec<InstalledOverlayInfo>,
    pub game_running: bool,
    pub profile_error: Option<String>,
    pub duplicate_ids: Vec<String>,
    /// Packs installed through Redline and not yet forgotten (pack ids, oldest first).
    pub installed_packs: Vec<String>,
}

/// Stage reported in [`InstallProgressEvent`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InstallStage {
    Downloading,
    Paused,
    Verifying,
    Scanning,
    Installing,
}

/// Progress event emitted during `install_mod`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallProgressEvent {
    pub mod_id: String,
    pub stage: InstallStage,
    pub percent: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
}

/// Metadata for a paused partial download stored alongside its `.part` file on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PausedDownloadInfo {
    pub listing_id: String,
    pub version: String,
    pub expected_sha256: String,
    pub total_bytes: u64,
    pub downloaded_bytes: u64,
    pub percent: u8,
    pub kind: String,
}

/// Result of toggling or removing an installed mod.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum ModActionResult {
    Ok {
        snapshot: InstalledModsSnapshot,
    },
    GameRunning {
        snapshot: InstalledModsSnapshot,
    },
    Error {
        reason: String,
        snapshot: InstalledModsSnapshot,
    },
}

/// Result of installing a mod, pack, tool, or overlay from the verified catalogue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum InstallModResult {
    Installed {
        snapshot: InstalledModsSnapshot,
        scanned: bool,
        defender_notice: Option<String>,
        /// Overlays only: the player's own files an update kept or saved aside. Empty otherwise.
        kept_files: Vec<overlays::OverlayKeptFile>,
    },
    GameRunning {
        snapshot: InstalledModsSnapshot,
    },
    Paused {
        downloaded_bytes: u64,
        total_bytes: u64,
        percent: u8,
        snapshot: InstalledModsSnapshot,
    },
    Cancelled {
        snapshot: InstalledModsSnapshot,
    },
    /// Less than twice the download size is free. Install again with `ignoreLowSpace`
    /// to go ahead anyway.
    LowDiskSpace {
        #[serde(rename = "freeBytes")]
        available_bytes: u64,
        required_bytes: u64,
        snapshot: InstalledModsSnapshot,
    },
    /// The "Add exception" step did not finish (nothing was downloaded). `uac_cancelled` is
    /// `true` when the player declined Windows's administrator prompt.
    DefenderCancelled {
        reason: String,
        uac_cancelled: bool,
        snapshot: InstalledModsSnapshot,
    },
    /// Overlays only: another enabled overlay already manages one of the same files.
    /// The overlay is installed but stays off.
    Conflict {
        reason: String,
        /// The id of the other overlay, to offer switching it off.
        conflict_with: Option<String>,
        snapshot: InstalledModsSnapshot,
    },
    /// Overlays only, background updates: a file the player changed would have to be moved
    /// aside, so nothing was changed and the update waits for the player.
    WaitingForPlayer {
        reason: String,
        snapshot: InstalledModsSnapshot,
    },
    Failed {
        reason: String,
        snapshot: InstalledModsSnapshot,
    },
}

/// Result of switching an overlay on or off (adds `Conflict` to [`ModActionResult`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum OverlayActionResult {
    Ok {
        snapshot: InstalledModsSnapshot,
        /// The player's own files that were saved or kept (switch off, remove). Usually empty.
        #[serde(rename = "keptFiles")]
        kept_files: Vec<overlays::OverlayKeptFile>,
    },
    GameRunning {
        snapshot: InstalledModsSnapshot,
    },
    Conflict {
        reason: String,
        /// The id of the other overlay, to offer switching it off.
        #[serde(rename = "conflictWith")]
        conflict_with: Option<String>,
        snapshot: InstalledModsSnapshot,
    },
    Error {
        reason: String,
        snapshot: InstalledModsSnapshot,
    },
}

fn default_usage_counts() -> bool {
    true
}

fn default_video_in_app() -> bool {
    true
}

/// Persisted F12 launcher settings stored in `state.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherSettings {
    pub start_page: String,
    pub glass_enabled: bool,
    pub crash_reports: bool,
    pub cache_auto_clean: bool,
    /// Play videos inside Redline. Absent means on.
    #[serde(default = "default_video_in_app")]
    pub video_in_app: bool,
    /// Interface size: `auto` or one of `UI_SCALE_CHOICES` as text. Absent means auto.
    #[serde(default = "default_ui_scale")]
    pub ui_scale: String,
    /// Interface colour theme: `"dark"` or `"light"`. Absent means `"dark"`.
    #[serde(default = "default_theme")]
    pub theme: String,
    /// Local-only walkthrough answer: `"playing"`, `"creating"`, `"research"`, or `None`.
    #[serde(default)]
    pub intent: Option<String>,
    /// Download verified Redline launcher updates in the background. Absent means on.
    #[serde(default = "default_auto_download_launcher_updates")]
    pub auto_download_launcher_updates: bool,
    /// Launcher version the player chose to skip, if any.
    #[serde(default)]
    pub skipped_update_version: Option<String>,
    /// Minimise Redline when Play starts the game. Absent means off.
    #[serde(default)]
    pub minimize_on_play: bool,
    /// The anonymous usage counts. Absent means on.
    #[serde(default = "default_usage_counts")]
    pub usage_counts: bool,
    /// True once the player has dismissed the one-time Discord sign-in welcome prompt.
    #[serde(default)]
    pub account_prompt_dismissed: bool,
}

fn default_auto_download_launcher_updates() -> bool {
    true
}

/// Trims a skipped launcher update version, collapsing empty strings to `None` and capping at 64 chars.
pub fn sanitize_skipped_update_version(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(64).collect())
}

fn default_ui_scale() -> String {
    "auto".to_string()
}

fn default_theme() -> String {
    "dark".to_string()
}

/// Turns a saved theme into a valid choice (`"dark"` or `"light"`).
pub fn normalize_theme(value: &str) -> String {
    match value {
        "dark" | "light" => value.to_string(),
        _ => default_theme(),
    }
}

/// Refuses a theme other than `"dark"` or `"light"`.
pub fn validate_theme(value: &str) -> Result<(), String> {
    match value {
        "dark" | "light" => Ok(()),
        _ => Err("Choose Dark or Light mode.".to_string()),
    }
}

/// Turns a saved intent into a valid choice (`"playing"`, `"creating"`, `"research"`), or `None`.
pub fn normalize_intent(value: Option<&str>) -> Option<String> {
    match value {
        Some("playing" | "creating" | "research") => value.map(str::to_string),
        _ => None,
    }
}

/// Refuses an intent other than `None`, `"playing"`, `"creating"`, or `"research"`.
pub fn validate_intent(value: Option<&str>) -> Result<(), String> {
    match value {
        None | Some("playing" | "creating" | "research") => Ok(()),
        Some(_) => Err("Choose a valid setup option.".to_string()),
    }
}

/// The fixed interface sizes in Settings, in percent. `auto` is the other choice.
pub const UI_SCALE_CHOICES: [&str; 7] = ["90", "100", "110", "125", "150", "175", "200"];

/// Turns a saved interface size into a valid choice: anything unknown reads as `auto`.
pub fn normalize_ui_scale(value: &str) -> String {
    if value == "auto" || UI_SCALE_CHOICES.contains(&value) {
        value.to_string()
    } else {
        default_ui_scale()
    }
}

/// Refuses an interface size that is not `auto` or one of the listed percentages.
pub fn validate_ui_scale(value: &str) -> Result<(), String> {
    if normalize_ui_scale(value) == value {
        Ok(())
    } else {
        Err("Choose Auto or one of the listed interface sizes.".to_string())
    }
}

/// Validates a persisted start page choice (`home`, `browse`, or `my-mods`).
pub fn validate_start_page(page: &str) -> Result<(), String> {
    match page {
        "home" | "browse" | "my-mods" => Ok(()),
        _ => Err("Choose Home, Browse, or My mods as the start page.".to_string()),
    }
}

/// Saved Windows Defender scan preference.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefenderPreference {
    pub prompted: bool,
    pub enabled: bool,
}

/// Saved auto-update preferences (FIRST-BUILD-SPEC F6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePreferences {
    pub auto_update_enabled: bool,
    pub per_mod_overrides: BTreeMap<String, bool>,
    pub save_version_warning: bool,
}

/// Outcome of asking `War of the Worlds.exe` to close cleanly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum CloseGameResult {
    Closed,
    NotRunning,
    StillRunning { reason: String },
}

pub(super) fn is_scanned_clean(disk_mod: &DiskMod, saved: &LauncherState) -> bool {
    if disk_mod.is_folder {
        return false;
    }
    saved
        .scanned_mods
        .get(&disk_mod.manifest.id)
        .is_some_and(|record| {
            record.size_bytes == disk_mod.size_bytes
                && record.modified_secs == disk_mod.modified_secs
        })
}

/// Builds an [`InstalledModsSnapshot`] from an explicit game data folder and
/// saved [`LauncherState`].
pub fn build_installed_snapshot(
    data_dir: &Path,
    saved: &LauncherState,
    game_running: bool,
) -> Result<InstalledModsSnapshot, String> {
    let mods_dir = mods_dir_for(data_dir);
    let profile_path = profile_path_for(data_dir);

    let disk_mods = scan_mods_dir(&mods_dir)?;
    let game_mods_dir = saved
        .game_folder
        .as_deref()
        .map(|folder| Path::new(folder).join("Mods"));
    let duplicate_ids = collect_duplicate_ids(&disk_mods, game_mods_dir.as_deref());

    let (profile, profile_error) = match read_profile(&profile_path) {
        Ok(profile) => (Some(profile), None),
        Err(reason) => (None, Some(reason)),
    };

    let mut seen_ids = BTreeSet::new();
    let mut mods = Vec::new();
    for disk_mod in &disk_mods {
        if !seen_ids.insert(disk_mod.manifest.id.clone()) {
            continue;
        }
        let display_name = if disk_mod.manifest.display_name.trim().is_empty() {
            disk_mod.manifest.id.clone()
        } else {
            disk_mod.manifest.display_name.clone()
        };
        let enabled = profile
            .as_ref()
            .is_some_and(|p| p.is_enabled(&disk_mod.manifest.id));
        let scanned = is_scanned_clean(disk_mod, saved);
        let sha256 = hashing::recorded_hash(disk_mod, saved);
        let hash_pending = hashing::is_hash_pending(disk_mod, saved);
        mods.push(InstalledModInfo {
            id: disk_mod.manifest.id.clone(),
            display_name,
            version: disk_mod.manifest.version.clone(),
            author: disk_mod.manifest.author.clone(),
            description: disk_mod.manifest.description.clone(),
            slot: disk_mod.manifest.slot.clone(),
            enabled,
            scanned,
            size_bytes: disk_mod.size_bytes,
            is_folder: disk_mod.is_folder,
            sha256,
            hash_pending,
        });
    }

    let tools: Vec<InstalledToolInfo> = saved
        .installed_tools
        .values()
        .map(|rec| InstalledToolInfo {
            id: rec.id.clone(),
            version: rec.version.clone(),
            sha256: rec.sha256.clone(),
            size_bytes: rec.size_bytes,
            start_file: rec.start_file.clone(),
            scanned: rec.scanned,
            excluded_defender: rec.excluded_defender,
            installed_at: rec.installed_at.clone(),
        })
        .collect();

    let overlays: Vec<InstalledOverlayInfo> = saved
        .installed_overlays
        .values()
        .map(|rec| InstalledOverlayInfo {
            id: rec.id.clone(),
            version: rec.version.clone(),
            sha256: rec.sha256.clone(),
            size_bytes: rec.size_bytes,
            enabled: rec.enabled,
            scanned: rec.scanned,
            excluded_defender: rec.excluded_defender,
            start_file: rec.start_file.clone(),
            file_count: rec.file_count,
            installed_at: rec.installed_at.clone(),
        })
        .collect();

    Ok(InstalledModsSnapshot {
        mods,
        tools,
        overlays,
        game_running,
        profile_error,
        duplicate_ids,
        installed_packs: saved.installed_packs.clone(),
    })
}

/// Restores any recently updated mod once if the game dropped it from
/// `profile.json` after re-importing the replaced `.wotwmod` (FIRST-BUILD-SPEC F6).
///
/// Never runs while the game is running and never switches any mod off.
pub fn reconcile_keep_enabled_in_dir(
    data_dir: &Path,
    state_dir: &Path,
    game_running: bool,
) -> Result<(), String> {
    if game_running {
        return Ok(());
    }

    let _state_guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);
    if saved.keep_enabled_after_update.is_empty() {
        return Ok(());
    }

    let mods_dir = mods_dir_for(data_dir);
    let profile_path = profile_path_for(data_dir);
    let disk_mods = scan_mods_dir(&mods_dir)?;
    let manifests: Vec<_> = disk_mods.iter().map(|m| m.manifest.clone()).collect();
    let mut profile = read_profile(&profile_path)?;

    let mut profile_changed = false;
    let mut to_remove: Vec<String> = Vec::new();

    for (mod_id, expected_version) in &saved.keep_enabled_after_update {
        match manifests.iter().find(|manifest| manifest.id == *mod_id) {
            Some(manifest) if manifest.version == *expected_version => {
                if !profile.is_enabled(mod_id) {
                    apply_set_enabled(&mut profile, manifest, true, &manifests);
                    profile_changed = true;
                    to_remove.push(mod_id.clone());
                }
            }
            _ => {
                to_remove.push(mod_id.clone());
            }
        }
    }

    if profile_changed {
        write_profile(&profile_path, &profile)?;
    }

    if !to_remove.is_empty() {
        for mod_id in to_remove {
            saved.keep_enabled_after_update.remove(&mod_id);
        }
        state::save_state(state_dir, &saved)?;
    }

    Ok(())
}

/// Returns every mod id currently enabled in any slot of `profile`.
fn enabled_ids_in_profile(profile: &profile::ModProfile) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    if !profile.enabled_tripod_mod_id.is_empty() {
        ids.insert(profile.enabled_tripod_mod_id.clone());
    }
    ids.extend(profile.enabled_creature_mod_ids.iter().cloned());
    ids.extend(profile.enabled_content_mod_ids.iter().cloned());
    ids.extend(profile.enabled_local_mod_ids.iter().cloned());
    ids
}

/// Clears `keep_enabled_after_update` markers for `cleared_ids` under the state write lock
/// so background hashing or reconciliation can never resurrect them.
fn clear_keep_enabled_markers<'a>(
    state_dir: &Path,
    cleared_ids: impl IntoIterator<Item = &'a str>,
) -> LauncherState {
    let _state_guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);
    let mut state_changed = false;
    for mod_id in cleared_ids {
        if saved.keep_enabled_after_update.remove(mod_id).is_some() {
            state_changed = true;
        }
    }
    if state_changed {
        let _ = state::save_state(state_dir, &saved);
    }
    saved
}

/// Toggles an installed mod on or off in `WotWMods\profile.json`.
///
/// Explicitly turning a mod off (or displacing another mod in an exclusive slot) clears any
/// pending `keep_enabled_after_update` restore marker so Redline never fights the player's choice.
pub fn set_mod_enabled_in_dir(
    data_dir: &Path,
    state_dir: &Path,
    mod_id: &str,
    enabled: bool,
    game_running: bool,
) -> Result<ModActionResult, String> {
    if !is_valid_mod_id(mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    let saved = state::load_state(state_dir);
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(ModActionResult::GameRunning { snapshot });
    }

    let mods_dir = mods_dir_for(data_dir);
    let profile_path = profile_path_for(data_dir);
    let disk_mods = scan_mods_dir(&mods_dir)?;
    let manifests: Vec<_> = disk_mods.iter().map(|m| m.manifest.clone()).collect();
    let Some(target) = manifests.iter().find(|m| m.id == mod_id) else {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(ModActionResult::Error {
            reason: "That mod is no longer installed.".to_string(),
            snapshot,
        });
    };

    let mut profile = match read_profile(&profile_path) {
        Ok(profile) => profile,
        Err(reason) => {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error { reason, snapshot });
        }
    };

    let before_enabled = enabled_ids_in_profile(&profile);
    apply_set_enabled(&mut profile, target, enabled, &manifests);
    if let Err(reason) = write_profile(&profile_path, &profile) {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(ModActionResult::Error { reason, snapshot });
    }

    let mut markers_to_clear: Vec<String> = before_enabled
        .into_iter()
        .filter(|id| !profile.is_enabled(id))
        .collect();
    if !enabled {
        markers_to_clear.push(mod_id.to_string());
    }
    let updated_state = if markers_to_clear.is_empty() {
        saved
    } else {
        clear_keep_enabled_markers(state_dir, markers_to_clear.iter().map(String::as_str))
    };

    let snapshot = build_installed_snapshot(data_dir, &updated_state, false)?;
    Ok(ModActionResult::Ok { snapshot })
}

/// Toggles multiple installed mods on or off in a single atomic `profile.json` write.
///
/// When disabling (`enabled == false`), every requested mod ID is removed from every slot in
/// `profile.json` even if its archive is no longer on disk, and all pending
/// `keep_enabled_after_update` markers for disabled or displaced mods are cleared under the
/// state write lock so disabled pack parts stay off.
pub fn set_mods_enabled_in_dir(
    data_dir: &Path,
    state_dir: &Path,
    mod_ids: &[String],
    enabled: bool,
    game_running: bool,
) -> Result<ModActionResult, String> {
    for mod_id in mod_ids {
        if !is_valid_mod_id(mod_id) {
            return Err("Invalid mod id.".to_string());
        }
    }
    let saved = state::load_state(state_dir);
    if mod_ids.is_empty() {
        let snapshot = build_installed_snapshot(data_dir, &saved, game_running)?;
        return Ok(ModActionResult::Ok { snapshot });
    }
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(ModActionResult::GameRunning { snapshot });
    }

    let mods_dir = mods_dir_for(data_dir);
    let profile_path = profile_path_for(data_dir);
    let disk_mods = scan_mods_dir(&mods_dir)?;
    let manifests: Vec<_> = disk_mods.iter().map(|m| m.manifest.clone()).collect();

    let mut profile = match read_profile(&profile_path) {
        Ok(profile) => profile,
        Err(reason) => {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error { reason, snapshot });
        }
    };

    let before_profile = profile.clone();
    let before_enabled = enabled_ids_in_profile(&profile);
    let mut any_applied = false;
    for mod_id in mod_ids {
        if enabled {
            if let Some(target) = manifests.iter().find(|m| m.id == *mod_id) {
                apply_set_enabled(&mut profile, target, true, &manifests);
                any_applied = true;
            }
        } else {
            let was_enabled = profile.is_enabled(mod_id);
            apply_disable_id(&mut profile, mod_id);
            if was_enabled || manifests.iter().any(|m| m.id == *mod_id) {
                any_applied = true;
            }
        }
    }

    if (any_applied || profile != before_profile)
        && let Err(reason) = write_profile(&profile_path, &profile)
    {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(ModActionResult::Error { reason, snapshot });
    }

    let mut markers_to_clear: Vec<String> = before_enabled
        .into_iter()
        .filter(|id| !profile.is_enabled(id))
        .collect();
    if !enabled {
        markers_to_clear.extend(mod_ids.iter().cloned());
    }
    let updated_state = if markers_to_clear.is_empty() {
        saved
    } else {
        clear_keep_enabled_markers(state_dir, markers_to_clear.iter().map(String::as_str))
    };

    let snapshot = build_installed_snapshot(data_dir, &updated_state, false)?;
    Ok(ModActionResult::Ok { snapshot })
}

/// Disables `mod_id` in `profile.json`, deletes its `.wotwmod` archive or
/// unpacked folder from `Mods\`, and clears its scan and restore records from `state.json`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn remove_mod_in_dir(
    data_dir: &Path,
    state_dir: &Path,
    mod_id: &str,
    game_running: bool,
) -> Result<ModActionResult, String> {
    remove_mods_in_dir(data_dir, state_dir, &[mod_id.to_string()], game_running)
}

/// Disables every mod in `mod_ids` in a single atomic `profile.json` write,
/// deletes their `.wotwmod` archives or unpacked folders from `Mods\`, and
/// clears their scan and restore records from `state.json`.
pub fn remove_mods_in_dir(
    data_dir: &Path,
    state_dir: &Path,
    mod_ids: &[String],
    game_running: bool,
) -> Result<ModActionResult, String> {
    remove_mods_forgetting_packs(data_dir, state_dir, mod_ids, game_running, None)
}

/// Same as [`remove_mods_in_dir`], and when `catalogue` is given also forgets every remembered
/// pack none of whose parts is left on disk (see [`forget_emptied_packs`]).
pub fn remove_mods_forgetting_packs(
    data_dir: &Path,
    state_dir: &Path,
    mod_ids: &[String],
    game_running: bool,
    catalogue: Option<&Catalogue>,
) -> Result<ModActionResult, String> {
    for mod_id in mod_ids {
        if !is_valid_mod_id(mod_id) {
            return Err("Invalid mod id.".to_string());
        }
    }
    let saved = state::load_state(state_dir);
    if mod_ids.is_empty() {
        let snapshot = build_installed_snapshot(data_dir, &saved, game_running)?;
        return Ok(ModActionResult::Ok { snapshot });
    }
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(ModActionResult::GameRunning { snapshot });
    }

    let mods_dir = mods_dir_for(data_dir);
    let profile_path = profile_path_for(data_dir);
    ensure_not_reparse_point(data_dir)?;
    ensure_not_reparse_point(&mods_dir)?;

    let target_ids: BTreeSet<&str> = mod_ids.iter().map(String::as_str).collect();
    let disk_mods = scan_mods_dir(&mods_dir)?;
    let remaining_ids: BTreeSet<String> = disk_mods
        .iter()
        .map(|entry| entry.manifest.id.clone())
        .filter(|id| !target_ids.contains(id.as_str()))
        .collect();
    let targets: Vec<_> = disk_mods
        .into_iter()
        .filter(|entry| target_ids.contains(entry.manifest.id.as_str()))
        .collect();

    for target in &targets {
        if target.path.parent() != Some(mods_dir.as_path()) {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error {
                reason: "Mod is outside the game's Mods folder.".to_string(),
                snapshot,
            });
        }
        if let Err(reason) = ensure_not_reparse_point(&target.path) {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error { reason, snapshot });
        }
        let verified_id = if target.is_folder {
            read_manifest_from_folder(&target.path).map(|m| m.id)
        } else {
            read_manifest_from_archive(&target.path).map(|m| m.id)
        };
        if verified_id.as_deref() != Ok(target.manifest.id.as_str()) {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error {
                reason: "The mod file changed on disk. Nothing was removed.".to_string(),
                snapshot,
            });
        }
    }

    let mut profile = match read_profile(&profile_path) {
        Ok(profile) => profile,
        Err(reason) => {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error { reason, snapshot });
        }
    };

    let any_enabled = target_ids.iter().any(|id| profile.is_enabled(id));
    if any_enabled {
        for mod_id in &target_ids {
            apply_disable_id(&mut profile, mod_id);
        }
        if let Err(reason) = write_profile(&profile_path, &profile) {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error { reason, snapshot });
        }
    }

    for target in &targets {
        let delete_result = if target.is_folder {
            fs::remove_dir_all(&target.path)
        } else {
            fs::remove_file(&target.path)
        };
        if let Err(error) = delete_result {
            let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
            return Ok(ModActionResult::Error {
                reason: format!("Could not remove the mod file: {error}"),
                snapshot,
            });
        }
    }

    let _state_guard = state::lock_state_writes();
    let mut updated_state = state::load_state(state_dir);
    let mut state_changed = false;
    for target in &targets {
        if let Some(key) = hashing::file_key(&target.path)
            && updated_state.file_hashes.remove(&key).is_some()
        {
            state_changed = true;
        }
    }
    if let Some(catalogue) = catalogue
        && forget_emptied_packs(&mut updated_state, catalogue, &remaining_ids)
    {
        state_changed = true;
    }
    for mod_id in &target_ids {
        if updated_state.scanned_mods.remove(*mod_id).is_some() {
            state_changed = true;
        }
        if updated_state
            .keep_enabled_after_update
            .remove(*mod_id)
            .is_some()
        {
            state_changed = true;
        }
        if updated_state.previous_mod_hashes.remove(*mod_id).is_some() {
            state_changed = true;
        }
    }
    if state_changed {
        let _ = state::save_state(state_dir, &updated_state);
    }

    let snapshot = build_installed_snapshot(data_dir, &updated_state, false)?;
    Ok(ModActionResult::Ok { snapshot })
}

/// Forgets every remembered pack that the catalogue lists and none of whose parts is on disk
/// (`installed_ids` holds the mod ids left in `Mods\`). A pack the catalogue no longer lists
/// is kept: without its parts there is nothing to judge it by. Returns true when something
/// was forgotten. Only the file's mod ids are read here, which is safe: this decides what the
/// launcher remembers, not what a file is.
pub fn forget_emptied_packs(
    saved: &mut LauncherState,
    catalogue: &Catalogue,
    installed_ids: &BTreeSet<String>,
) -> bool {
    let before = saved.installed_packs.len();
    saved.installed_packs.retain(|pack_id| {
        let Some(pack) = catalogue
            .listings
            .iter()
            .find(|listing| listing.id == *pack_id && listing.kind == ListingKind::Pack)
        else {
            return true;
        };
        pack.parts.is_empty()
            || pack
                .parts
                .iter()
                .any(|part| installed_ids.contains(&part.mod_id))
    });
    saved.installed_packs.len() != before
}

/// Switches an installed overlay on or off (copy in / take out of `<GameFolder>`).
///
/// Needs the game closed. Turning one on is refused with `Conflict` when another enabled
/// overlay already manages one of the same files.
pub fn set_overlay_enabled_in_dirs(
    data_dir: &Path,
    overlays_root: &Path,
    state_dir: &Path,
    overlay_id: &str,
    enabled: bool,
    game_running: bool,
) -> Result<OverlayActionResult, String> {
    if !is_valid_mod_id(overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let saved = state::load_state(state_dir);
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(OverlayActionResult::GameRunning { snapshot });
    }
    if !saved.installed_overlays.contains_key(overlay_id) {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(OverlayActionResult::Error {
            reason: "That overlay is no longer installed.".to_string(),
            snapshot,
        });
    }
    let Some(folder) = saved.game_folder.as_deref() else {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(OverlayActionResult::Error {
            reason: "Set up your game folder first.".to_string(),
            snapshot,
        });
    };
    let game_dir = Path::new(folder);

    let outcome = if enabled {
        overlays::enable_overlay_in_dirs(overlays_root, game_dir, state_dir, overlay_id, false)
            .map(|outcome| (outcome, Vec::new()))
    } else {
        overlays::disable_overlay_reporting(overlays_root, game_dir, state_dir, overlay_id, false)
    };

    let refreshed = state::load_state(state_dir);
    let snapshot = build_installed_snapshot(data_dir, &refreshed, false)?;
    match outcome {
        Ok((overlays::OverlayOpOutcome::Done, kept_files)) => Ok(OverlayActionResult::Ok {
            snapshot,
            kept_files,
        }),
        Ok((overlays::OverlayOpOutcome::GameRunning, _)) => {
            Ok(OverlayActionResult::GameRunning { snapshot })
        }
        Err(reason) if overlays::is_overlay_conflict_error(&reason) => {
            Ok(OverlayActionResult::Conflict {
                conflict_with: overlays::overlay_conflict_id(&reason),
                reason,
                snapshot,
            })
        }
        Err(reason) => Ok(OverlayActionResult::Error { reason, snapshot }),
    }
}

/// Takes over an overlay found in the game folder (`detect::adopt_detected_overlay`) and
/// answers like switching an overlay on: a clash with another enabled overlay is `Conflict`.
pub fn adopt_detected_overlay_in_dirs(
    data_dir: &Path,
    overlays_root: &Path,
    state_dir: &Path,
    catalogue: &crate::catalogue::Catalogue,
    overlay_id: &str,
    game_running: bool,
) -> Result<OverlayActionResult, String> {
    if !is_valid_mod_id(overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let saved = state::load_state(state_dir);
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(OverlayActionResult::GameRunning { snapshot });
    }
    let Some(folder) = saved.game_folder.as_deref() else {
        let snapshot = build_installed_snapshot(data_dir, &saved, false)?;
        return Ok(OverlayActionResult::Error {
            reason: "Set up your game folder first.".to_string(),
            snapshot,
        });
    };

    let outcome = detect::adopt_detected_overlay(
        overlays_root,
        Path::new(folder),
        state_dir,
        catalogue,
        overlay_id,
        false,
    );

    let refreshed = state::load_state(state_dir);
    let snapshot = build_installed_snapshot(data_dir, &refreshed, false)?;
    match outcome {
        Ok(overlays::OverlayOpOutcome::Done) => Ok(OverlayActionResult::Ok {
            snapshot,
            kept_files: Vec::new(),
        }),
        Ok(overlays::OverlayOpOutcome::GameRunning) => {
            Ok(OverlayActionResult::GameRunning { snapshot })
        }
        Err(reason) if overlays::is_overlay_conflict_error(&reason) => {
            Ok(OverlayActionResult::Conflict {
                conflict_with: overlays::overlay_conflict_id(&reason),
                reason,
                snapshot,
            })
        }
        Err(reason) => Ok(OverlayActionResult::Error { reason, snapshot }),
    }
}

/// Removes an overlay: takes its files out of `<GameFolder>` (restoring any backups and
/// pruning folders it created), then deletes its storage folder and state record. A file the
/// player changed is kept in `Overlays\_kept\<id>` and listed in the result.
pub fn remove_overlay_in_dirs(
    data_dir: &Path,
    overlays_root: &Path,
    state_dir: &Path,
    overlay_id: &str,
    game_running: bool,
) -> Result<OverlayActionResult, String> {
    if !is_valid_mod_id(overlay_id) {
        return Err("Invalid overlay id.".to_string());
    }
    let saved = state::load_state(state_dir);
    if game_running {
        let snapshot = build_installed_snapshot(data_dir, &saved, true)?;
        return Ok(OverlayActionResult::GameRunning { snapshot });
    }
    let game_dir = saved.game_folder.as_deref().map(Path::new);
    let outcome =
        overlays::remove_overlay_reporting(overlays_root, game_dir, state_dir, overlay_id, false);

    let refreshed = state::load_state(state_dir);
    let snapshot = build_installed_snapshot(data_dir, &refreshed, false)?;
    match outcome {
        Ok((overlays::OverlayOpOutcome::Done, kept_files)) => Ok(OverlayActionResult::Ok {
            snapshot,
            kept_files,
        }),
        Ok((overlays::OverlayOpOutcome::GameRunning, _)) => {
            Ok(OverlayActionResult::GameRunning { snapshot })
        }
        Err(reason) => Ok(OverlayActionResult::Error { reason, snapshot }),
    }
}

/// Removes an installed standalone Tool's folder and state record.
pub fn remove_tool_in_dirs(
    data_dir: &Path,
    tools_root: &Path,
    state_dir: &Path,
    tool_id: &str,
) -> Result<ModActionResult, String> {
    if !is_valid_mod_id(tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    let outcome = tools::remove_installed_tool(tools_root, state_dir, tool_id);
    let refreshed = state::load_state(state_dir);
    let snapshot = build_installed_snapshot(data_dir, &refreshed, false)?;
    match outcome {
        Ok(()) => Ok(ModActionResult::Ok { snapshot }),
        Err(reason) => Ok(ModActionResult::Error { reason, snapshot }),
    }
}

/// Ensures the user's `Mods\` folder exists without following symlinks/junctions
/// and opens it in Windows Explorer.
pub fn open_mods_folder_in_explorer() -> Result<(), String> {
    let data_dir = resolve_game_data_dir()?;
    let mods_dir = mods_dir_for(&data_dir);
    ensure_not_reparse_point(&data_dir)?;
    ensure_not_reparse_point(&mods_dir)?;
    fs::create_dir_all(&mods_dir)
        .map_err(|error| format!("Could not create the Mods folder: {error}"))?;
    ensure_not_reparse_point(&mods_dir)?;

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&mods_dir)
            .spawn()
            .map_err(|error| format!("Could not open the Mods folder: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        crate::platform::xdg_open(mods_dir.as_os_str())
            .map_err(|error| format!("Could not open the Mods folder: {error}"))
    }
}

/// Re-checks the saved game folder on disk and launches the game through Steam
/// when it is a Steam install. Refuses manual copies.
pub fn launch_steam_game(saved: &LauncherState) -> Result<(), String> {
    let folder = saved
        .game_folder
        .as_deref()
        .ok_or_else(|| "Set up your game folder first.".to_string())?;
    let inspected = game::inspect_game_folder(Path::new(folder))?;
    if inspected.source != game::GameSource::Steam {
        return Err(MANUAL_LAUNCH_MESSAGE.to_string());
    }

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(STEAM_LAUNCH_URI)
            .spawn()
            .map_err(|error| format!("Could not start the game through Steam: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        launch_steam_game_linux()
    }
}

/// Starts the game through the desktop's `steam://` handler; if `xdg-open` fails, through the
/// Flatpak Steam (`flatpak run com.valvesoftware.Steam steam://...`).
#[cfg(not(windows))]
fn launch_steam_game_linux() -> Result<(), String> {
    let uri = std::ffi::OsStr::new(STEAM_LAUNCH_URI);
    if crate::platform::xdg_open(uri).is_ok() {
        return Ok(());
    }
    crate::platform::spawn_checked(
        "flatpak",
        &[
            std::ffi::OsStr::new("run"),
            std::ffi::OsStr::new("com.valvesoftware.Steam"),
            uri,
        ],
    )
    .map_err(|error| format!("Could not start the game through Steam: {error}"))
}

/// Resolves the current game build by re-reading the saved game folder and
/// Steam manifest from disk (FIRST-BUILD-SPEC F7). With a kept version picked for Play, that
/// one's build: what a player installs has to work on the game they play.
pub fn resolve_current_game_build(saved: &LauncherState) -> Option<u64> {
    if let Some(kept) = crate::versions::selected_kept(saved) {
        return kept.build;
    }
    let folder = saved.game_folder.as_deref()?;
    let inspected = game::inspect_game_folder(Path::new(folder)).ok()?;
    match inspected.source {
        game::GameSource::Steam => inspected.build,
        game::GameSource::Manual => saved.manual_build,
    }
}

/// Opens a folder that Rust itself worked out in Windows Explorer (the file manager on Linux).
pub(crate) fn open_folder(folder: &Path) -> Result<(), String> {
    if !folder.is_dir() {
        return Err("That folder is not there.".to_string());
    }
    ensure_not_reparse_point(folder)?;
    #[cfg(windows)]
    let opened = std::process::Command::new("explorer.exe")
        .arg(folder)
        .spawn()
        .map(|_| ());
    #[cfg(not(windows))]
    let opened = crate::platform::xdg_open(folder.as_os_str());
    opened.map_err(|error| format!("Could not open the folder: {error}"))
}

/// Opens the validated saved `<GameFolder>` in Windows Explorer. Takes no raw path (F13).
pub fn open_game_folder_in_explorer(saved: &LauncherState) -> Result<(), String> {
    let folder = saved
        .game_folder
        .as_deref()
        .ok_or_else(|| "Set up your game folder first.".to_string())?;
    let game_dir = Path::new(folder);
    ensure_not_reparse_point(game_dir)?;
    let _ = game::inspect_game_folder(game_dir)?;

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(game_dir)
            .spawn()
            .map_err(|error| format!("Could not open the game folder: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        crate::platform::xdg_open(game_dir.as_os_str())
            .map_err(|error| format!("Could not open the game folder: {error}"))
    }
}

/// Convenience helper returning `<LocalLow>\FlipSwitch Games\War of the Worlds`.
pub fn resolve_default_data_dir() -> Result<PathBuf, String> {
    resolve_game_data_dir()
}
