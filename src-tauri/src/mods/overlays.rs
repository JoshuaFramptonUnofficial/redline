//! Manifest-tracked game-folder overlays (PLAN-11 D6).
//!
//! Overlays (such as MelonLoader, Slythixx's MelonLoader `.dll` mods, ReShade,
//! and Bird's Eye View) unpack their owned payload copy into
//! `%LOCALAPPDATA%\Redline\Overlays\<listingId>\payload\` alongside a
//! `manifest.json` and pre-existing file `backup\`.
//!
//! Enabling an overlay checks for conflicts against every other enabled overlay,
//! backs up any pre-existing unmanaged file before overwriting, and tracks every
//! directory it creates so disabling restores original files and prunes empty
//! created directories without disturbing `UserData\`, `MelonLoader\Logs\`, or
//! other mods in `Mods\`.

use std::collections::HashSet;
use std::fs;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::is_valid_mod_id;
use crate::game;
use crate::reports::current_iso_timestamp;
use crate::state;
use crate::state::InstalledOverlayRecord;

use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::tools::TempDirGuard;
use super::tools::ZipExtractMode;
use super::tools::extract_safe_zip;
use super::tools::is_protected_game_core_path;
use super::tools::next_temp_nonce;
use super::tools::normalize_safe_zip_rel_path;
use super::tools::resolve_local_app_data_dir;

/// Manifest filename inside `%LOCALAPPDATA%\Redline\Overlays\<id>\`.
pub const OVERLAY_MANIFEST_FILE: &str = "manifest.json";

/// Every conflict error starts with this text, so the commands can tell a conflict
/// between two enabled overlays apart from any other failure.
pub const OVERLAY_CONFLICT_PREFIX: &str = "Cannot enable this overlay because ";

/// `true` when `reason` is the error returned for a path claimed by another enabled overlay.
pub fn is_overlay_conflict_error(reason: &str) -> bool {
    reason.starts_with(OVERLAY_CONFLICT_PREFIX)
}

/// One file owned by an installed overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayFileEntry {
    pub rel_path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// On-disk manifest stored at `%LOCALAPPDATA%\Redline\Overlays\<id>\manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayManifest {
    pub id: String,
    pub version: String,
    pub archive_sha256: String,
    pub files: Vec<OverlayFileEntry>,
    #[serde(default)]
    pub backed_up_paths: Vec<String>,
    #[serde(default)]
    pub created_dirs: Vec<String>,
}

/// Outcome of an overlay enable/disable/remove operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayOpOutcome {
    Done,
    GameRunning,
}

/// Returns `%LOCALAPPDATA%\Redline\Overlays`.
pub fn resolve_overlays_root_dir() -> Result<PathBuf, String> {
    Ok(resolve_local_app_data_dir()?
        .join("Redline")
        .join("Overlays"))
}

/// Validates `listing_id` and returns `<overlays_root>\<listing_id>`.
pub fn overlay_dir_for(overlays_root: &Path, listing_id: &str) -> Result<PathBuf, String> {
    if !is_valid_mod_id(listing_id) {
        return Err("Invalid overlay id.".to_string());
    }
    Ok(overlays_root.join(listing_id))
}

fn manifest_path_for(overlay_dir: &Path) -> PathBuf {
    overlay_dir.join(OVERLAY_MANIFEST_FILE)
}

pub(super) fn payload_dir_for(overlay_dir: &Path) -> PathBuf {
    overlay_dir.join("payload")
}

fn backup_dir_for(overlay_dir: &Path) -> PathBuf {
    overlay_dir.join("backup")
}

pub(super) fn verify_overlay_rel_path(rel_path: &str) -> Result<String, String> {
    let norm = normalize_safe_zip_rel_path(rel_path)?;
    if norm.eq_ignore_ascii_case("mod.json") {
        return Err("Overlay manifest contains forbidden mod.json path.".to_string());
    }
    if is_protected_game_core_path(&norm) {
        return Err(format!(
            "Overlay targets a protected core game path: \"{norm}\"."
        ));
    }
    Ok(norm)
}

pub(super) fn validate_game_dir(game_dir: &Path) -> Result<PathBuf, String> {
    ensure_not_reparse_point(game_dir)?;
    let meta = fs::symlink_metadata(game_dir)
        .map_err(|_| "Set up your game folder before using overlays.".to_string())?;
    if !meta.is_dir() {
        return Err("Saved game folder path is not a directory.".to_string());
    }
    if !game_dir.join(game::GAME_EXE_NAME).is_file() {
        return Err(game::INVALID_FOLDER_MESSAGE.to_string());
    }
    fs::canonicalize(game_dir)
        .map_err(|error| format!("Could not verify the game folder path: {error}"))
}

