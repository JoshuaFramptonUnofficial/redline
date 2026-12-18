//! Game folder validation, Steam vs manual detection, default Steam paths,
//! and known-build ordering.

pub mod linux_layout;
pub mod steam;

use serde::Deserialize;
use serde::Serialize;
use std::path::Path;
use std::path::PathBuf;

/// Executable that must exist directly inside a valid game folder.
pub const GAME_EXE_NAME: &str = "War of the Worlds.exe";

/// Message returned when a chosen folder does not hold the game executable.
pub const INVALID_FOLDER_MESSAGE: &str = "This folder doesn't hold the game.";

/// Standard Steam `common` folder used as the picker's starting directory if present.
pub const DEFAULT_STEAM_COMMON: &str = r"C:\Program Files (x86)\Steam\steamapps\common";

/// Single standard Steam install path checked when suggesting a folder on first run.
pub const DEFAULT_STEAM_GAME_DIR: &str =
    r"C:\Program Files (x86)\Steam\steamapps\common\The War of the Worlds Red Horizon";

/// How Redline determined the game's installed build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GameSource {
    Steam,
    Manual,
}

/// Summary of a validated game folder handed back to the interface.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InspectedGameFolder {
    pub folder_display: String,
    pub source: GameSource,
    pub build: Option<u64>,
    pub update_waiting: bool,
}

/// Validates `folder` as a game install and reads its Steam build if present.
///
/// A folder is accepted only when [`GAME_EXE_NAME`] exists as a regular file
/// directly inside it; otherwise returns [`INVALID_FOLDER_MESSAGE`].
pub fn inspect_game_folder(folder: &Path) -> Result<InspectedGameFolder, String> {
    if !folder.join(GAME_EXE_NAME).is_file() {
        return Err(INVALID_FOLDER_MESSAGE.to_string());
    }

    let folder_display = folder.to_string_lossy().into_owned();
    match steam::read_steam_manifest_for_folder(folder) {
        Some(info) => Ok(InspectedGameFolder {
            folder_display,
            source: GameSource::Steam,
            build: Some(info.build_id),
            update_waiting: info.update_waiting,
        }),
        None => Ok(InspectedGameFolder {
            folder_display,
            source: GameSource::Manual,
            build: None,
            update_waiting: false,
        }),
    }
}

