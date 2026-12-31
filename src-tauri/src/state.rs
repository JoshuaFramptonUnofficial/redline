//! Local launcher state saved in `%APPDATA%\Redline\state.json`.
//!
//! Writes go through a sibling temp file that is flushed, synced, and renamed
//! over `state.json` so a crash or power cut mid-save never leaves a half-written
//! file behind. A missing, oversized, unreadable, or corrupt file falls back to
//! [`LauncherState::default`] without panicking.

use serde::Deserialize;
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::sync::Mutex;
use std::sync::MutexGuard;

/// The version of the terms text bundled in this launcher.
pub const CURRENT_TERMS_VERSION: u32 = 5;

/// Name of the JSON file inside Redline's local config directory.
pub const STATE_FILE_NAME: &str = "state.json";

/// Sibling temp file used for atomic replacement of [`STATE_FILE_NAME`].
const STATE_TEMP_FILE_NAME: &str = "state.json.tmp";

/// Current schema version accepted by [`load_state`].
const SCHEMA_VERSION: u32 = 1;

/// Upper limit on `state.json` size so a corrupt or hostile file cannot exhaust memory.
const MAX_STATE_BYTES: u64 = 1024 * 1024;

/// Maximum number of locally submitted bug report IDs tracked in `state.json`.
pub const MAX_TRACKED_REPORT_IDS: usize = 100;

/// Maximum number of local "me too" / flagged report IDs remembered in `state.json`.
const MAX_INTERACTION_REPORT_IDS: usize = 500;

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

fn default_true() -> bool {
    true
}

fn default_ui_scale() -> String {
    "auto".to_string()
}

fn default_start_page() -> String {
    "home".to_string()
}

fn default_theme() -> String {
    "dark".to_string()
}

/// Fingerprint of an installed `.wotwmod` file that Windows Defender checked clean on this PC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScannedModRecord {
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_secs: u64,
}

/// A `.wotwmod` file's SHA-256 with the size and modified time it was taken at. The file is
/// hashed again only when its name, size or modified time no longer match, so a 5 GB mod is
/// read once, not at every start. Kept in [`LauncherState::file_hashes`] by lower-case file name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHashRecord {
    pub sha256: String,
    pub size_bytes: u64,
    pub modified_secs: u64,
}

/// Record of an installed standalone Tool unpacked under `%LOCALAPPDATA%\Redline\Tools\<id>\`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledToolRecord {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub start_file: Option<String>,
    #[serde(default)]
    pub scanned: bool,
    #[serde(default)]
    pub excluded_defender: bool,
    pub installed_at: String,
}

/// Record of an installed manifest-tracked game-folder overlay under `%LOCALAPPDATA%\Redline\Overlays\<id>\`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledOverlayRecord {
    pub id: String,
    pub version: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub scanned: bool,
    #[serde(default)]
    pub excluded_defender: bool,
    #[serde(default)]
    pub start_file: Option<String>,
    /// Number of files the overlay's manifest owns (shown in My mods).
    #[serde(default)]
    pub file_count: u32,
    pub installed_at: String,
}

