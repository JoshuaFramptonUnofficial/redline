//! Exact reader, slot router, and atomic writer for the game's
//! `WotWMods\profile.json`.
//!
//! Mirrors `GameInstall.cs` from the official Mod SDK (`formatVersion == 1`,
//! exact slot routing and `ExclusiveProfiles` exclusion, ordinal byte sorting,
//! 4-space pretty JSON, and `.tmp` + `ReplaceFileW` leaving `profile.json.bak`).

use std::ffi::OsString;
use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;
use serde::Serialize;

use super::scanner::ModManifest;
use super::scanner::ensure_not_reparse_point;

/// Player-facing error when `profile.json` has an unknown or invalid shape.
pub const UNKNOWN_PROFILE_ERROR: &str = "The game's mod profile has a format Redline doesn't know. Change mods in the game's Mods menu instead.";

const PROFILE_FORMAT_VERSION: u32 = 1;
const MAX_PROFILE_BYTES: u64 = 1024 * 1024;

/// SDK 1.5.0 local slots (only change this player's game; excluded from multiplayer check).
const LOCAL_SLOTS: &[&str] = &["sound", "skin", "translation", "theme"];

/// SDK 1.5.0 exclusive `(slot, contentProfileId)` pairs where only one mod may be enabled.
const EXCLUSIVE_PROFILES: &[&str] = &[
    "translation/string-table.v1",
    "theme/ui-theme.v1",
    "rules/game-rules.v1",
    "skin/character-skin.v1",
    "skin/alien-skin.v1",
];

/// Exact shape of `WotWMods\profile.json` (`formatVersion == 1`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModProfile {
    pub format_version: u32,
    #[serde(default)]
    pub enabled_tripod_mod_id: String,
    #[serde(default)]
    pub enabled_creature_mod_ids: Vec<String>,
    #[serde(default)]
    pub enabled_content_mod_ids: Vec<String>,
    #[serde(default)]
    pub enabled_local_mod_ids: Vec<String>,
}

impl Default for ModProfile {
    fn default() -> Self {
        Self {
            format_version: PROFILE_FORMAT_VERSION,
            enabled_tripod_mod_id: String::new(),
            enabled_creature_mod_ids: Vec::new(),
            enabled_content_mod_ids: Vec::new(),
            enabled_local_mod_ids: Vec::new(),
        }
    }
}

impl ModProfile {
    /// Returns `true` if `mod_id` is enabled in any slot of this profile.
    pub fn is_enabled(&self, mod_id: &str) -> bool {
        self.enabled_tripod_mod_id == mod_id
            || self.enabled_creature_mod_ids.iter().any(|id| id == mod_id)
            || self.enabled_content_mod_ids.iter().any(|id| id == mod_id)
            || self.enabled_local_mod_ids.iter().any(|id| id == mod_id)
    }
}

/// Reads `profile.json` from `profile_path`.
///
/// - If missing, returns [`ModProfile::default`].
/// - Refuses symlinks and NTFS junctions on the parent folder or profile file.
/// - If `formatVersion != 1`, an unknown field exists, or JSON is invalid,
///   returns [`UNKNOWN_PROFILE_ERROR`] without touching the file.
pub fn read_profile(profile_path: &Path) -> Result<ModProfile, String> {
    if let Some(parent) = profile_path.parent() {
        ensure_not_reparse_point(parent)?;
    }
    ensure_not_reparse_point(profile_path)?;

    let file = match fs::File::open(profile_path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ModProfile::default());
        }
        Err(error) => {
            return Err(format!("Could not read the game's mod profile: {error}"));
        }
    };

    let metadata = file
        .metadata()
        .map_err(|error| format!("Could not inspect the game's mod profile: {error}"))?;
    if !metadata.is_file() || metadata.len() > MAX_PROFILE_BYTES {
        return Err(UNKNOWN_PROFILE_ERROR.to_string());
    }

    let mut bytes = Vec::new();
    file.take(MAX_PROFILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read the game's mod profile: {error}"))?;
    if bytes.len() as u64 > MAX_PROFILE_BYTES {
        return Err(UNKNOWN_PROFILE_ERROR.to_string());
    }

    let text = String::from_utf8(bytes).map_err(|_| UNKNOWN_PROFILE_ERROR.to_string())?;
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let profile: ModProfile =
        serde_json::from_str(trimmed).map_err(|_| UNKNOWN_PROFILE_ERROR.to_string())?;
    if profile.format_version != PROFILE_FORMAT_VERSION {
        return Err(UNKNOWN_PROFILE_ERROR.to_string());
    }

    Ok(profile)
}