/// Loads `manifest.json` from `overlay_dir`.
pub fn load_overlay_manifest(overlay_dir: &Path) -> Result<OverlayManifest, String> {
    let path = manifest_path_for(overlay_dir);
    ensure_not_reparse_point(&path)?;
    let text = fs::read_to_string(&path)
        .map_err(|error| format!("Could not read overlay manifest: {error}"))?;
    let manifest: OverlayManifest = serde_json::from_str(&text)
        .map_err(|error| format!("Could not parse overlay manifest: {error}"))?;
    if !is_valid_mod_id(&manifest.id) {
        return Err("Overlay manifest has an invalid id.".to_string());
    }
    for entry in &manifest.files {
        let _ = verify_overlay_rel_path(&entry.rel_path)?;
    }
    Ok(manifest)
}

/// Saves `manifest.json` atomically into `overlay_dir`.
pub fn save_overlay_manifest(overlay_dir: &Path, manifest: &OverlayManifest) -> Result<(), String> {
    ensure_not_reparse_point(overlay_dir)?;
    fs::create_dir_all(overlay_dir)
        .map_err(|error| format!("Could not create overlay folder: {error}"))?;
    let mut json = serde_json::to_string_pretty(manifest)
        .map_err(|error| format!("Could not serialize overlay manifest: {error}"))?;
    json.push('\n');

    let temp_path = overlay_dir.join("manifest.json.tmp");
    let final_path = manifest_path_for(overlay_dir);

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(json.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not write overlay manifest: {error}"));
    }
    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not save overlay manifest: {error}"));
    }
    Ok(())
}

pub(super) fn join_rel_path(root: &Path, rel: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for segment in rel.split('/') {
        out.push(segment);
    }
    out
}

fn copy_file_exact(src: &Path, dst: &Path) -> Result<(), String> {
    ensure_not_reparse_point(src)?;
    ensure_not_reparse_point(dst)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create target folder: {error}"))?;
    }
    fs::copy(src, dst).map_err(|error| format!("Could not copy overlay file: {error}"))?;
    Ok(())
}

fn rollback_partial_enable(
    game_dir: &Path,
    backup_dir: &Path,
    copied_files: &[String],
    backed_up_files: &[String],
    created_dirs: &[String],
) {
    let backed_set: HashSet<&str> = backed_up_files.iter().map(String::as_str).collect();
    for rel in copied_files.iter().rev() {
        let target = join_rel_path(game_dir, rel);
        if !is_reparse_point(&target) {
            let _ = fs::remove_file(&target);
        }
        if backed_set.contains(rel.as_str()) {
            let backup_file = join_rel_path(backup_dir, rel);
            if backup_file.is_file() && !is_reparse_point(&backup_file) {
                let _ = fs::copy(&backup_file, &target);
                let _ = fs::remove_file(&backup_file);
            }
        }
    }
    let mut dirs_sorted = created_dirs.to_vec();
    dirs_sorted.sort_by(|a, b| {
        b.matches('/')
            .count()
            .cmp(&a.matches('/').count())
            .then_with(|| b.len().cmp(&a.len()))
    });
    for rel_dir in dirs_sorted {
        let dir_path = join_rel_path(game_dir, &rel_dir);
        if !is_reparse_point(&dir_path) {
            let _ = fs::remove_dir(&dir_path);
        }
    }
}