/// Persistent settings and first-run answers saved on this PC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub terms_accepted_version: u32,
    #[serde(default)]
    pub crash_reports: bool,
    #[serde(default)]
    pub game_folder: Option<String>,
    #[serde(default)]
    pub manual_build: Option<u64>,
    #[serde(default)]
    pub favourites: Vec<String>,
    #[serde(default)]
    pub last_seen_catalogue_number: Option<u64>,
    #[serde(default)]
    pub defender_prompted: bool,
    #[serde(default = "default_true")]
    pub defender_scan_enabled: bool,
    #[serde(default)]
    pub scanned_mods: BTreeMap<String, ScannedModRecord>,
    /// SHA-256 of each `.wotwmod` file in `Mods\`, by lower-case file name. The interface
    /// recognises a mod only by this hash.
    #[serde(default)]
    pub file_hashes: BTreeMap<String, FileHashRecord>,
    /// Packs installed through Redline (pack ids, oldest first). A remembered pack keeps its
    /// tile in My Mods; it is forgotten when none of its parts is left.
    #[serde(default)]
    pub installed_packs: Vec<String>,
    #[serde(default)]
    pub never_install_hashes: Vec<String>,
    #[serde(default)]
    pub auto_update_enabled: bool,
    #[serde(default)]
    pub auto_update_overrides: BTreeMap<String, bool>,
    #[serde(default)]
    pub save_version_warning: bool,
    #[serde(default)]
    pub keep_enabled_after_update: BTreeMap<String, String>,
    #[serde(default)]
    pub my_report_ids: Vec<String>,
    #[serde(default)]
    pub me_too_report_ids: Vec<String>,
    #[serde(default)]
    pub flagged_report_ids: Vec<String>,
    #[serde(default = "default_start_page")]
    pub start_page: String,
    #[serde(default = "default_true")]
    pub glass_enabled: bool,
    #[serde(default)]
    pub cache_auto_clean: bool,
    /// Play a listing's video inside Redline instead of in the browser. On unless the file says
    /// otherwise: a state file that never held the field reads as on.
    #[serde(default = "default_true")]
    pub video_in_app: bool,
    /// Interface size: `auto` (follows the window) or a fixed percentage from
    /// `mods::UI_SCALE_CHOICES`. A state file that never held the field reads as auto.
    #[serde(default = "default_ui_scale")]
    pub ui_scale: String,
    /// Interface colour theme: `"dark"` or `"light"`. A state file that never held the field
    /// reads as `"dark"`.
    #[serde(default = "default_theme")]
    pub theme: String,
    /// Local-only walkthrough answer (`"playing"`, `"creating"`, or `"research"`). Never sent
    /// to the server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    #[serde(default)]
    pub previous_mod_hashes: BTreeMap<String, String>,
    #[serde(default)]
    pub installed_tools: BTreeMap<String, InstalledToolRecord>,
    #[serde(default)]
    pub installed_overlays: BTreeMap<String, InstalledOverlayRecord>,
    /// Linux only: the game's `LocalLow\FlipSwitch Games\War of the Worlds` folder inside a Wine
    /// prefix, when Redline detected it or the player chose another prefix. Set by Rust alone,
    /// never from a path the interface sends. Without it the folder is worked out from
    /// `game_folder`. Absent from a Windows state file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wine_data_dir: Option<String>,
    /// Download verified Redline launcher updates in the background and prompt before restarting.
    /// Defaults to `true` for existing and new state files.
    #[serde(default = "default_true")]
    pub auto_download_launcher_updates: bool,
    /// Launcher version the player chose to skip updating to, if any.
    #[serde(default)]
    pub skipped_update_version: Option<String>,
    /// Minimise Redline when Play starts the game.
    #[serde(default)]
    pub minimize_on_play: bool,
    /// The anonymous usage counts (`metrics.rs`). On unless the player switched them off.
    #[serde(default = "default_true")]
    pub usage_counts: bool,
    /// UTC date (`YYYY-MM-DD`) that `metrics_features` belongs to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics_features_day: Option<String>,
    /// The features already counted on that day: each is sent once.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub metrics_features: Vec<String>,
    /// UTC date (`YYYY-MM-DD`) that `metrics_daily_token` was generated for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics_token_day: Option<String>,
    /// Ephemeral random 32-char lowercase hex token rotated each UTC day for privacy-friendly
    /// daily active launcher pings. Never used as a persistent user ID.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics_daily_token: Option<String>,
    /// True once the player has dismissed (or completed) the one-time Discord sign-in welcome prompt.
    #[serde(default)]
    pub account_prompt_dismissed: bool,
    /// Kept game versions, oldest first (`versions.rs`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept_versions: Vec<crate::versions::KeptVersion>,
    /// What Play starts: absent is Steam, `installed` skips a waiting update, else the id of a
    /// kept version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub play_target: Option<String>,
    /// The folder of a copy that is being made. Still there at the next start, it was cut off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unfinished_version_copy: Option<String>,
}