/// Starting directory for the native folder picker.
///
/// Uses [`DEFAULT_STEAM_COMMON`] when it exists on disk, otherwise `C:\`.
/// Never scans Steam libraries or reads `libraryfolders.vdf`. On Linux it comes from
/// [`linux_layout::picker_start_dir`] instead.
pub fn picker_start_directory() -> PathBuf {
    if !cfg!(windows) {
        return match crate::platform::home_dir() {
            Some(home) => linux_layout::picker_start_dir(&home),
            None => PathBuf::from("/"),
        };
    }
    let common = PathBuf::from(DEFAULT_STEAM_COMMON);
    if common.is_dir() {
        common
    } else {
        PathBuf::from(r"C:\")
    }
}

/// Checks only the single standard Steam folder [`DEFAULT_STEAM_GAME_DIR`].
///
/// Returns `Some((path, inspected))` when the default Steam install is present
/// and valid, or `None` otherwise. Never scans other drives or Steam libraries. On Linux it
/// returns the game [`linux_layout::find_game_under_home`] finds through Steam instead.
pub fn suggested_default_game_folder() -> Option<(PathBuf, InspectedGameFolder)> {
    if !cfg!(windows) {
        let found = linux_layout::find_game_under_home(&crate::platform::home_dir()?)?;
        let inspected = inspect_game_folder(&found.folder).ok()?;
        return Some((found.folder, inspected));
    }
    let path = PathBuf::from(DEFAULT_STEAM_GAME_DIR);
    inspect_game_folder(&path)
        .ok()
        .map(|inspected| (path, inspected))
}

/// Returns a copy of `builds` sorted newest first (`date` descending, then
/// `build` number descending).
pub fn sort_known_builds(
    builds: &[crate::catalogue::GameBuild],
) -> Vec<crate::catalogue::GameBuild> {
    let mut sorted: Vec<crate::catalogue::GameBuild> = builds
        .iter()
        .map(|entry| crate::catalogue::GameBuild {
            build: entry.build,
            date: entry.date.clone(),
            label: entry.label.clone(),
        })
        .collect();
    sorted.sort_by(|a, b| b.date.cmp(&a.date).then_with(|| b.build.cmp(&a.build)));
    sorted
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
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
            let path = std::env::temp_dir().join(format!("redline-game-test-{label}-{pid}-{id}"));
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
    fn valid_folder_with_steam_manifest_returns_steam_source() {
        let root = TempDir::new("steam");
        let steamapps = root.path().join("steamapps");
        let game_dir = steamapps
            .join("common")
            .join("The War of the Worlds Red Horizon");
        fs::create_dir_all(&game_dir).expect("create game dir");
        fs::write(game_dir.join(GAME_EXE_NAME), b"stub").expect("write exe");
        fs::write(
            steamapps.join(steam::MANIFEST_FILE_NAME),
            r#""AppState"
{
	"appid"		"5266200"
	"StateFlags"		"4"
	"installdir"		"The War of the Worlds Red Horizon"
	"buildid"		"27174492"
	"BytesToDownload"		"87335728"
	"BytesDownloaded"		"87335728"
	"TargetBuildID"		"27174492"
}
"#,
        )
        .expect("write manifest");

        let inspected = inspect_game_folder(&game_dir).expect("folder should validate");
        assert_eq!(inspected.folder_display, game_dir.to_string_lossy());
        assert_eq!(inspected.source, GameSource::Steam);
        assert_eq!(inspected.build, Some(27_174_492));
        assert!(!inspected.update_waiting);
    }

    #[test]
    fn valid_folder_without_steam_manifest_returns_manual_source() {
        let root = TempDir::new("manual");
        let game_dir = root.path().join("GameCopy");
        fs::create_dir_all(&game_dir).expect("create game dir");
        fs::write(game_dir.join(GAME_EXE_NAME), b"stub").expect("write exe");

        let inspected = inspect_game_folder(&game_dir).expect("folder should validate");
        assert_eq!(inspected.folder_display, game_dir.to_string_lossy());
        assert_eq!(inspected.source, GameSource::Manual);
        assert_eq!(inspected.build, None);
        assert!(!inspected.update_waiting);
    }

    #[test]
    fn folder_missing_exe_returns_exact_invalid_message() {
        let root = TempDir::new("missing-exe");
        let err = inspect_game_folder(root.path()).expect_err("should fail without exe");
        assert_eq!(err, INVALID_FOLDER_MESSAGE);
    }

    #[test]
    fn directory_named_like_exe_is_rejected() {
        let root = TempDir::new("dir-as-exe");
        fs::create_dir_all(root.path().join(GAME_EXE_NAME)).expect("create directory named exe");

        let err = inspect_game_folder(root.path()).expect_err("directory named exe must fail");
        assert_eq!(err, INVALID_FOLDER_MESSAGE);
    }

    #[test]
    fn sort_known_builds_orders_newest_date_then_highest_build() {
        let builds = vec![
            crate::catalogue::GameBuild {
                build: 27_170_000,
                date: "2026-10-01".to_string(),
                label: Some("Older".to_string()),
            },
            crate::catalogue::GameBuild {
                build: 27_174_492,
                date: "2026-11-15".to_string(),
                label: None,
            },
            crate::catalogue::GameBuild {
                build: 27_174_999,
                date: "2026-11-15".to_string(),
                label: Some("Same day hotfix".to_string()),
            },
            crate::catalogue::GameBuild {
                build: 27_180_000,
                date: "2026-12-10".to_string(),
                label: Some("Current".to_string()),
            },
        ];

        let sorted = sort_known_builds(&builds);
        let ordered_ids: Vec<u64> = sorted.iter().map(|entry| entry.build).collect();
        assert_eq!(
            ordered_ids,
            vec![27_180_000, 27_174_999, 27_174_492, 27_170_000]
        );
    }
}