/// Unpacks a verified Overlay ZIP into `<overlays_root>\<listing_id>\payload\`,
/// writes `manifest.json`, and updates `state.installed_overlays`.
///
/// If the overlay was already installed and enabled, cleanly disables the old
/// manifest first (restoring any backups), swaps in the new payload, and
/// re-enables automatically (or enables when `enable_after` is true).
#[allow(clippy::too_many_arguments)]
pub fn install_overlay_from_verified_zip(
    overlays_root: &Path,
    game_dir: Option<&Path>,
    state_dir: &Path,
    listing_id: &str,
    version: &str,
    archive_sha256: &str,
    archive_size: u64,
    zip_path: &Path,
    start_file: Option<&str>,
    scanned: bool,
    excluded_defender: bool,
    enable_after: bool,
    game_running: bool,
) -> Result<InstalledOverlayRecord, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    let normalized_start = match start_file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_safe_zip_rel_path(raw)?),
        None => None,
    };

    let existing_state = state::load_state(state_dir);
    let was_enabled = existing_state
        .installed_overlays
        .get(listing_id)
        .is_some_and(|rec| rec.enabled);
    let should_enable = enable_after || was_enabled;

    if (was_enabled || should_enable) && game_running {
        return Err("Close the game before updating or enabling this overlay.".to_string());
    }

    let valid_game_dir = if was_enabled || should_enable {
        let gd = game_dir
            .ok_or_else(|| "Set up your game folder before installing overlays.".to_string())?;
        let _ = validate_game_dir(gd)?;
        Some(gd)
    } else {
        None
    };

    if was_enabled {
        let gd = valid_game_dir.expect("validated game_dir for enabled overlay");
        match disable_overlay_in_dirs(overlays_root, gd, state_dir, listing_id, false)? {
            OverlayOpOutcome::Done => {}
            OverlayOpOutcome::GameRunning => {
                return Err("Close the game before updating this overlay.".to_string());
            }
        }
    }

    ensure_not_reparse_point(overlays_root)?;
    fs::create_dir_all(overlays_root)
        .map_err(|error| format!("Could not create Overlays folder: {error}"))?;
    ensure_not_reparse_point(overlays_root)?;
    ensure_not_reparse_point(&overlay_dir)?;

    let nonce = next_temp_nonce();
    let staging_payload = overlays_root.join(format!(".{listing_id}.payload-staging-{nonce}"));
    let mut staging_guard = TempDirGuard::new(staging_payload);

    let extracted = extract_safe_zip(zip_path, staging_guard.path(), ZipExtractMode::Overlay)?;

    fs::create_dir_all(&overlay_dir)
        .map_err(|error| format!("Could not create overlay storage folder: {error}"))?;
    ensure_not_reparse_point(&overlay_dir)?;

    let payload_dir = payload_dir_for(&overlay_dir);
    let old_payload = overlay_dir.join(format!(".payload-old-{nonce}"));
    let had_old_payload = payload_dir.exists();
    if had_old_payload {
        ensure_not_reparse_point(&payload_dir)?;
        fs::rename(&payload_dir, &old_payload)
            .map_err(|error| format!("Could not replace previous overlay payload: {error}"))?;
    }

    if let Err(error) = fs::rename(staging_guard.path(), &payload_dir) {
        if had_old_payload {
            let _ = fs::rename(&old_payload, &payload_dir);
        }
        return Err(format!("Could not install overlay payload: {error}"));
    }
    staging_guard.disarm();

    if had_old_payload {
        let _ = fs::remove_dir_all(&old_payload);
    }

    let manifest = OverlayManifest {
        id: listing_id.to_string(),
        version: version.to_string(),
        archive_sha256: archive_sha256.to_ascii_lowercase(),
        files: extracted
            .into_iter()
            .map(|entry| OverlayFileEntry {
                rel_path: entry.rel_path,
                sha256: entry.sha256,
                size_bytes: entry.size_bytes,
            })
            .collect(),
        backed_up_paths: Vec::new(),
        created_dirs: Vec::new(),
    };
    save_overlay_manifest(&overlay_dir, &manifest)?;

    let record = InstalledOverlayRecord {
        id: listing_id.to_string(),
        version: version.to_string(),
        sha256: archive_sha256.to_ascii_lowercase(),
        size_bytes: archive_size,
        enabled: false,
        scanned,
        excluded_defender,
        start_file: normalized_start,
        file_count: u32::try_from(manifest.files.len()).unwrap_or(u32::MAX),
        installed_at: current_iso_timestamp(),
    };

    let mut saved = state::load_state(state_dir);
    saved
        .installed_overlays
        .insert(listing_id.to_string(), record.clone());
    state::save_state(state_dir, &saved)?;

    if should_enable {
        let gd = valid_game_dir.expect("validated game_dir for enable_after");
        enable_overlay_in_dirs(overlays_root, gd, state_dir, listing_id, false)?;
        let refreshed = state::load_state(state_dir);
        if let Some(enabled_record) = refreshed.installed_overlays.get(listing_id) {
            return Ok(enabled_record.clone());
        }
    }

    Ok(record)
}

/// Refuses `target_paths` (relative, compared case-insensitively) when another currently
/// enabled overlay's manifest already manages any of them. The error starts with
/// [`OVERLAY_CONFLICT_PREFIX`] so the commands can tell it apart from other failures.
pub(super) fn check_enabled_overlay_conflicts(
    overlays_root: &Path,
    saved: &state::LauncherState,
    listing_id: &str,
    target_paths: &[&str],
) -> Result<(), String> {
    let targets_lower: Vec<(&str, String)> = target_paths
        .iter()
        .map(|path| (*path, path.to_ascii_lowercase()))
        .collect();

    for (other_id, other_rec) in &saved.installed_overlays {
        if other_id == listing_id || !other_rec.enabled {
            continue;
        }
        let other_dir = overlay_dir_for(overlays_root, other_id)?;
        let other_manifest = load_overlay_manifest(&other_dir)?;
        let other_files: HashSet<String> = other_manifest
            .files
            .iter()
            .map(|entry| entry.rel_path.to_ascii_lowercase())
            .collect();
        for (orig_path, lower_path) in &targets_lower {
            if other_files.contains(lower_path) {
                return Err(format!(
                    "{OVERLAY_CONFLICT_PREFIX}\"{other_id}\" already manages \"{orig_path}\". Disable \"{other_id}\" first."
                ));
            }
        }
    }
    Ok(())
}