/// Applies an enable/disable change to `profile` using the exact slot routing,
/// exclusive-profile rules, and ordinal sorting of `GameInstall.cs`.
pub fn apply_set_enabled(
    profile: &mut ModProfile,
    target: &ModManifest,
    enabled: bool,
    all_installed: &[ModManifest],
) {
    profile
        .enabled_creature_mod_ids
        .retain(|id| id != &target.id);
    profile
        .enabled_content_mod_ids
        .retain(|id| id != &target.id);
    profile.enabled_local_mod_ids.retain(|id| id != &target.id);
    if profile.enabled_tripod_mod_id == target.id {
        profile.enabled_tripod_mod_id.clear();
    }

    if enabled {
        let is_local = target.format_version >= 4 && LOCAL_SLOTS.contains(&target.slot.as_str());
        if target.slot == "creature" {
            profile.enabled_creature_mod_ids.push(target.id.clone());
        } else if is_local {
            profile.enabled_local_mod_ids.push(target.id.clone());
        } else if target.format_version >= 4 {
            profile.enabled_content_mod_ids.push(target.id.clone());
        } else {
            profile.enabled_tripod_mod_id = target.id.clone();
        }

        if target.format_version >= 4 {
            let slot_profile = format!("{}/{}", target.slot, target.content_profile_id);
            if EXCLUSIVE_PROFILES.contains(&slot_profile.as_str()) {
                for other in all_installed {
                    if other.id != target.id
                        && other.slot == target.slot
                        && other.content_profile_id == target.content_profile_id
                    {
                        profile.enabled_content_mod_ids.retain(|id| id != &other.id);
                        profile.enabled_local_mod_ids.retain(|id| id != &other.id);
                    }
                }
            }
        }
    }

    sort_and_dedup(&mut profile.enabled_creature_mod_ids);
    sort_and_dedup(&mut profile.enabled_content_mod_ids);
    sort_and_dedup(&mut profile.enabled_local_mod_ids);
}

/// Removes `mod_id` from every slot in `profile` and keeps all lists sorted.
pub fn apply_disable_id(profile: &mut ModProfile, mod_id: &str) {
    profile.enabled_creature_mod_ids.retain(|id| id != mod_id);
    profile.enabled_content_mod_ids.retain(|id| id != mod_id);
    profile.enabled_local_mod_ids.retain(|id| id != mod_id);
    if profile.enabled_tripod_mod_id == mod_id {
        profile.enabled_tripod_mod_id.clear();
    }
    sort_and_dedup(&mut profile.enabled_creature_mod_ids);
    sort_and_dedup(&mut profile.enabled_content_mod_ids);
    sort_and_dedup(&mut profile.enabled_local_mod_ids);
}

fn sort_and_dedup(ids: &mut Vec<String>) {
    ids.sort();
    ids.dedup();
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = OsString::from(path.as_os_str());
    os.push(suffix);
    PathBuf::from(os)
}

/// Atomically writes `profile` as 4-space pretty JSON to `profile_path`.
///
/// Writes to `profile.json.tmp`, flushes and syncs, then uses Win32
/// `ReplaceFileW` (creating `profile.json.bak`) when `profile.json` already
/// exists, or `fs::rename` when creating it for the first time.
pub fn write_profile(profile_path: &Path, profile: &ModProfile) -> Result<(), String> {
    let parent = profile_path
        .parent()
        .ok_or_else(|| "Invalid mod profile path.".to_string())?;
    ensure_not_reparse_point(parent)?;
    ensure_not_reparse_point(profile_path)?;

    let temp_path = append_suffix(profile_path, ".tmp");
    let backup_path = append_suffix(profile_path, ".bak");
    ensure_not_reparse_point(&temp_path)?;
    ensure_not_reparse_point(&backup_path)?;

    fs::create_dir_all(parent)
        .map_err(|error| format!("Could not create WotWMods folder: {error}"))?;
    ensure_not_reparse_point(parent)?;

    let mut json_bytes = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b"    ");
    let mut serializer = serde_json::Serializer::with_formatter(&mut json_bytes, formatter);
    profile
        .serialize(&mut serializer)
        .map_err(|error| format!("Could not prepare mod profile to save: {error}"))?;
    json_bytes.push(b'\n');

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(&json_bytes)?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not write mod profile: {error}"));
    }

    if profile_path.exists() {
        if let Err(error) = replace_with_backup(profile_path, &temp_path, &backup_path) {
            let _ = fs::remove_file(&temp_path);
            return Err(format!("Could not update mod profile: {error}"));
        }
    } else if let Err(error) = fs::rename(&temp_path, profile_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not save mod profile: {error}"));
    }

    Ok(())
}

#[cfg(windows)]
fn replace_with_backup(replaced: &Path, replacement: &Path, backup: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Storage::FileSystem::REPLACEFILE_WRITE_THROUGH;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;

    fn to_wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let replaced_w = to_wide(replaced);
    let replacement_w = to_wide(replacement);
    let backup_w = to_wide(backup);

    let ok = unsafe {
        ReplaceFileW(
            replaced_w.as_ptr(),
            replacement_w.as_ptr(),
            backup_w.as_ptr(),
            REPLACEFILE_WRITE_THROUGH,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_with_backup(replaced: &Path, replacement: &Path, backup: &Path) -> std::io::Result<()> {
    let _ = fs::copy(replaced, backup);
    fs::rename(replacement, replaced)
}