impl LauncherState {
    /// Whether the anonymous usage counts may be sent: the terms that describe them are
    /// accepted and the player did not switch them off.
    pub fn may_count(&self) -> bool {
        self.usage_counts && self.terms_accepted_version >= CURRENT_TERMS_VERSION
    }
}

impl Default for LauncherState {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            terms_accepted_version: 0,
            crash_reports: false,
            game_folder: None,
            manual_build: None,
            favourites: Vec::new(),
            last_seen_catalogue_number: None,
            defender_prompted: false,
            defender_scan_enabled: true,
            scanned_mods: BTreeMap::new(),
            file_hashes: BTreeMap::new(),
            installed_packs: Vec::new(),
            never_install_hashes: Vec::new(),
            auto_update_enabled: false,
            auto_update_overrides: BTreeMap::new(),
            save_version_warning: false,
            keep_enabled_after_update: BTreeMap::new(),
            my_report_ids: Vec::new(),
            me_too_report_ids: Vec::new(),
            flagged_report_ids: Vec::new(),
            start_page: default_start_page(),
            glass_enabled: true,
            cache_auto_clean: false,
            video_in_app: true,
            ui_scale: default_ui_scale(),
            theme: default_theme(),
            intent: None,
            previous_mod_hashes: BTreeMap::new(),
            installed_tools: BTreeMap::new(),
            installed_overlays: BTreeMap::new(),
            wine_data_dir: None,
            auto_download_launcher_updates: true,
            skipped_update_version: None,
            minimize_on_play: false,
            usage_counts: true,
            metrics_features_day: None,
            metrics_features: Vec::new(),
            metrics_token_day: None,
            metrics_daily_token: None,
            account_prompt_dismissed: false,
            kept_versions: Vec::new(),
            play_target: None,
            unfinished_version_copy: None,
        }
    }
}

impl LauncherState {
    /// Remembers that `pack_id` was installed through Redline (deduplicated, kept in order).
    pub fn remember_pack(&mut self, pack_id: &str) {
        if !self.installed_packs.iter().any(|id| id == pack_id) {
            self.installed_packs.push(pack_id.to_string());
        }
    }

    /// Prepends a server-assigned bug report ID to `my_report_ids`, deduplicating
    /// and capping the list at [`MAX_TRACKED_REPORT_IDS`] (100).
    pub fn record_my_report_id(&mut self, report_id: &str) {
        let trimmed = report_id.trim();
        if trimmed.is_empty() {
            return;
        }
        self.my_report_ids.retain(|existing| existing != trimmed);
        self.my_report_ids.insert(0, trimmed.to_string());
        self.my_report_ids.truncate(MAX_TRACKED_REPORT_IDS);
    }

    /// Records a report ID that this PC has clicked "Me too" on (deduplicated).
    pub fn record_me_too_report_id(&mut self, report_id: &str) {
        let trimmed = report_id.trim();
        if trimmed.is_empty() {
            return;
        }
        self.me_too_report_ids
            .retain(|existing| existing != trimmed);
        self.me_too_report_ids.insert(0, trimmed.to_string());
        self.me_too_report_ids.truncate(MAX_INTERACTION_REPORT_IDS);
    }

    /// Records a report ID that this PC has flagged (deduplicated).
    pub fn record_flagged_report_id(&mut self, report_id: &str) {
        let trimmed = report_id.trim();
        if trimmed.is_empty() {
            return;
        }
        self.flagged_report_ids
            .retain(|existing| existing != trimmed);
        self.flagged_report_ids.insert(0, trimmed.to_string());
        self.flagged_report_ids.truncate(MAX_INTERACTION_REPORT_IDS);
    }
}