/// Enables an installed overlay by copying its manifest-tracked payload files
/// into `<game_dir>`, backing up any pre-existing unmanaged files first.
pub fn enable_overlay_in_dirs(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayOpOutcome, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    if game_running {
        return Ok(OverlayOpOutcome::GameRunning);
    }

    let canonical_game = validate_game_dir(game_dir)?;
    let mut saved = state::load_state(state_dir);
    let Some(existing_rec) = saved.installed_overlays.get(listing_id) else {
        return Err("That overlay is not installed.".to_string());
    };
    if existing_rec.enabled {
        return Ok(OverlayOpOutcome::Done);
    }

    let mut manifest = load_overlay_manifest(&overlay_dir)?;
    let payload_dir = payload_dir_for(&overlay_dir);
    let backup_dir = backup_dir_for(&overlay_dir);
    ensure_not_reparse_point(&payload_dir)?;
    ensure_not_reparse_point(&backup_dir)?;

    // Check file-path conflicts against every OTHER currently enabled overlay.
    let target_paths: Vec<&str> = manifest
        .files
        .iter()
        .map(|entry| entry.rel_path.as_str())
        .collect();
    check_enabled_overlay_conflicts(overlays_root, &saved, listing_id, &target_paths)?;

    let mut copied_files: Vec<String> = Vec::new();
    let mut backed_up_paths: Vec<String> = Vec::new();
    let mut created_dirs: Vec<String> = Vec::new();
    let mut created_dirs_set: HashSet<String> = HashSet::new();

    for entry in &manifest.files {
        let rel_path = verify_overlay_rel_path(&entry.rel_path)?;
        let src_path = join_rel_path(&payload_dir, &rel_path);
        if !src_path.is_file() || is_reparse_point(&src_path) {
            rollback_partial_enable(
                game_dir,
                &backup_dir,
                &copied_files,
                &backed_up_paths,
                &created_dirs,
            );
            return Err(format!(
                "Overlay file \"{rel_path}\" is missing from Redline's local cache. Reinstall this overlay."
            ));
        }

        // Create any missing parent directories under <game_dir> and record them.
        let parts: Vec<&str> = rel_path.split('/').collect();
        let mut cur_dir = game_dir.to_path_buf();
        let mut cur_rel = String::new();
        for dir_part in &parts[..parts.len() - 1] {
            if !cur_rel.is_empty() {
                cur_rel.push('/');
            }
            cur_rel.push_str(dir_part);
            cur_dir.push(dir_part);
            if is_reparse_point(&cur_dir) {
                rollback_partial_enable(
                    game_dir,
                    &backup_dir,
                    &copied_files,
                    &backed_up_paths,
                    &created_dirs,
                );
                return Err(format!(
                    "Refused to follow a symlink or junction inside the game folder at \"{cur_rel}\"."
                ));
            }
            if !cur_dir.exists() {
                if let Err(error) = fs::create_dir(&cur_dir) {
                    rollback_partial_enable(
                        game_dir,
                        &backup_dir,
                        &copied_files,
                        &backed_up_paths,
                        &created_dirs,
                    );
                    return Err(format!(
                        "Could not create game folder directory \"{cur_rel}\": {error}"
                    ));
                }
                if created_dirs_set.insert(cur_rel.to_ascii_lowercase()) {
                    created_dirs.push(cur_rel.clone());
                }
            }
        }

        let target_path = join_rel_path(game_dir, &rel_path);
        if is_reparse_point(&target_path) {
            rollback_partial_enable(
                game_dir,
                &backup_dir,
                &copied_files,
                &backed_up_paths,
                &created_dirs,
            );
            return Err(format!(
                "Refused to overwrite a symlink or junction at \"{rel_path}\"."
            ));
        }

        // Verify target parent stays inside canonical game folder.
        let canonical_parent = match target_path.parent().map(fs::canonicalize) {
            Some(Ok(path)) => path,
            _ => {
                rollback_partial_enable(
                    game_dir,
                    &backup_dir,
                    &copied_files,
                    &backed_up_paths,
                    &created_dirs,
                );
                return Err(format!(
                    "Could not verify target folder for \"{rel_path}\"."
                ));
            }
        };
        if !canonical_parent.starts_with(&canonical_game) {
            rollback_partial_enable(
                game_dir,
                &backup_dir,
                &copied_files,
                &backed_up_paths,
                &created_dirs,
            );
            return Err(format!(
                "Refused to write outside the game folder: \"{rel_path}\"."
            ));
        }

        if let Ok(existing_meta) = fs::symlink_metadata(&target_path) {
            if existing_meta.is_dir() {
                rollback_partial_enable(
                    game_dir,
                    &backup_dir,
                    &copied_files,
                    &backed_up_paths,
                    &created_dirs,
                );
                return Err(format!(
                    "Cannot install \"{rel_path}\" because a folder already exists at that path."
                ));
            }
            let backup_target = join_rel_path(&backup_dir, &rel_path);
            if let Err(reason) = copy_file_exact(&target_path, &backup_target) {
                rollback_partial_enable(
                    game_dir,
                    &backup_dir,
                    &copied_files,
                    &backed_up_paths,
                    &created_dirs,
                );
                return Err(format!("Could not back up \"{rel_path}\": {reason}"));
            }
            backed_up_paths.push(rel_path.clone());
        }

        if let Err(reason) = copy_file_exact(&src_path, &target_path) {
            rollback_partial_enable(
                game_dir,
                &backup_dir,
                &copied_files,
                &backed_up_paths,
                &created_dirs,
            );
            return Err(reason);
        }
        copied_files.push(rel_path);
    }

    manifest.backed_up_paths = backed_up_paths;
    manifest.created_dirs = created_dirs;
    save_overlay_manifest(&overlay_dir, &manifest)?;

    if let Some(rec) = saved.installed_overlays.get_mut(listing_id) {
        rec.enabled = true;
    }
    state::save_state(state_dir, &saved)?;

    Ok(OverlayOpOutcome::Done)
}

