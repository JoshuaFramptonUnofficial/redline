//! Local launcher state saved in `%APPDATA%\Redline\state.json`.
//!
//! Writes go through a sibling temp file that is flushed, synced, and renamed
//! over `state.json` so a crash or power cut mid-save never leaves a half-written
//! file behind. A missing, oversized, unreadable, or corrupt file falls back to
//! [`LauncherState::default`] without panicking.

use serde::Deserialize;
use serde::Serialize;
use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;

/// The version of the terms text bundled in this launcher.
pub const CURRENT_TERMS_VERSION: u32 = 1;

/// Name of the JSON file inside Redline's local config directory.
pub const STATE_FILE_NAME: &str = "state.json";

/// Sibling temp file used for atomic replacement of [`STATE_FILE_NAME`].
const STATE_TEMP_FILE_NAME: &str = "state.json.tmp";

/// Current schema version accepted by [`load_state`].
const SCHEMA_VERSION: u32 = 1;

/// Upper limit on `state.json` size so a corrupt or hostile file cannot exhaust memory.
const MAX_STATE_BYTES: u64 = 1024 * 1024;

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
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
        }
    }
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
        };

        save_state(dir.path(), &saved).expect("save_state should succeed");
        let loaded = load_state(dir.path());
        assert_eq!(loaded, saved);
        assert!(!dir.path().join(STATE_TEMP_FILE_NAME).exists());
    }

    #[test]
    fn loads_legacy_plan3_state_without_favourites_or_catalogue_number() {
        let dir = TempDir::new("legacy-plan3");
        let legacy_json = r#"{
  "schemaVersion": 1,
  "termsAcceptedVersion": 1,
  "crashReports": true,
  "gameFolder": "C:\\Games\\Red Horizon",
  "manualBuild": 27174492
}"#;
        fs::write(dir.path().join(STATE_FILE_NAME), legacy_json).expect("write legacy state");

        let loaded = load_state(dir.path());
        assert_eq!(loaded.schema_version, 1);
        assert_eq!(loaded.terms_accepted_version, 1);
        assert!(loaded.crash_reports);
        assert_eq!(loaded.game_folder.as_deref(), Some(r"C:\Games\Red Horizon"));
        assert_eq!(loaded.manual_build, Some(27_174_492));
        assert!(loaded.favourites.is_empty());
        assert_eq!(loaded.last_seen_catalogue_number, None);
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