static STATE_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Held around a load, change and save of `state.json` that must not interleave with another
/// one in this process (the background file hashing and an install both write the file).
pub fn lock_state_writes() -> MutexGuard<'static, ()> {
    STATE_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Reads `state.json` from `dir`, returning [`LauncherState::default`] if the
/// file is missing, too large, unreadable, invalid UTF-8, invalid JSON, or
/// written for an unexpected schema version.
pub fn load_state(dir: &Path) -> LauncherState {
    let path = dir.join(STATE_FILE_NAME);
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(_) => return LauncherState::default(),
    };
    let metadata = match file.metadata() {
        Ok(metadata) => metadata,
        Err(_) => return LauncherState::default(),
    };
    if !metadata.is_file() || metadata.len() > MAX_STATE_BYTES {
        return LauncherState::default();
    }

    let mut bytes = Vec::new();
    if file
        .take(MAX_STATE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return LauncherState::default();
    }
    if bytes.len() as u64 > MAX_STATE_BYTES {
        return LauncherState::default();
    }

    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return LauncherState::default(),
    };
    let state: LauncherState = match serde_json::from_str(&text) {
        Ok(state) => state,
        Err(_) => return LauncherState::default(),
    };
    if state.schema_version != SCHEMA_VERSION {
        return LauncherState::default();
    }

    state
}

/// Saves `state` atomically to `dir/state.json`, creating `dir` if needed.
pub fn save_state(dir: &Path, state: &LauncherState) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|error| format!("Could not create the settings folder: {error}"))?;

    let mut json = serde_json::to_string_pretty(state)
        .map_err(|error| format!("Could not prepare settings to save: {error}"))?;
    json.push('\n');

    let temp_path = dir.join(STATE_TEMP_FILE_NAME);
    let final_path = dir.join(STATE_FILE_NAME);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(json.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not write the settings file: {error}"));
    }

    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not save the settings file: {error}"));
    }

    Ok(())
}