/// Disables an installed overlay by removing its manifest-tracked files from
/// `<game_dir>`, restoring any backed-up originals, and pruning empty directories
/// that the overlay created (while leaving non-empty runtime folders intact).
pub fn disable_overlay_in_dirs(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayOpOutcome, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    if game_running {
        return Ok(OverlayOpOutcome::GameRunning);
    }

    let mut saved = state::load_state(state_dir);
    let Some(existing_rec) = saved.installed_overlays.get(listing_id) else {
        return Err("That overlay is not installed.".to_string());
    };
    if !existing_rec.enabled {
        return Ok(OverlayOpOutcome::Done);
    }

    let canonical_game = validate_game_dir(game_dir)?;
    let mut manifest = load_overlay_manifest(&overlay_dir)?;
    let backup_dir = backup_dir_for(&overlay_dir);
    let backed_up_set: HashSet<String> = manifest
        .backed_up_paths
        .iter()
        .map(|p| p.to_ascii_lowercase())
        .collect();

    for entry in &manifest.files {
        let rel_path = verify_overlay_rel_path(&entry.rel_path)?;
        let target_path = join_rel_path(game_dir, &rel_path);

        if let Ok(meta) = fs::symlink_metadata(&target_path) {
            if is_reparse_point(&target_path) {
                return Err(format!(
                    "Refused to remove a symlink or junction at \"{rel_path}\"."
                ));
            }
            if let Some(Ok(canonical_parent)) = target_path.parent().map(fs::canonicalize)
                && !canonical_parent.starts_with(&canonical_game)
            {
                return Err(format!(
                    "Refused to remove a file outside the game folder: \"{rel_path}\"."
                ));
            }
            if meta.is_file() {
                fs::remove_file(&target_path).map_err(|error| {
                    format!("Could not remove overlay file \"{rel_path}\": {error}")
                })?;
            }
        }

        if backed_up_set.contains(&rel_path.to_ascii_lowercase()) {
            let backup_file = join_rel_path(&backup_dir, &rel_path);
            if backup_file.is_file() && !is_reparse_point(&backup_file) {
                copy_file_exact(&backup_file, &target_path)?;
                let _ = fs::remove_file(&backup_file);
            }
        }
    }

    // Prune created directories deepest-first, only if completely empty.
    let mut dirs_to_prune = manifest.created_dirs.clone();
    dirs_to_prune.sort_by(|a, b| {
        b.matches('/')
            .count()
            .cmp(&a.matches('/').count())
            .then_with(|| b.len().cmp(&a.len()))
    });

    for rel_dir in &dirs_to_prune {
        if let Ok(norm_dir) = verify_overlay_rel_path(rel_dir) {
            let dir_path = join_rel_path(game_dir, &norm_dir);
            if !is_reparse_point(&dir_path)
                && let Ok(canonical_dir) = fs::canonicalize(&dir_path)
                && canonical_dir.starts_with(&canonical_game)
                && canonical_dir != canonical_game
            {
                // `fs::remove_dir` naturally refuses non-empty folders (e.g. UserData/, Mods/).
                let _ = fs::remove_dir(&dir_path);
            }
        }
    }

    if backup_dir.exists() && !is_reparse_point(&backup_dir) {
        let _ = fs::remove_dir_all(&backup_dir);
    }

    manifest.backed_up_paths.clear();
    manifest.created_dirs.clear();
    save_overlay_manifest(&overlay_dir, &manifest)?;

    if let Some(rec) = saved.installed_overlays.get_mut(listing_id) {
        rec.enabled = false;
    }
    state::save_state(state_dir, &saved)?;

    Ok(OverlayOpOutcome::Done)
}

/// Removes an installed overlay: disables it first (restoring backups and pruning
/// empty created folders), deletes `%LOCALAPPDATA%\Redline\Overlays\<id>\`, and
/// removes its record from `state.json`.
pub fn remove_overlay_in_dirs(
    overlays_root: &Path,
    game_dir: Option<&Path>,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayOpOutcome, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    if game_running {
        return Ok(OverlayOpOutcome::GameRunning);
    }

    let saved = state::load_state(state_dir);
    let is_enabled = saved
        .installed_overlays
        .get(listing_id)
        .is_some_and(|rec| rec.enabled);

    if is_enabled {
        let gd = game_dir.ok_or_else(|| {
            "Set up your game folder before removing an enabled overlay.".to_string()
        })?;
        match disable_overlay_in_dirs(overlays_root, gd, state_dir, listing_id, false)? {
            OverlayOpOutcome::Done => {}
            OverlayOpOutcome::GameRunning => return Ok(OverlayOpOutcome::GameRunning),
        }
    }

    ensure_not_reparse_point(overlays_root)?;
    if overlay_dir.exists() {
        ensure_not_reparse_point(&overlay_dir)?;
        let canonical_root = fs::canonicalize(overlays_root)
            .map_err(|error| format!("Could not verify Overlays folder: {error}"))?;
        let canonical_dir = fs::canonicalize(&overlay_dir)
            .map_err(|error| format!("Could not verify overlay folder: {error}"))?;
        if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
            return Err("Refused to remove a path outside Redline's Overlays folder.".to_string());
        }
        fs::remove_dir_all(&overlay_dir)
            .map_err(|error| format!("Could not remove overlay storage folder: {error}"))?;
    }

    let mut refreshed = state::load_state(state_dir);
    refreshed.installed_overlays.remove(listing_id);
    state::save_state(state_dir, &refreshed)?;

    Ok(OverlayOpOutcome::Done)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(label: &str) -> Self {
            let nonce = next_temp_nonce();
            let path = std::env::temp_dir().join(format!("redline-overlay-test-{label}-{nonce}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn make_game_dir(root: &Path) -> PathBuf {
        let gd = root.join("Game");
        fs::create_dir_all(&gd).expect("create game dir");
        fs::write(gd.join(game::GAME_EXE_NAME), b"game-exe").expect("write game exe");
        gd
    }

    fn write_overlay_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for &(name, data) in entries {
            writer.start_file(name, opts).expect("start entry");
            writer.write_all(data).expect("write entry");
        }
        writer.finish().expect("finish zip");
    }

    #[test]
    fn melonloader_and_slythixx_overlay_lifecycle_preserves_userdata_and_other_mods() {
        let dir = TestDir::new("melonloader-lifecycle");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());

        let melon_zip = dir.path().join("melonloader.zip");
        write_overlay_zip(
            &melon_zip,
            &[
                ("version.dll", b"melon-proxy-dll"),
                ("MelonLoader/Dependencies/core.dll", b"melon-core"),
                ("UserData/default.cfg", b"default-cfg"),
            ],
        );

        let military_zip = dir.path().join("military.zip");
        write_overlay_zip(
            &military_zip,
            &[
                ("Mods/F18Flight.dll", b"f18-dll"),
                ("Mods/IS7Assets/tank.bundle", b"tank-bundle"),
            ],
        );

        // Install MelonLoader disabled first.
        let melon_rec = install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.melonloader",
            "0.6.6",
            &"1".repeat(64),
            100,
            &melon_zip,
            None,
            false,
            true,
            false,
            false,
        )
        .expect("install melonloader");
        assert!(!melon_rec.enabled);
        assert!(!game_dir.join("version.dll").exists());

        // Enable MelonLoader.
        assert_eq!(
            enable_overlay_in_dirs(
                &overlays_root,
                &game_dir,
                &state_dir,
                "slythixx.melonloader",
                false
            )
            .expect("enable melon"),
            OverlayOpOutcome::Done
        );
        assert!(game_dir.join("version.dll").is_file());
        assert!(game_dir.join("MelonLoader/Dependencies/core.dll").is_file());

        // Simulate runtime player config added to UserData/ by MelonLoader.
        fs::write(
            game_dir.join("UserData/MelonPreferences.cfg"),
            b"player-prefs",
        )
        .expect("write runtime prefs");

        // Install & auto-enable Slythixx's Military Mod alongside MelonLoader.
        let mil_rec = install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.military-mod",
            "1.0.0",
            &"2".repeat(64),
            200,
            &military_zip,
            None,
            true,
            false,
            true,
            false,
        )
        .expect("install military");
        assert!(mil_rec.enabled);
        assert!(game_dir.join("Mods/F18Flight.dll").is_file());
        assert!(game_dir.join("Mods/IS7Assets/tank.bundle").is_file());

        // Disable Military Mod: its files and empty IS7Assets/ are removed.
        disable_overlay_in_dirs(
            &overlays_root,
            &game_dir,
            &state_dir,
            "slythixx.military-mod",
            false,
        )
        .expect("disable military");
        assert!(!game_dir.join("Mods/F18Flight.dll").exists());
        assert!(!game_dir.join("Mods/IS7Assets").exists());
        assert!(!game_dir.join("Mods").exists());

        // Disable MelonLoader: version.dll and empty MelonLoader/ are removed,
        // but non-empty UserData/MelonPreferences.cfg MUST survive!
        disable_overlay_in_dirs(
            &overlays_root,
            &game_dir,
            &state_dir,
            "slythixx.melonloader",
            false,
        )
        .expect("disable melon");
        assert!(!game_dir.join("version.dll").exists());
        assert!(!game_dir.join("MelonLoader").exists());
        assert!(
            game_dir.join("UserData/MelonPreferences.cfg").is_file(),
            "UserData runtime config must be preserved"
        );

        // Instant offline re-enable works from payload/.
        enable_overlay_in_dirs(
            &overlays_root,
            &game_dir,
            &state_dir,
            "slythixx.melonloader",
            false,
        )
        .expect("re-enable melon");
        assert!(game_dir.join("version.dll").is_file());

        // Remove disables and deletes Overlays/<id>/ + state entry.
        remove_overlay_in_dirs(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.melonloader",
            false,
        )
        .expect("remove melon");
        assert!(!game_dir.join("version.dll").exists());
        assert!(!overlays_root.join("slythixx.melonloader").exists());
        assert!(
            !state::load_state(&state_dir)
                .installed_overlays
                .contains_key("slythixx.melonloader")
        );
    }

    #[test]
    fn overlay_backs_up_and_restores_preexisting_file_and_detects_conflicts() {
        let dir = TestDir::new("backup-conflict");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());

        // Pre-existing unmanaged dxgi.dll in game folder.
        fs::write(game_dir.join("dxgi.dll"), b"original-unmanaged-dxgi").expect("write orig");

        let reshade_a = dir.path().join("reshade-a.zip");
        write_overlay_zip(&reshade_a, &[("dxgi.dll", b"reshade-a-dxgi")]);
        let reshade_b = dir.path().join("reshade-b.zip");
        write_overlay_zip(&reshade_b, &[("DXGI.DLL", b"reshade-b-dxgi")]);

        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "crow.reshade-a",
            "6.9.0",
            &"a".repeat(64),
            50,
            &reshade_a,
            None,
            false,
            true,
            true,
            false,
        )
        .expect("install reshade A");
        assert_eq!(
            fs::read(game_dir.join("dxgi.dll")).expect("read active"),
            b"reshade-a-dxgi"
        );

        // Install reshade B disabled, then try enabling it -> MUST conflict with crow.reshade-a!
        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "other.reshade-b",
            "6.9.1",
            &"b".repeat(64),
            50,
            &reshade_b,
            None,
            false,
            true,
            false,
            false,
        )
        .expect("install reshade B");

        let conflict = enable_overlay_in_dirs(
            &overlays_root,
            &game_dir,
            &state_dir,
            "other.reshade-b",
            false,
        )
        .expect_err("conflicting overlay must be refused");
        assert!(
            conflict.contains("crow.reshade-a"),
            "conflict message should name conflicting overlay, got: {conflict}"
        );
        assert!(is_overlay_conflict_error(&conflict));
        assert!(!is_overlay_conflict_error(
            "Could not back up \"dxgi.dll\"."
        ));

        // Disabling reshade A restores original unmanaged dxgi.dll verbatim!
        disable_overlay_in_dirs(
            &overlays_root,
            &game_dir,
            &state_dir,
            "crow.reshade-a",
            false,
        )
        .expect("disable reshade A");
        assert_eq!(
            fs::read(game_dir.join("dxgi.dll")).expect("read restored"),
            b"original-unmanaged-dxgi"
        );
    }

    #[test]
    fn overlay_rejects_protected_core_game_files_and_mod_json() {
        let dir = TestDir::new("protected");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());

        let forbidden = [
            "War of the Worlds.exe",
            "UnityPlayer.dll",
            "GameAssembly.dll",
            "steam_api64.dll",
            "War of the Worlds_Data/level0",
            "MonoBleedingEdge/EmbedRuntime/mono.dll",
            "mod.json",
        ];

        for (idx, &bad_path) in forbidden.iter().enumerate() {
            let zip_path = dir.path().join(format!("bad-{idx}.zip"));
            write_overlay_zip(&zip_path, &[(bad_path, b"evil")]);
            let res = install_overlay_from_verified_zip(
                &overlays_root,
                Some(&game_dir),
                &state_dir,
                "bad.overlay",
                "1.0.0",
                &"f".repeat(64),
                10,
                &zip_path,
                None,
                true,
                false,
                false,
                false,
            );
            assert!(res.is_err(), "protected path '{bad_path}' must be rejected");
        }
    }

    #[test]
    fn overlay_changes_are_refused_while_the_game_runs_and_change_nothing() {
        let dir = TestDir::new("game-running");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());
        let zip_path = dir.path().join("o.zip");
        write_overlay_zip(&zip_path, &[("dxgi.dll", b"x")]);

        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "crow.reshade",
            "1.0.0",
            &"a".repeat(64),
            10,
            &zip_path,
            None,
            false,
            false,
            false,
            false,
        )
        .expect("install disabled");

        assert_eq!(
            enable_overlay_in_dirs(&overlays_root, &game_dir, &state_dir, "crow.reshade", true)
                .expect("enable while running"),
            OverlayOpOutcome::GameRunning
        );
        assert!(!game_dir.join("dxgi.dll").exists());

        enable_overlay_in_dirs(&overlays_root, &game_dir, &state_dir, "crow.reshade", false)
            .expect("enable");
        assert_eq!(
            disable_overlay_in_dirs(&overlays_root, &game_dir, &state_dir, "crow.reshade", true)
                .expect("disable while running"),
            OverlayOpOutcome::GameRunning
        );
        assert_eq!(
            remove_overlay_in_dirs(
                &overlays_root,
                Some(&game_dir),
                &state_dir,
                "crow.reshade",
                true
            )
            .expect("remove while running"),
            OverlayOpOutcome::GameRunning
        );
        assert!(game_dir.join("dxgi.dll").is_file());

        // Updating or enabling an overlay needs the game closed as well.
        assert!(
            install_overlay_from_verified_zip(
                &overlays_root,
                Some(&game_dir),
                &state_dir,
                "crow.reshade",
                "1.1.0",
                &"b".repeat(64),
                10,
                &zip_path,
                None,
                false,
                false,
                false,
                true,
            )
            .is_err()
        );
    }

    #[test]
    fn updating_an_enabled_overlay_swaps_its_files_and_records_the_file_count() {
        let dir = TestDir::new("update-enabled");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());

        let v1 = dir.path().join("v1.zip");
        write_overlay_zip(&v1, &[("Mods/a.dll", b"a1"), ("Mods/b.dll", b"b1")]);
        let v2 = dir.path().join("v2.zip");
        write_overlay_zip(&v2, &[("Mods/a.dll", b"a2")]);

        let first = install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.mod-a",
            "1.0.0",
            &"1".repeat(64),
            10,
            &v1,
            None,
            false,
            false,
            true,
            false,
        )
        .expect("install v1");
        assert!(first.enabled);
        assert_eq!(first.file_count, 2);

        let second = install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.mod-a",
            "2.0.0",
            &"2".repeat(64),
            10,
            &v2,
            None,
            true,
            false,
            false,
            false,
        )
        .expect("install v2");
        // It was enabled before the update, so it is enabled again afterwards.
        assert!(second.enabled);
        assert_eq!(second.file_count, 1);
        assert_eq!(second.version, "2.0.0");
        assert_eq!(
            fs::read(game_dir.join("Mods/a.dll")).expect("read a.dll"),
            b"a2"
        );
        assert!(!game_dir.join("Mods/b.dll").exists());
    }

    #[test]
    fn manifest_paths_are_revalidated_so_an_edited_manifest_cannot_escape() {
        assert!(verify_overlay_rel_path("Mods/ok.dll").is_ok());
        for bad in [
            "../evil.dll",
            "C:/evil.dll",
            "mod.json",
            "UnityPlayer.dll",
            "War of the Worlds_Data/x",
        ] {
            assert!(
                verify_overlay_rel_path(bad).is_err(),
                "{bad} must be refused"
            );
        }

        let dir = TestDir::new("tampered-manifest");
        let overlay_dir = dir.path().join("Overlays").join("bad.overlay");
        let manifest = OverlayManifest {
            id: "bad.overlay".to_string(),
            version: "1.0.0".to_string(),
            archive_sha256: "a".repeat(64),
            files: vec![OverlayFileEntry {
                rel_path: "../evil.dll".to_string(),
                sha256: "b".repeat(64),
                size_bytes: 1,
            }],
            backed_up_paths: Vec::new(),
            created_dirs: Vec::new(),
        };
        save_overlay_manifest(&overlay_dir, &manifest).expect("save tampered manifest");
        assert!(load_overlay_manifest(&overlay_dir).is_err());
    }
}