/// Removes `dir/state.json` if it exists; succeeds when the file is already absent.
pub fn remove_state(dir: &Path) -> Result<(), String> {
    let path = dir.join(STATE_FILE_NAME);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Could not remove the settings file: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-state-test-{label}-{pid}-{id}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn round_trip_save_and_load() {
        let dir = TempDir::new("roundtrip");
        let mut scanned_mods = BTreeMap::new();
        scanned_mods.insert(
            "legacy05.module3-active-26369083".to_string(),
            ScannedModRecord {
                sha256: "08ebc3d1b97383d48f9d09f5b0d74517fbf3bb45b3c1483dafbef0f6bcd7b93e"
                    .to_string(),
                size_bytes: 826_446_301,
                modified_secs: 1_797_200_000,
            },
        );
        let mut file_hashes = BTreeMap::new();
        file_hashes.insert(
            "legacy05.module3-active-26369083.wotwmod".to_string(),
            FileHashRecord {
                sha256: "08ebc3d1b97383d48f9d09f5b0d74517fbf3bb45b3c1483dafbef0f6bcd7b93e"
                    .to_string(),
                size_bytes: 5 * 1024 * 1024 * 1024,
                modified_secs: 1_797_200_000,
            },
        );
        let mut auto_update_overrides = BTreeMap::new();
        auto_update_overrides.insert("legacy05.module3-active-26369083".to_string(), true);
        auto_update_overrides.insert("community.sound-pack".to_string(), false);
        let mut keep_enabled_after_update = BTreeMap::new();
        keep_enabled_after_update.insert(
            "legacy05.module3-active-26369083".to_string(),
            "2.2.2".to_string(),
        );
        let saved = LauncherState {
            schema_version: 1,
            terms_accepted_version: CURRENT_TERMS_VERSION,
            crash_reports: true,
            game_folder: Some(r"C:\Games\Red Horizon".to_string()),
            manual_build: Some(27_174_492),
            favourites: vec![
                "legacy05.module3-active-26369083".to_string(),
                "community.sound-pack".to_string(),
            ],
            last_seen_catalogue_number: Some(42),
            defender_prompted: true,
            defender_scan_enabled: false,
            scanned_mods,
            file_hashes,
            installed_packs: vec!["community.big-pack".to_string()],
            never_install_hashes: vec![
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            ],
            auto_update_enabled: true,
            auto_update_overrides,
            save_version_warning: true,
            keep_enabled_after_update,
            my_report_ids: vec!["rep-1".to_string(), "rep-2".to_string()],
            me_too_report_ids: vec!["rep-3".to_string()],
            flagged_report_ids: vec!["rep-4".to_string()],
            start_page: "browse".to_string(),
            glass_enabled: false,
            cache_auto_clean: true,
            video_in_app: true,
            ui_scale: "125".to_string(),
            theme: "light".to_string(),
            intent: Some("creating".to_string()),
            previous_mod_hashes: BTreeMap::new(),
            installed_tools: BTreeMap::new(),
            installed_overlays: BTreeMap::new(),
            wine_data_dir: Some("/home/a/pfx/drive_c/users/steamuser".to_string()),
            auto_download_launcher_updates: false,
            skipped_update_version: Some("0.3.0".to_string()),
            minimize_on_play: true,
            usage_counts: false,
            metrics_features_day: Some("2026-12-24".to_string()),
            metrics_features: vec!["play".to_string()],
            metrics_token_day: Some("2026-12-24".to_string()),
            metrics_daily_token: Some("0123456789abcdef0123456789abcdef".to_string()),
            account_prompt_dismissed: true,
            kept_versions: vec![crate::versions::KeptVersion {
                id: "v-1".to_string(),
                folder: "D:\\Old".to_string(),
                build: Some(27_655_002),
                name: None,
                size_bytes: 5,
                kept_at: "2026-12-26T00:00:00Z".to_string(),
                copied: true,
            }],
            play_target: Some("v-1".to_string()),
            unfinished_version_copy: None,
        };

        save_state(dir.path(), &saved).expect("save_state should succeed");
        let loaded = load_state(dir.path());
        assert_eq!(loaded, saved);
        assert!(!dir.path().join(STATE_TEMP_FILE_NAME).exists());
    }

    #[test]
    fn launcher_update_preferences_default_for_old_state_files_and_round_trip() {
        let dir = TempDir::new("launcher-update-prefs");
        let old_json = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 2 }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");

        let loaded = load_state(dir.path());
        assert!(loaded.auto_download_launcher_updates);
        assert_eq!(loaded.skipped_update_version, None);
        assert!(LauncherState::default().auto_download_launcher_updates);
        assert_eq!(LauncherState::default().skipped_update_version, None);

        let updated = LauncherState {
            auto_download_launcher_updates: false,
            skipped_update_version: Some("0.4.0".to_string()),
            ..loaded
        };
        save_state(dir.path(), &updated).expect("save updated state");
        let reloaded = load_state(dir.path());
        assert!(!reloaded.auto_download_launcher_updates);
        assert_eq!(reloaded.skipped_update_version.as_deref(), Some("0.4.0"));

        let cleared = LauncherState {
            auto_download_launcher_updates: true,
            skipped_update_version: None,
            ..reloaded
        };
        save_state(dir.path(), &cleared).expect("save cleared state");
        let reloaded_again = load_state(dir.path());
        assert!(reloaded_again.auto_download_launcher_updates);
        assert_eq!(reloaded_again.skipped_update_version, None);
    }

    #[test]
    fn the_video_setting_is_on_unless_a_state_file_says_off_and_survives_a_round_trip() {
        let dir = TempDir::new("video-in-app");
        // A file written before the setting existed has no field: that reads as on.
        let old_json =
            r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1, "glassEnabled": false }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");
        let loaded = load_state(dir.path());
        assert!(loaded.video_in_app);
        assert!(!loaded.glass_enabled);
        assert!(LauncherState::default().video_in_app);

        // An explicit choice is kept, either way, through a save and a load.
        let off = LauncherState {
            video_in_app: false,
            ..loaded
        };
        save_state(dir.path(), &off).expect("save_state should succeed");
        assert!(!load_state(dir.path()).video_in_app);
        let explicit_off =
            r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1, "videoInApp": false }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), explicit_off).expect("write state");
        assert!(!load_state(dir.path()).video_in_app);
        let explicit_on =
            r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1, "videoInApp": true }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), explicit_on).expect("write state");
        assert!(load_state(dir.path()).video_in_app);
    }

    #[test]
    fn the_interface_size_is_auto_unless_a_state_file_says_otherwise() {
        let dir = TempDir::new("ui-scale");
        let old_json = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1 }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");
        assert_eq!(load_state(dir.path()).ui_scale, "auto");
        assert_eq!(LauncherState::default().ui_scale, "auto");
        let chosen = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1, "uiScale": "150" }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), chosen).expect("write state");
        assert_eq!(load_state(dir.path()).ui_scale, "150");
    }

    #[test]
    fn theme_and_intent_default_for_old_state_files_and_round_trip() {
        let dir = TempDir::new("theme-intent");
        let old_json = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1, "gameFolder": "C:\\Games\\Red Horizon" }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");
        let loaded = load_state(dir.path());
        assert_eq!(loaded.theme, "dark");
        assert_eq!(loaded.intent, None);
        assert_eq!(loaded.terms_accepted_version, 1);
        assert_eq!(loaded.game_folder.as_deref(), Some(r"C:\Games\Red Horizon"));
        assert!(loaded.terms_accepted_version < CURRENT_TERMS_VERSION);

        let updated = LauncherState {
            theme: "light".to_string(),
            intent: Some("research".to_string()),
            ..loaded
        };
        save_state(dir.path(), &updated).expect("save updated state");
        let reloaded = load_state(dir.path());
        assert_eq!(reloaded.theme, "light");
        assert_eq!(reloaded.intent.as_deref(), Some("research"));
    }

    #[test]
    fn the_wine_data_folder_is_absent_from_old_files_and_round_trips() {
        let dir = TempDir::new("wine-data-dir");
        let old_json = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1 }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");
        assert_eq!(load_state(dir.path()).wine_data_dir, None);

        save_state(dir.path(), &LauncherState::default()).expect("save default");
        let text = fs::read_to_string(dir.path().join(STATE_FILE_NAME)).expect("read state");
        assert!(!text.contains("wineDataDir"));

        let chosen =
            r#"{ "schemaVersion": 1, "wineDataDir": "/home/a/pfx/drive_c/users/steamuser" }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), chosen).expect("write state");
        let loaded = load_state(dir.path());
        assert_eq!(
            loaded.wine_data_dir.as_deref(),
            Some("/home/a/pfx/drive_c/users/steamuser")
        );
        save_state(dir.path(), &loaded).expect("save again");
        assert_eq!(load_state(dir.path()), loaded);
    }

    #[test]
    fn an_old_state_file_has_no_file_hashes_and_no_remembered_packs() {
        let dir = TempDir::new("no-hashes");
        let old_json = r#"{ "schemaVersion": 1, "termsAcceptedVersion": 1 }"#;
        fs::write(dir.path().join(STATE_FILE_NAME), old_json).expect("write old state");
        let loaded = load_state(dir.path());
        assert!(loaded.file_hashes.is_empty());
        assert!(loaded.installed_packs.is_empty());
    }

    #[test]
    fn remembering_a_pack_twice_keeps_one_entry_in_order() {
        let mut state = LauncherState::default();
        state.remember_pack("a.pack");
        state.remember_pack("b.pack");
        state.remember_pack("a.pack");
        assert_eq!(state.installed_packs, vec!["a.pack", "b.pack"]);
    }

    #[test]
    fn loads_legacy_plan3_plan4_and_plan5_state_with_plan6_defaults() {
        let dir = TempDir::new("legacy-plan3");
        let legacy_plan3_json = r#"{
  "schemaVersion": 1,
  "termsAcceptedVersion": 1,
  "crashReports": true,
  "gameFolder": "C:\\Games\\Red Horizon",
  "manualBuild": 27174492
}"#;
        fs::write(dir.path().join(STATE_FILE_NAME), legacy_plan3_json).expect("write legacy state");

        let loaded = load_state(dir.path());
        assert_eq!(loaded.schema_version, 1);
        assert_eq!(loaded.terms_accepted_version, 1);
        assert!(loaded.crash_reports);
        assert_eq!(loaded.game_folder.as_deref(), Some(r"C:\Games\Red Horizon"));
        assert_eq!(loaded.manual_build, Some(27_174_492));
        assert!(loaded.favourites.is_empty());
        assert_eq!(loaded.last_seen_catalogue_number, None);
        assert!(!loaded.defender_prompted);
        assert!(loaded.defender_scan_enabled);
        assert!(loaded.scanned_mods.is_empty());
        assert!(loaded.never_install_hashes.is_empty());
        assert!(!loaded.auto_update_enabled);
        assert!(loaded.auto_update_overrides.is_empty());
        assert!(!loaded.save_version_warning);
        assert!(loaded.keep_enabled_after_update.is_empty());

        let legacy_plan4_json = r#"{
  "schemaVersion": 1,
  "termsAcceptedVersion": 1,
  "crashReports": false,
  "gameFolder": "C:\\Games\\Red Horizon",
  "manualBuild": null,
  "favourites": ["legacy05.module3-active-26369083"],
  "lastSeenCatalogueNumber": 7
}"#;
        fs::write(dir.path().join(STATE_FILE_NAME), legacy_plan4_json).expect("write plan4 state");

        let loaded_plan4 = load_state(dir.path());
        assert_eq!(
            loaded_plan4.favourites,
            vec!["legacy05.module3-active-26369083"]
        );
        assert_eq!(loaded_plan4.last_seen_catalogue_number, Some(7));
        assert!(!loaded_plan4.defender_prompted);
        assert!(loaded_plan4.defender_scan_enabled);
        assert!(loaded_plan4.scanned_mods.is_empty());
        assert!(loaded_plan4.never_install_hashes.is_empty());
        assert!(!loaded_plan4.auto_update_enabled);
        assert!(loaded_plan4.auto_update_overrides.is_empty());
        assert!(!loaded_plan4.save_version_warning);
        assert!(loaded_plan4.keep_enabled_after_update.is_empty());

        let legacy_plan5_json = r#"{
  "schemaVersion": 1,
  "termsAcceptedVersion": 1,
  "crashReports": false,
  "gameFolder": "C:\\Games\\Red Horizon",
  "manualBuild": 27174492,
  "favourites": ["legacy05.module3-active-26369083"],
  "lastSeenCatalogueNumber": 12,
  "defenderPrompted": true,
  "defenderScanEnabled": true,
  "scannedMods": {
    "legacy05.module3-active-26369083": {
      "sha256": "08ebc3d1b97383d48f9d09f5b0d74517fbf3bb45b3c1483dafbef0f6bcd7b93e",
      "sizeBytes": 12345,
      "modifiedSecs": 1797200000
    }
  },
  "neverInstallHashes": []
}"#;
        fs::write(dir.path().join(STATE_FILE_NAME), legacy_plan5_json).expect("write plan5 state");

        let loaded_plan5 = load_state(dir.path());
        assert!(loaded_plan5.defender_prompted);
        assert!(loaded_plan5.defender_scan_enabled);
        assert_eq!(loaded_plan5.scanned_mods.len(), 1);
        assert!(!loaded_plan5.auto_update_enabled);
        assert!(loaded_plan5.auto_update_overrides.is_empty());
        assert!(!loaded_plan5.save_version_warning);
        assert!(loaded_plan5.keep_enabled_after_update.is_empty());
        assert!(loaded_plan5.my_report_ids.is_empty());
        assert!(loaded_plan5.me_too_report_ids.is_empty());
        assert!(loaded_plan5.flagged_report_ids.is_empty());
    }

    #[test]
    fn report_id_tracking_deduplicates_and_caps_at_100() {
        let mut state = LauncherState::default();
        for i in 0..120 {
            state.record_my_report_id(&format!("report-{i}"));
        }
        assert_eq!(state.my_report_ids.len(), MAX_TRACKED_REPORT_IDS);
        assert_eq!(state.my_report_ids[0], "report-119");
        assert_eq!(state.my_report_ids[99], "report-20");

        // Recording an existing ID moves it to the front without growing the list.
        state.record_my_report_id("report-50");
        assert_eq!(state.my_report_ids.len(), MAX_TRACKED_REPORT_IDS);
        assert_eq!(state.my_report_ids[0], "report-50");
        assert_eq!(
            state
                .my_report_ids
                .iter()
                .filter(|id| id.as_str() == "report-50")
                .count(),
            1
        );

        state.record_me_too_report_id("rep-a");
        state.record_me_too_report_id("rep-a");
        assert_eq!(state.me_too_report_ids, vec!["rep-a"]);

        state.record_flagged_report_id("rep-b");
        state.record_flagged_report_id("rep-b");
        assert_eq!(state.flagged_report_ids, vec!["rep-b"]);
    }

    #[test]
    fn overwrite_existing_file_atomically() {
        let dir = TempDir::new("overwrite");
        let first = LauncherState {
            terms_accepted_version: 1,
            crash_reports: false,
            game_folder: Some(r"C:\Old\Path".to_string()),
            manual_build: Some(27_170_000),
            ..LauncherState::default()
        };
        let second = LauncherState {
            terms_accepted_version: 1,
            crash_reports: true,
            game_folder: Some(r"C:\New\Path".to_string()),
            manual_build: None,
            ..LauncherState::default()
        };

        save_state(dir.path(), &first).expect("first save");
        save_state(dir.path(), &second).expect("overwrite save");

        assert_eq!(load_state(dir.path()), second);
        assert!(!dir.path().join(STATE_TEMP_FILE_NAME).exists());
    }

    #[test]
    fn missing_file_returns_default() {
        let dir = TempDir::new("missing");
        assert_eq!(load_state(dir.path()), LauncherState::default());
    }

    #[test]
    fn corrupt_or_unexpected_state_returns_default() {
        let dir = TempDir::new("corrupt");

        fs::write(dir.path().join(STATE_FILE_NAME), "{not valid json").expect("write corrupt");
        assert_eq!(load_state(dir.path()), LauncherState::default());

        fs::write(
            dir.path().join(STATE_FILE_NAME),
            r#"{"schemaVersion":99,"termsAcceptedVersion":1,"crashReports":true}"#,
        )
        .expect("write future schema");
        assert_eq!(load_state(dir.path()), LauncherState::default());

        fs::write(dir.path().join(STATE_FILE_NAME), [0xff, 0xfe, 0x00]).expect("write bad utf8");
        assert_eq!(load_state(dir.path()), LauncherState::default());
    }

    #[test]
    fn remove_state_deletes_and_handles_missing() {
        let dir = TempDir::new("remove");
        remove_state(dir.path()).expect("removing non-existent state is ok");

        let saved = LauncherState {
            terms_accepted_version: 1,
            ..LauncherState::default()
        };
        save_state(dir.path(), &saved).expect("save before remove");
        assert!(dir.path().join(STATE_FILE_NAME).is_file());

        remove_state(dir.path()).expect("remove existing state");
        assert!(!dir.path().join(STATE_FILE_NAME).exists());
        assert_eq!(load_state(dir.path()), LauncherState::default());
    }
}
