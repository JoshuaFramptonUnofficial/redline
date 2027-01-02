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

use super::cache::sha256_file_lower;
use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::tools::EmptyDirGuard;
use super::tools::ExtractedEntry;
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

/// The id of the enabled overlay that holds the file, out of a conflict error. The interface
/// offers to switch that one off.
pub fn overlay_conflict_id(reason: &str) -> Option<String> {
    let rest = reason.strip_prefix(OVERLAY_CONFLICT_PREFIX)?;
    let id = rest.strip_prefix('"')?.split('"').next()?;
    is_valid_mod_id(id).then(|| id.to_string())
}

/// One file owned by an installed overlay.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayFileEntry {
    pub rel_path: String,
    /// Hash of the file as Redline stores it (and puts it in the game folder).
    /// Empty only on older manifests written before per-file hashes were recorded.
    #[serde(default)]
    pub sha256: String,
    pub size_bytes: u64,
    /// Set when the player's own version replaced the creator's in the store: the hash of the
    /// file as the creator shipped it. An update compares the new version's file with this one
    /// to tell whether the creator changed the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_sha256: Option<String>,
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

/// What happened to a file the player had changed. Plain data for the interface's notice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum KeptFate {
    /// Update: the new version ships the same file, so the player's copy stays where it is.
    KeptInPlace,
    /// Update: the new version's file differs (or there is none); the player's copy is saved
    /// in the overlay's `modified` folder and the new file is installed.
    MovedAside,
    /// Switch off: the player's copy replaced the stored one and comes back when it is on again.
    SavedForLater,
    /// Remove: the player's copy was moved to `Overlays\_kept\<id>\`.
    KeptCopy,
}

/// One file of an overlay that the player had changed, and what Redline did with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayKeptFile {
    /// Relative to the game folder.
    pub path: String,
    pub fate: KeptFate,
}

/// What an overlay install or update did, beyond the new record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlayInstallReport {
    pub record: InstalledOverlayRecord,
    /// Files the player had changed and what happened to each.
    pub kept: Vec<OverlayKeptFile>,
    /// Automatic updates only: nothing was changed, because a file the player changed would
    /// have had to be moved aside. The update waits for the player.
    pub waiting_for_player: bool,
}

/// Outcome of an overlay enable/disable/remove operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlayOpOutcome {
    Done,
    GameRunning,
}

/// Returns `%LOCALAPPDATA%\Redline\Overlays` (`~/.local/share/redline/Overlays` on Linux).
pub fn resolve_overlays_root_dir() -> Result<PathBuf, String> {
    Ok(resolve_local_app_data_dir()?
        .join(crate::platform::APP_DIR_NAME)
        .join("Overlays"))
}

/// Validates `listing_id` and returns `<overlays_root>\<listing_id>`.
pub fn overlay_dir_for(overlays_root: &Path, listing_id: &str) -> Result<PathBuf, String> {
    if !is_valid_mod_id(listing_id) || listing_id == KEPT_DIR_NAME {
        return Err("Invalid overlay id.".to_string());
    }
    Ok(overlays_root.join(listing_id))
}

/// Folder inside the Overlays folder that holds what the player changed in a removed overlay:
/// `Overlays\_kept\<listing id>\<relative path>`. No overlay may use it as its id.
pub const KEPT_DIR_NAME: &str = "_kept";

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

/// Said when an overlay should be switched but Redline's own folder of it is gone.
pub(super) const LOST_FOLDER_MESSAGE: &str = "Redline's own copy of this is gone, maybe taken by an antivirus \
     program. \"Check files\" can download it again.";

/// `true` when Redline's list of an overlay's files is gone. Nobody can say then which files in
/// the game folder are its own: only installing it again, or forgetting it, helps.
fn is_lost(overlay_dir: &Path) -> bool {
    matches!(
        fs::symlink_metadata(manifest_path_for(overlay_dir)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    )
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

/// Clears the read-only flag of a plain file so it can be replaced or deleted (a player may
/// have made `ReShade.ini` read-only). A link is never touched.
#[allow(clippy::permissions_set_readonly_false)]
fn clear_readonly(path: &Path) {
    if is_reparse_point(path) {
        return;
    }
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.is_file()
    {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

fn force_remove_file(path: &Path) -> std::io::Result<()> {
    clear_readonly(path);
    fs::remove_file(path)
}

fn copy_file_exact(src: &Path, dst: &Path) -> Result<(), String> {
    ensure_not_reparse_point(src)?;
    ensure_not_reparse_point(dst)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create target folder: {error}"))?;
    }
    clear_readonly(dst);
    fs::copy(src, dst).map_err(|error| format!("Could not copy overlay file: {error}"))?;
    Ok(())
}

/// Copies `src` over `dst` without ever leaving `dst` half written: copy beside it, then swap.
fn replace_file_safely(src: &Path, dst: &Path) -> Result<(), String> {
    ensure_not_reparse_point(src)?;
    ensure_not_reparse_point(dst)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Could not create target folder: {error}"))?;
    }
    let mut tmp_name = dst
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_default();
    tmp_name.push(".redline-tmp");
    let tmp = dst.with_file_name(tmp_name);
    ensure_not_reparse_point(&tmp)?;
    clear_readonly(&tmp);
    if let Err(error) = fs::copy(src, &tmp) {
        let _ = force_remove_file(&tmp);
        return Err(format!("Could not copy overlay file: {error}"));
    }
    clear_readonly(dst);
    if let Err(error) = fs::rename(&tmp, dst) {
        let _ = force_remove_file(&tmp);
        return Err(format!("Could not replace overlay file: {error}"));
    }
    Ok(())
}

/// What is at a managed path in the game folder.
enum GameFile {
    /// Nothing there (or the folder above it is missing).
    Missing,
    /// A plain file, reached without crossing a link or junction.
    File(PathBuf),
    /// A link, a junction on the way, or a folder: never read, moved or deleted.
    Unsafe,
}

fn game_file_state(game_dir: &Path, rel: &str) -> GameFile {
    let segments: Vec<&str> = rel.split('/').collect();
    let mut current = game_dir.to_path_buf();
    for (index, segment) in segments.iter().enumerate() {
        current.push(segment);
        let Ok(meta) = fs::symlink_metadata(&current) else {
            return GameFile::Missing;
        };
        if is_reparse_point(&current) {
            return GameFile::Unsafe;
        }
        if index + 1 == segments.len() {
            return if meta.is_file() {
                GameFile::File(current)
            } else {
                GameFile::Unsafe
            };
        }
    }
    GameFile::Missing
}

fn same_hash(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// A managed file whose player's version differs from what the creator shipped.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PlayerChange {
    rel_path: String,
    /// The hash of the player's version.
    player_sha256: String,
    /// The hash of the file as the creator shipped it.
    original_sha256: String,
}

/// The files the player changed. With `game_dir` (the overlay is on) the files in the game
/// folder are read; a file missing or unsafe to read there counts as what the store holds.
/// Without it only what the store holds counts: files saved by an earlier switch-off.
fn read_player_changes(manifest: &OverlayManifest, game_dir: Option<&Path>) -> Vec<PlayerChange> {
    let mut changes = Vec::new();
    for entry in &manifest.files {
        let original = entry
            .original_sha256
            .clone()
            .unwrap_or_else(|| entry.sha256.clone());
        if original.is_empty() || crate::openrh::is_loader_rewritten(&entry.rel_path) {
            continue;
        }
        let current = game_dir.and_then(|dir| match game_file_state(dir, &entry.rel_path) {
            GameFile::File(path) => sha256_file_lower(&path).ok(),
            GameFile::Missing | GameFile::Unsafe => None,
        });
        let player = current.unwrap_or_else(|| entry.sha256.clone());
        if !player.is_empty() && !same_hash(&player, &original) {
            changes.push(PlayerChange {
                rel_path: entry.rel_path.clone(),
                player_sha256: player,
                original_sha256: original,
            });
        }
    }
    changes
}

/// The managed files of an installed overlay that the player changed.
///
/// While the overlay is on, these are the files in the game folder whose current SHA-256
/// differs from the manifest's. A file that is missing is not "modified", only missing, and a
/// link or junction is never read. While it is off, these are the files whose stored copy is
/// the player's version, saved when the overlay was switched off. Paths are relative to the
/// game folder. Changes nothing.
pub fn overlay_modified_files(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
) -> Result<Vec<String>, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    let saved = state::load_state(state_dir);
    let Some(record) = saved.installed_overlays.get(listing_id) else {
        return Err("That overlay is not installed.".to_string());
    };
    let manifest = load_overlay_manifest(&overlay_dir)?;
    let mut out = Vec::new();
    for entry in &manifest.files {
        if crate::openrh::is_loader_rewritten(&entry.rel_path) {
            continue;
        }
        let changed = if record.enabled {
            !entry.sha256.is_empty()
                && match game_file_state(game_dir, &entry.rel_path) {
                    GameFile::File(path) => sha256_file_lower(&path)
                        .map(|hash| !same_hash(&hash, &entry.sha256))
                        .unwrap_or(false),
                    GameFile::Missing | GameFile::Unsafe => false,
                }
        } else {
            entry
                .original_sha256
                .as_deref()
                .is_some_and(|original| !original.is_empty() && !same_hash(original, &entry.sha256))
        };
        if changed {
            out.push(entry.rel_path.clone());
        }
    }
    Ok(out)
}

/// What "Check files" found for one installed overlay. Paths are relative to the game folder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayFilesCheck {
    /// How many files the overlay has.
    pub total: usize,
    /// Files that are gone, from the game folder while it is on, else from Redline's copy.
    pub missing: Vec<String>,
    /// Files the player changed. Never touched by a repair.
    pub changed: Vec<String>,
    /// Some missing files are gone from Redline's own copy too: only a new download helps.
    /// With nothing in `missing`, that copy is gone as a whole.
    pub needs_download: bool,
}

/// `true` when Redline's own copy of the file is there and is the file it should be.
fn stored_file_is_good(payload_dir: &Path, entry: &OverlayFileEntry) -> bool {
    match game_file_state(payload_dir, &entry.rel_path) {
        GameFile::File(path) => {
            entry.sha256.is_empty()
                || sha256_file_lower(&path).is_ok_and(|hash| same_hash(&hash, &entry.sha256))
        }
        GameFile::Missing | GameFile::Unsafe => false,
    }
}

/// Looks for files of an installed overlay that are gone, for example taken away by an
/// antivirus program. Changes nothing.
pub fn check_overlay_files(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
) -> Result<OverlayFilesCheck, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    let saved = state::load_state(state_dir);
    let Some(record) = saved.installed_overlays.get(listing_id) else {
        return Err("That overlay is not installed.".to_string());
    };
    if is_lost(&overlay_dir) {
        return Ok(OverlayFilesCheck {
            total: record.file_count as usize,
            needs_download: true,
            ..OverlayFilesCheck::default()
        });
    }
    let manifest = load_overlay_manifest(&overlay_dir)?;
    let payload_dir = payload_dir_for(&overlay_dir);
    let mut check = OverlayFilesCheck {
        total: manifest.files.len(),
        ..OverlayFilesCheck::default()
    };
    for entry in &manifest.files {
        let missing = if record.enabled {
            matches!(
                game_file_state(game_dir, &entry.rel_path),
                GameFile::Missing
            )
        } else {
            !stored_file_is_good(&payload_dir, entry)
        };
        if missing {
            check.needs_download |= !stored_file_is_good(&payload_dir, entry);
            check.missing.push(entry.rel_path.clone());
        }
    }
    check.changed = overlay_modified_files(overlays_root, game_dir, state_dir, listing_id)?;
    Ok(check)
}

/// Puts missing files of a switched-on overlay back from Redline's own copy, then checks
/// again. Only files that are gone are written: nothing that is there is replaced. What
/// Redline's copy does not have either stays in the answer as missing.
pub fn repair_overlay_files(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayFilesCheck, String> {
    if game_running {
        return Err("Close the game first.".to_string());
    }
    let canonical_game = validate_game_dir(game_dir)?;
    let before = check_overlay_files(overlays_root, game_dir, state_dir, listing_id)?;
    let enabled = state::load_state(state_dir)
        .installed_overlays
        .get(listing_id)
        .is_some_and(|record| record.enabled);
    if before.missing.is_empty() || !enabled {
        return Ok(before);
    }
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    let payload_dir = payload_dir_for(&overlay_dir);
    let manifest = load_overlay_manifest(&overlay_dir)?;
    for entry in &manifest.files {
        if !before.missing.contains(&entry.rel_path) || !stored_file_is_good(&payload_dir, entry) {
            continue;
        }
        let rel_path = verify_overlay_rel_path(&entry.rel_path)?;
        let target = join_rel_path(game_dir, &rel_path);
        let parent = target
            .parent()
            .ok_or_else(|| format!("Could not verify target folder for \"{rel_path}\"."))?;
        // The nearest folder that exists has to be inside the game folder before one is made.
        let existing = parent
            .ancestors()
            .find(|dir| dir.exists())
            .and_then(|dir| fs::canonicalize(dir).ok());
        if !existing.is_some_and(|dir| dir.starts_with(&canonical_game)) {
            return Err(format!(
                "Refused to write outside the game folder: \"{rel_path}\"."
            ));
        }
        replace_file_safely(&join_rel_path(&payload_dir, &rel_path), &target)?;
    }
    check_overlay_files(overlays_root, game_dir, state_dir, listing_id)
}

/// What an update does with each file the player changed.
#[derive(Debug, Default, PartialEq, Eq)]
struct UpdatePlan {
    /// The new version ships the same file as the old one: the player's copy stays. Holds the
    /// change and the path as the new ZIP spells it.
    keep: Vec<(PlayerChange, String)>,
    /// The new file differs, or there is none: the player's copy is saved aside.
    aside: Vec<PlayerChange>,
}

fn plan_update(changes: &[PlayerChange], new_files: &[ExtractedEntry]) -> UpdatePlan {
    let mut plan = UpdatePlan::default();
    for change in changes {
        let new_entry = new_files
            .iter()
            .find(|entry| entry.rel_path.eq_ignore_ascii_case(&change.rel_path));
        match new_entry {
            Some(entry) if same_hash(&entry.sha256, &change.original_sha256) => {
                plan.keep.push((change.clone(), entry.rel_path.clone()));
            }
            _ => plan.aside.push(change.clone()),
        }
    }
    plan
}

/// A folder name safe to use for a version string.
fn safe_version_dir_name(version: &str) -> String {
    let cleaned: String = version
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

/// `<overlay dir>\modified\<version>`, or the same with `-2`, `-3` and so on when an earlier
/// update already saved files there: nothing saved is ever replaced.
fn unique_modified_dir(overlay_dir: &Path, version: &str) -> PathBuf {
    let base = overlay_dir.join("modified");
    let name = safe_version_dir_name(version);
    let first = base.join(&name);
    if !first.exists() {
        return first;
    }
    let mut n = 2u32;
    loop {
        let candidate = base.join(format!("{name}-{n}"));
        if !candidate.exists() {
            return candidate;
        }
        n += 1;
    }
}

/// `path`, or `name (2).ext`, `name (3).ext` beside it when something is already there.
fn unique_file_path(path: &Path) -> PathBuf {
    if fs::symlink_metadata(path).is_err() {
        return path.to_path_buf();
    }
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = path.extension().map(|e| e.to_string_lossy().into_owned());
    let mut n = 2u32;
    loop {
        let name = match &ext {
            Some(ext) => format!("{stem} ({n}).{ext}"),
            None => format!("{stem} ({n})"),
        };
        let candidate = path.with_file_name(name);
        if fs::symlink_metadata(&candidate).is_err() {
            return candidate;
        }
        n += 1;
    }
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
            let _ = force_remove_file(&target);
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
/// If the overlay was already installed and enabled, it is switched off, its payload swapped
/// and the new one switched on (or switched on when `enable_after` is true). The new ZIP is
/// unpacked and checked first, so a bad ZIP changes nothing. See
/// [`install_overlay_update`] for the full rules.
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
    install_overlay_update(
        overlays_root,
        game_dir,
        state_dir,
        listing_id,
        version,
        archive_sha256,
        archive_size,
        zip_path,
        start_file,
        scanned,
        excluded_defender,
        enable_after,
        game_running,
        false,
    )
    .map(|report| report.record)
}

/// Puts the old version back after a failed update: the old payload and manifest, the old
/// record, the files saved aside, and (when it was on) the old overlay switched on again.
struct UpdateUndo<'a> {
    overlays_root: &'a Path,
    game_dir: Option<&'a Path>,
    state_dir: &'a Path,
    listing_id: &'a str,
    overlay_dir: &'a Path,
    /// The record and manifest of the version being replaced; `None` for a fresh install.
    old_record: Option<InstalledOverlayRecord>,
    old_manifest: Option<OverlayManifest>,
    was_enabled: bool,
}

impl UpdateUndo<'_> {
    /// Returns a sentence to add to the error: what was put back.
    fn run(&self, old_payload: Option<&Path>, aside_files: &[PathBuf]) -> String {
        let payload_dir = payload_dir_for(self.overlay_dir);
        for file in aside_files {
            let _ = force_remove_file(file);
            let mut dir = file.parent();
            while let Some(d) = dir {
                if d == self.overlay_dir || fs::remove_dir(d).is_err() {
                    break;
                }
                dir = d.parent();
            }
        }
        let Some(old_record) = &self.old_record else {
            // A fresh install that failed: nothing was here before.
            let _ = fs::remove_dir_all(self.overlay_dir);
            let mut latest = state::load_state(self.state_dir);
            latest.installed_overlays.remove(self.listing_id);
            let _ = state::save_state(self.state_dir, &latest);
            return String::new();
        };
        if let Some(old_payload) = old_payload
            && old_payload.exists()
        {
            let _ = fs::remove_dir_all(&payload_dir);
            let _ = fs::rename(old_payload, &payload_dir);
        }
        if let Some(manifest) = &self.old_manifest {
            let _ = save_overlay_manifest(self.overlay_dir, manifest);
        }
        let mut latest = state::load_state(self.state_dir);
        let mut restored = old_record.clone();
        restored.enabled = false;
        latest
            .installed_overlays
            .insert(self.listing_id.to_string(), restored);
        let _ = state::save_state(self.state_dir, &latest);
        if self.was_enabled
            && let Some(game_dir) = self.game_dir
        {
            return match enable_overlay_in_dirs(
                self.overlays_root,
                game_dir,
                self.state_dir,
                self.listing_id,
                false,
            ) {
                Ok(OverlayOpOutcome::Done) => {
                    " The version you had is switched on again.".to_string()
                }
                _ => " The version you had could not be switched on again; switch it on from My mods."
                    .to_string(),
            };
        }
        String::new()
    }
}

/// Installs or updates an overlay from a verified ZIP, and reports the player's files.
///
/// The order protects what is there: the new ZIP is unpacked and checked in a staging folder
/// first, and a bad ZIP or a clash with another enabled overlay stops here with nothing
/// touched. Only then is the old overlay switched off (a file the player changed is saved
/// into the store, never deleted), its payload swapped for the new one, and the new one
/// switched on. If anything fails after the switch-off, the old payload is put back and
/// switched on again, so an update never leaves an overlay off with its files gone.
///
/// Files the player changed (`read_player_changes`): when the new version ships the same file
/// as the old one (the creator did not change it, like `ReShade.ini`), the player's copy is
/// kept and recorded as managed; otherwise it is saved to `<overlay dir>\modified\<old
/// version>\<path>` and the new file is installed. A changed file the new version no longer
/// has goes to the same folder. A disabled overlay is updated in the store and stays off.
///
/// With `automatic`, nothing is changed when a changed file would have to be moved aside: the
/// report says `waiting_for_player` and the update is left for the player.
#[allow(clippy::too_many_arguments)]
pub fn install_overlay_update(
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
    automatic: bool,
) -> Result<OverlayInstallReport, String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    let normalized_start = match start_file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_safe_zip_rel_path(raw)?),
        None => None,
    };

    let existing_state = state::load_state(state_dir);
    let old_record = existing_state.installed_overlays.get(listing_id).cloned();
    let should_enable = enable_after || old_record.as_ref().is_some_and(|rec| rec.enabled);
    // Without its list of files there is nothing to switch off first: the new files go over it.
    let lost = old_record.is_some() && is_lost(&overlay_dir);
    let was_enabled = !lost && old_record.as_ref().is_some_and(|rec| rec.enabled);

    if should_enable && game_running {
        return Err("Close the game before updating or enabling this overlay.".to_string());
    }

    let valid_game_dir = if should_enable {
        let gd = game_dir
            .ok_or_else(|| "Set up your game folder before installing overlays.".to_string())?;
        let _ = validate_game_dir(gd)?;
        Some(gd)
    } else {
        None
    };

    ensure_not_reparse_point(overlays_root)?;
    fs::create_dir_all(overlays_root)
        .map_err(|error| format!("Could not create Overlays folder: {error}"))?;
    ensure_not_reparse_point(overlays_root)?;
    ensure_not_reparse_point(&overlay_dir)?;

    // 1. Unpack and verify the new ZIP. Nothing of the old overlay is touched before this works.
    let nonce = next_temp_nonce();
    // Inside the overlay's own folder, which an exception by hand covers.
    let staging_payload = overlay_dir.join(format!(".payload-staging-{nonce}"));
    let _own_dir = EmptyDirGuard::new(overlay_dir.clone());
    let mut staging_guard = TempDirGuard::new(staging_payload);
    let extracted = extract_safe_zip(zip_path, staging_guard.path(), ZipExtractMode::Overlay)?;

    // 2. Look before touching: a clash with another enabled overlay, and (automatic updates)
    //    a changed file that would have to move aside.
    if was_enabled {
        let target_paths: Vec<&str> = extracted.iter().map(|e| e.rel_path.as_str()).collect();
        check_enabled_overlay_conflicts(overlays_root, &existing_state, listing_id, &target_paths)?;
    }
    let old_manifest = if old_record.is_some() {
        load_overlay_manifest(&overlay_dir).ok()
    } else {
        None
    };
    if automatic && let (Some(old), Some(record)) = (&old_manifest, &old_record) {
        let changes = read_player_changes(old, valid_game_dir.filter(|_| was_enabled));
        if !plan_update(&changes, &extracted).aside.is_empty() {
            return Ok(OverlayInstallReport {
                record: record.clone(),
                kept: Vec::new(),
                waiting_for_player: true,
            });
        }
    }

    if automatic
        && lost
        && let Some(record) = &old_record
    {
        // Nobody can say what the player changed.
        return Ok(OverlayInstallReport {
            record: record.clone(),
            kept: Vec::new(),
            waiting_for_player: true,
        });
    }

    // 3. Switch the old overlay off. The player's changed files are saved into the store.
    if was_enabled {
        let gd = valid_game_dir.expect("validated game_dir for enabled overlay");
        match disable_overlay_reporting(overlays_root, gd, state_dir, listing_id, false)?.0 {
            OverlayOpOutcome::Done => {}
            OverlayOpOutcome::GameRunning => {
                return Err("Close the game before updating this overlay.".to_string());
            }
        }
    }
    // What the store holds now (after the switch-off): the version being replaced.
    let manifest_before = if old_record.is_some() {
        load_overlay_manifest(&overlay_dir).ok()
    } else {
        None
    };
    let undo = UpdateUndo {
        overlays_root,
        game_dir: valid_game_dir,
        state_dir,
        listing_id,
        overlay_dir: &overlay_dir,
        old_record: old_record.clone(),
        old_manifest: manifest_before.clone(),
        was_enabled,
    };
    let mut old_payload_slot: Option<PathBuf> = None;
    let mut aside_files: Vec<PathBuf> = Vec::new();

    let applied = (|| -> Result<(OverlayManifest, Vec<OverlayKeptFile>), String> {
        fs::create_dir_all(&overlay_dir)
            .map_err(|error| format!("Could not create overlay storage folder: {error}"))?;
        ensure_not_reparse_point(&overlay_dir)?;
        let payload_dir = payload_dir_for(&overlay_dir);
        let had_old_payload = payload_dir.exists();
        if had_old_payload {
            ensure_not_reparse_point(&payload_dir)?;
        }

        // The player's files, from the store (they were saved there by the switch-off).
        let changes = manifest_before
            .as_ref()
            .map(|manifest| read_player_changes(manifest, None))
            .unwrap_or_default();
        let plan = plan_update(&changes, &extracted);
        let mut kept: Vec<OverlayKeptFile> = Vec::new();

        let aside_root = unique_modified_dir(&overlay_dir, &old_manifest_version(&manifest_before));
        for change in &plan.aside {
            let source = join_rel_path(&payload_dir, &change.rel_path);
            if !source.is_file() || is_reparse_point(&source) {
                return Err(format!(
                    "Your changed file \"{}\" is missing from Redline's local cache.",
                    change.rel_path
                ));
            }
            let target = join_rel_path(&aside_root, &change.rel_path);
            copy_file_exact(&source, &target)?;
            aside_files.push(target);
            kept.push(OverlayKeptFile {
                path: change.rel_path.clone(),
                fate: KeptFate::MovedAside,
            });
        }
        let mut manifest_files: Vec<OverlayFileEntry> = extracted
            .iter()
            .map(|entry| OverlayFileEntry {
                rel_path: entry.rel_path.clone(),
                sha256: entry.sha256.clone(),
                size_bytes: entry.size_bytes,
                original_sha256: None,
            })
            .collect();
        for (change, new_rel) in &plan.keep {
            let source = join_rel_path(&payload_dir, &change.rel_path);
            if !source.is_file() || is_reparse_point(&source) {
                return Err(format!(
                    "Your changed file \"{}\" is missing from Redline's local cache.",
                    change.rel_path
                ));
            }
            let target = join_rel_path(staging_guard.path(), new_rel);
            replace_file_safely(&source, &target)?;
            let size = fs::metadata(&target).map(|meta| meta.len()).unwrap_or(0);
            if let Some(entry) = manifest_files.iter_mut().find(|e| &e.rel_path == new_rel) {
                entry.sha256 = change.player_sha256.clone();
                entry.size_bytes = size;
                entry.original_sha256 = Some(change.original_sha256.clone());
            }
            kept.push(OverlayKeptFile {
                path: new_rel.clone(),
                fate: KeptFate::KeptInPlace,
            });
        }

        // Swap the payload folders.
        let old_payload = overlay_dir.join(format!(".payload-old-{nonce}"));
        if had_old_payload {
            fs::rename(&payload_dir, &old_payload)
                .map_err(|error| format!("Could not replace previous overlay payload: {error}"))?;
            old_payload_slot = Some(old_payload);
        }
        fs::rename(staging_guard.path(), &payload_dir)
            .map_err(|error| format!("Could not install overlay payload: {error}"))?;
        staging_guard.disarm();

        let manifest = OverlayManifest {
            id: listing_id.to_string(),
            version: version.to_string(),
            archive_sha256: archive_sha256.to_ascii_lowercase(),
            files: manifest_files,
            backed_up_paths: Vec::new(),
            created_dirs: Vec::new(),
        };
        save_overlay_manifest(&overlay_dir, &manifest)?;
        Ok((manifest, kept))
    })();

    let (manifest, kept) = match applied {
        Ok(pair) => pair,
        Err(reason) => {
            let note = undo.run(old_payload_slot.as_deref(), &aside_files);
            return Err(format!("{reason}{note}"));
        }
    };

    let record = InstalledOverlayRecord {
        id: listing_id.to_string(),
        version: version.to_string(),
        sha256: archive_sha256.to_ascii_lowercase(),
        size_bytes: archive_size,
        enabled: false,
        scanned,
        // The exclusion stays, whatever this install chose. One from before 0.4.0 is on the game
        // folder only.
        excluded_defender: excluded_defender
            || old_record.as_ref().is_some_and(|rec| rec.excluded_defender),
        start_file: normalized_start,
        file_count: u32::try_from(manifest.files.len()).unwrap_or(u32::MAX),
        installed_at: current_iso_timestamp(),
    };
    let mut saved = state::load_state(state_dir);
    saved
        .installed_overlays
        .insert(listing_id.to_string(), record.clone());
    if let Err(reason) = state::save_state(state_dir, &saved) {
        let note = undo.run(old_payload_slot.as_deref(), &aside_files);
        return Err(format!("{reason}{note}"));
    }

    let mut final_record = record;
    if should_enable {
        let gd = valid_game_dir.expect("validated game_dir for enable");
        if let Err(reason) = enable_overlay_in_dirs(overlays_root, gd, state_dir, listing_id, false)
        {
            // An overlay that was on is never left off with its files gone. A new install or
            // a switch-on that fails (a clash) stays installed and off, as before.
            if was_enabled {
                let note = undo.run(old_payload_slot.as_deref(), &aside_files);
                return Err(format!("{reason}{note}"));
            }
            return Err(reason);
        }
        if lost {
            drop_own_backups(&overlay_dir)?;
        }
        if let Some(enabled_record) = state::load_state(state_dir)
            .installed_overlays
            .get(listing_id)
        {
            final_record = enabled_record.clone();
        }
    }

    if let Some(old_payload) = &old_payload_slot {
        let _ = fs::remove_dir_all(old_payload);
    }
    Ok(OverlayInstallReport {
        record: final_record,
        kept,
        waiting_for_player: false,
    })
}

/// After installing over a lost overlay: a file "backed up" on the way that is the overlay's own
/// was left there by the lost install. Without this, switching off would put it back.
fn drop_own_backups(overlay_dir: &Path) -> Result<(), String> {
    let mut manifest = load_overlay_manifest(overlay_dir)?;
    let backup_dir = backup_dir_for(overlay_dir);
    let is_own = |rel: &String| {
        manifest.files.iter().any(|entry| {
            entry.rel_path.eq_ignore_ascii_case(rel)
                && matches!(game_file_state(&backup_dir, rel), GameFile::File(path)
                    if sha256_file_lower(&path).is_ok_and(|hash| same_hash(&hash, &entry.sha256)))
        })
    };
    let (own, others): (Vec<String>, Vec<String>) =
        manifest.backed_up_paths.iter().cloned().partition(is_own);
    if own.is_empty() {
        return Ok(());
    }
    manifest.backed_up_paths = others;
    save_overlay_manifest(overlay_dir, &manifest)?;
    for rel in own {
        let _ = force_remove_file(&join_rel_path(&backup_dir, &rel));
    }
    Ok(())
}

fn old_manifest_version(manifest: &Option<OverlayManifest>) -> String {
    manifest
        .as_ref()
        .map(|m| m.version.clone())
        .unwrap_or_default()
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
        if is_lost(&other_dir) {
            continue;
        }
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

    if is_lost(&overlay_dir) {
        return Err(LOST_FOLDER_MESSAGE.to_string());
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
///
/// A managed file the player changed is first saved into the store (see
/// [`disable_overlay_reporting`]), so switching the overlay on again brings it back.
pub fn disable_overlay_in_dirs(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayOpOutcome, String> {
    disable_overlay_reporting(overlays_root, game_dir, state_dir, listing_id, game_running)
        .map(|(outcome, _)| outcome)
}

/// Puts the game folder back as it was when a switch-off fails half way: every file the
/// switch-off had already handled gets the store's copy again (the player's version, where it
/// was saved), and a restored original that was never the overlay's is removed again.
fn undo_disable(
    game_dir: &Path,
    payload_dir: &Path,
    overlay_dir: &Path,
    manifest: &OverlayManifest,
    handled: &[(usize, bool, bool)],
) {
    for &(index, was_present, restored_backup) in handled.iter().rev() {
        let rel = &manifest.files[index].rel_path;
        let target = join_rel_path(game_dir, rel);
        if was_present {
            if !is_reparse_point(&target) {
                let _ = force_remove_file(&target);
            }
            let _ = copy_file_exact(&join_rel_path(payload_dir, rel), &target);
        } else if restored_backup && !is_reparse_point(&target) {
            let _ = force_remove_file(&target);
        }
    }
    let _ = save_overlay_manifest(overlay_dir, manifest);
}

/// Switches an overlay off and says which of the player's files were saved.
///
/// Nothing is touched until every managed path has been checked. A managed file whose hash
/// differs from the manifest's is the player's: it is copied into the store (it replaces the
/// stored original, the manifest keeps both hashes) and only then removed from the game
/// folder, so nothing the player changed is lost and switching on again brings it back. A file
/// the player already deleted is simply missing. If a file cannot be removed, the files
/// already handled are put back and the overlay stays on.
pub fn disable_overlay_reporting(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<(OverlayOpOutcome, Vec<OverlayKeptFile>), String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    if game_running {
        return Ok((OverlayOpOutcome::GameRunning, Vec::new()));
    }

    let mut saved = state::load_state(state_dir);
    let Some(existing_rec) = saved.installed_overlays.get(listing_id) else {
        return Err("That overlay is not installed.".to_string());
    };
    if !existing_rec.enabled {
        return Ok((OverlayOpOutcome::Done, Vec::new()));
    }

    let canonical_game = validate_game_dir(game_dir)?;
    if is_lost(&overlay_dir) {
        return Err(LOST_FOLDER_MESSAGE.to_string());
    }
    let before = load_overlay_manifest(&overlay_dir)?;
    let mut manifest = before.clone();
    let payload_dir = payload_dir_for(&overlay_dir);
    let backup_dir = backup_dir_for(&overlay_dir);
    ensure_not_reparse_point(&payload_dir)?;
    ensure_not_reparse_point(&backup_dir)?;
    let backed_up_set: HashSet<String> = manifest
        .backed_up_paths
        .iter()
        .map(|p| p.to_ascii_lowercase())
        .collect();

    // Check every path first, so a refusal leaves everything as it was.
    for entry in &manifest.files {
        let rel_path = verify_overlay_rel_path(&entry.rel_path)?;
        let target_path = join_rel_path(game_dir, &rel_path);
        if fs::symlink_metadata(&target_path).is_ok() {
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
        }
    }

    let mut kept: Vec<OverlayKeptFile> = Vec::new();
    // (entry index, a file was there, a backed-up original was put there)
    let mut handled: Vec<(usize, bool, bool)> = Vec::new();
    for index in 0..manifest.files.len() {
        let rel_path = manifest.files[index].rel_path.clone();
        let target_path = join_rel_path(game_dir, &rel_path);
        let present = matches!(game_file_state(game_dir, &rel_path), GameFile::File(_));
        let step = (|| -> Result<bool, String> {
            let mut saved_copy = false;
            if present {
                let entry = &mut manifest.files[index];
                if !entry.sha256.is_empty() && !crate::openrh::is_loader_rewritten(&entry.rel_path)
                {
                    let current = sha256_file_lower(&target_path)?;
                    if !same_hash(&current, &entry.sha256) {
                        replace_file_safely(&target_path, &join_rel_path(&payload_dir, &rel_path))?;
                        let original = entry
                            .original_sha256
                            .take()
                            .unwrap_or_else(|| entry.sha256.clone());
                        entry.size_bytes = fs::metadata(&target_path).map(|m| m.len()).unwrap_or(0);
                        entry.sha256 = current;
                        // The player put the creator's own file back: nothing differs any more.
                        entry.original_sha256 = if same_hash(&original, &entry.sha256) {
                            None
                        } else {
                            Some(original)
                        };
                        saved_copy = true;
                    }
                }
                force_remove_file(&target_path).map_err(|error| {
                    format!("Could not remove overlay file \"{rel_path}\": {error}")
                })?;
            }
            Ok(saved_copy)
        })();
        match step {
            Ok(saved_copy) => {
                handled.push((index, present, false));
                if saved_copy {
                    kept.push(OverlayKeptFile {
                        path: rel_path.clone(),
                        fate: KeptFate::SavedForLater,
                    });
                }
            }
            Err(reason) => {
                // This file is still where it was; only the ones before it were handled.
                undo_disable(game_dir, &payload_dir, &overlay_dir, &manifest, &handled);
                return Err(reason);
            }
        }

        if backed_up_set.contains(&rel_path.to_ascii_lowercase()) {
            let backup_file = join_rel_path(&backup_dir, &rel_path);
            if backup_file.is_file() && !is_reparse_point(&backup_file) {
                if let Err(reason) = copy_file_exact(&backup_file, &target_path) {
                    undo_disable(game_dir, &payload_dir, &overlay_dir, &manifest, &handled);
                    return Err(reason);
                }
                if let Some(last) = handled.last_mut() {
                    last.2 = true;
                }
            }
        }
    }

    // Save what the store now holds, then the switched-off state, before the backups go.
    manifest.backed_up_paths.clear();
    manifest.created_dirs.clear();
    let mut restore_lists = manifest.clone();
    restore_lists.backed_up_paths = before.backed_up_paths.clone();
    restore_lists.created_dirs = before.created_dirs.clone();
    if let Err(reason) = save_overlay_manifest(&overlay_dir, &manifest) {
        undo_disable(
            game_dir,
            &payload_dir,
            &overlay_dir,
            &restore_lists,
            &handled,
        );
        return Err(reason);
    }
    if let Some(rec) = saved.installed_overlays.get_mut(listing_id) {
        rec.enabled = false;
    }
    if let Err(reason) = state::save_state(state_dir, &saved) {
        undo_disable(
            game_dir,
            &payload_dir,
            &overlay_dir,
            &restore_lists,
            &handled,
        );
        return Err(reason);
    }

    // Prune created directories deepest-first, only if completely empty.
    let mut dirs_to_prune = before.created_dirs.clone();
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

    Ok((OverlayOpOutcome::Done, kept))
}

/// Moves the stored copy of `rel` (and every file under `source_root`) into
/// `<kept_root>`, never replacing anything already there.
fn copy_tree_into_kept(source_root: &Path, kept_root: &Path) -> Result<(), String> {
    if !source_root.is_dir() || is_reparse_point(source_root) {
        return Ok(());
    }
    let mut stack = vec![(source_root.to_path_buf(), kept_root.to_path_buf())];
    while let Some((from, to)) = stack.pop() {
        let entries = fs::read_dir(&from)
            .map_err(|error| format!("Could not read a folder to keep: {error}"))?;
        for entry in entries.flatten() {
            let path = entry.path();
            if is_reparse_point(&path) {
                continue;
            }
            let name = entry.file_name();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_dir() {
                stack.push((path, to.join(&name)));
            } else if meta.is_file() {
                let destination = unique_file_path(&to.join(&name));
                copy_file_exact(&path, &destination)?;
            }
        }
    }
    Ok(())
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
    remove_overlay_reporting(overlays_root, game_dir, state_dir, listing_id, game_running)
        .map(|(outcome, _)| outcome)
}

/// Removes an overlay and says which of the player's files were kept.
///
/// Every file the player changed (still in the game folder, or saved earlier into the store)
/// and every copy an update saved in `modified\` is copied to
/// `<overlays root>\_kept\<listing id>\<relative path>` first; if that fails nothing is
/// deleted. Files the player did not change are deleted as before.
pub fn remove_overlay_reporting(
    overlays_root: &Path,
    game_dir: Option<&Path>,
    state_dir: &Path,
    listing_id: &str,
    game_running: bool,
) -> Result<(OverlayOpOutcome, Vec<OverlayKeptFile>), String> {
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    if game_running {
        return Ok((OverlayOpOutcome::GameRunning, Vec::new()));
    }

    let saved = state::load_state(state_dir);
    let is_enabled = saved
        .installed_overlays
        .get(listing_id)
        .is_some_and(|rec| rec.enabled);

    // A lost overlay is only forgotten: its files in the game folder stay, because nothing says
    // any more which ones are its own.
    if is_enabled && !is_lost(&overlay_dir) {
        let gd = game_dir.ok_or_else(|| {
            "Set up your game folder before removing an enabled overlay.".to_string()
        })?;
        match disable_overlay_reporting(overlays_root, gd, state_dir, listing_id, false)?.0 {
            OverlayOpOutcome::Done => {}
            OverlayOpOutcome::GameRunning => {
                return Ok((OverlayOpOutcome::GameRunning, Vec::new()));
            }
        }
    }

    ensure_not_reparse_point(overlays_root)?;
    let mut kept: Vec<OverlayKeptFile> = Vec::new();
    if overlay_dir.exists() {
        ensure_not_reparse_point(&overlay_dir)?;
        let canonical_root = fs::canonicalize(overlays_root)
            .map_err(|error| format!("Could not verify Overlays folder: {error}"))?;
        let canonical_dir = fs::canonicalize(&overlay_dir)
            .map_err(|error| format!("Could not verify overlay folder: {error}"))?;
        if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
            return Err("Refused to remove a path outside Redline's Overlays folder.".to_string());
        }

        // Keep the player's files first. The overlay is off now, so the store holds them.
        // Also hash-check each stored payload file against the manifest before deleting, so a
        // file modified on disk while the overlay was disabled is preserved too rather than
        // silently deleted.
        let payload_dir = payload_dir_for(&overlay_dir);
        let players: Vec<OverlayFileEntry> = load_overlay_manifest(&overlay_dir)
            .map(|manifest| {
                manifest
                    .files
                    .into_iter()
                    .filter(|entry| {
                        let recorded_change =
                            entry.original_sha256.as_deref().is_some_and(|original| {
                                !original.is_empty() && !same_hash(original, &entry.sha256)
                            });
                        if recorded_change {
                            return true;
                        }
                        if entry.sha256.is_empty() {
                            return false;
                        }
                        let source = join_rel_path(&payload_dir, &entry.rel_path);
                        source.is_file()
                            && !is_reparse_point(&source)
                            && sha256_file_lower(&source)
                                .ok()
                                .is_some_and(|disk_hash| !same_hash(&disk_hash, &entry.sha256))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let aside_dir = overlay_dir.join("modified");
        if !players.is_empty() || aside_dir.is_dir() {
            let kept_root = overlays_root.join(KEPT_DIR_NAME);
            ensure_not_reparse_point(&kept_root)?;
            fs::create_dir_all(&kept_root)
                .map_err(|error| format!("Could not create the folder for kept files: {error}"))?;
            ensure_not_reparse_point(&kept_root)?;
            let kept_dir = kept_root.join(listing_id);
            ensure_not_reparse_point(&kept_dir)?;
            for entry in &players {
                let source = join_rel_path(&payload_dir, &entry.rel_path);
                if !source.is_file() || is_reparse_point(&source) {
                    continue;
                }
                let destination = unique_file_path(&join_rel_path(&kept_dir, &entry.rel_path));
                copy_file_exact(&source, &destination)?;
                kept.push(OverlayKeptFile {
                    path: entry.rel_path.clone(),
                    fate: KeptFate::KeptCopy,
                });
            }
            copy_tree_into_kept(&aside_dir, &kept_dir.join("modified"))?;
        }

        fs::remove_dir_all(&overlay_dir)
            .map_err(|error| format!("Could not remove overlay storage folder: {error}"))?;
    }

    let mut refreshed = state::load_state(state_dir);
    refreshed.installed_overlays.remove(listing_id);
    state::save_state(state_dir, &refreshed)?;

    Ok((OverlayOpOutcome::Done, kept))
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
    fn check_and_repair_bring_back_only_missing_files() {
        let dir = TestDir::new("check-repair");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());
        let zip = dir.path().join("reshade.zip");
        write_overlay_zip(
            &zip,
            &[
                ("dxgi.dll", b"dxgi"),
                ("ReShade.ini", b"shipped"),
                ("shaders/deep/one.fx", b"one"),
            ],
        );
        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "crow.reshade",
            "6.9.0",
            &"a".repeat(64),
            50,
            &zip,
            None,
            false,
            false,
            true,
            false,
        )
        .expect("install");
        let check =
            || check_overlay_files(&overlays_root, &game_dir, &state_dir, "crow.reshade").unwrap();
        assert_eq!(check().total, 3);
        assert!(check().missing.is_empty() && check().changed.is_empty());

        // Two files are taken away and the player changed the third.
        fs::remove_file(game_dir.join("dxgi.dll")).unwrap();
        fs::remove_dir_all(game_dir.join("shaders")).unwrap();
        fs::write(game_dir.join("ReShade.ini"), b"mine").unwrap();
        let found = check();
        assert_eq!(found.missing, vec!["dxgi.dll", "shaders/deep/one.fx"]);
        assert_eq!(found.changed, vec!["ReShade.ini"]);
        assert!(!found.needs_download);

        let running =
            repair_overlay_files(&overlays_root, &game_dir, &state_dir, "crow.reshade", true);
        assert_eq!(running.unwrap_err(), "Close the game first.");
        let after =
            repair_overlay_files(&overlays_root, &game_dir, &state_dir, "crow.reshade", false)
                .expect("repair");
        assert!(after.missing.is_empty());
        assert_eq!(fs::read(game_dir.join("dxgi.dll")).unwrap(), b"dxgi");
        assert_eq!(
            fs::read(game_dir.join("shaders/deep/one.fx")).unwrap(),
            b"one"
        );
        assert_eq!(fs::read(game_dir.join("ReShade.ini")).unwrap(), b"mine");

        // Gone from Redline's copy too: the repair says that a download is needed.
        fs::remove_file(game_dir.join("dxgi.dll")).unwrap();
        fs::remove_file(overlays_root.join("crow.reshade/payload/dxgi.dll")).unwrap();
        let after =
            repair_overlay_files(&overlays_root, &game_dir, &state_dir, "crow.reshade", false)
                .expect("repair without a copy");
        assert_eq!(after.missing, vec!["dxgi.dll"]);
        assert!(after.needs_download);

        // The same version again brings everything back.
        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "crow.reshade",
            "6.9.0",
            &"a".repeat(64),
            50,
            &zip,
            None,
            false,
            false,
            true,
            false,
        )
        .expect("install again");
        assert!(check().missing.is_empty());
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
        assert_eq!(
            overlay_conflict_id(&conflict).as_deref(),
            Some("crow.reshade-a")
        );
        assert_eq!(overlay_conflict_id("Could not back up \"dxgi.dll\"."), None);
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
                original_sha256: None,
            }],
            backed_up_paths: Vec::new(),
            created_dirs: Vec::new(),
        };
        save_overlay_manifest(&overlay_dir, &manifest).expect("save tampered manifest");
        assert!(load_overlay_manifest(&overlay_dir).is_err());
    }

    // ------------------------------------------------------------ update, disable, remove

    struct Rig {
        dir: TestDir,
        overlays_root: PathBuf,
        state_dir: PathBuf,
        game_dir: PathBuf,
    }

    impl Rig {
        fn new(label: &str) -> Self {
            let dir = TestDir::new(label);
            let overlays_root = dir.path().join("Overlays");
            let state_dir = dir.path().join("State");
            let game_dir = make_game_dir(dir.path());
            Self {
                dir,
                overlays_root,
                state_dir,
                game_dir,
            }
        }

        fn zip(&self, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
            let path = self.dir.path().join(name);
            write_overlay_zip(&path, entries);
            path
        }

        fn update(
            &self,
            id: &str,
            version: &str,
            zip: &Path,
            enable_after: bool,
            automatic: bool,
        ) -> Result<OverlayInstallReport, String> {
            install_overlay_update(
                &self.overlays_root,
                Some(&self.game_dir),
                &self.state_dir,
                id,
                version,
                &format!("{:0>64}", version.replace('.', "")),
                10,
                zip,
                None,
                false,
                false,
                enable_after,
                false,
                automatic,
            )
        }

        fn install(&self, id: &str, version: &str, zip: &Path) -> OverlayInstallReport {
            self.update(id, version, zip, true, false).expect("install")
        }

        fn disable(&self, id: &str) -> Vec<OverlayKeptFile> {
            let (outcome, kept) = disable_overlay_reporting(
                &self.overlays_root,
                &self.game_dir,
                &self.state_dir,
                id,
                false,
            )
            .expect("disable");
            assert_eq!(outcome, OverlayOpOutcome::Done);
            kept
        }

        fn enable(&self, id: &str) {
            enable_overlay_in_dirs(
                &self.overlays_root,
                &self.game_dir,
                &self.state_dir,
                id,
                false,
            )
            .expect("enable");
        }

        fn remove(&self, id: &str) -> Vec<OverlayKeptFile> {
            remove_overlay_reporting(
                &self.overlays_root,
                Some(&self.game_dir),
                &self.state_dir,
                id,
                false,
            )
            .expect("remove")
            .1
        }

        fn read_game(&self, rel: &str) -> Vec<u8> {
            fs::read(join_rel_path(&self.game_dir, rel)).expect("read game file")
        }

        fn write_game(&self, rel: &str, bytes: &[u8]) {
            let path = join_rel_path(&self.game_dir, rel);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("make parent");
            }
            fs::write(path, bytes).expect("write game file");
        }

        fn has_game(&self, rel: &str) -> bool {
            join_rel_path(&self.game_dir, rel).exists()
        }

        fn overlay_dir(&self, id: &str) -> PathBuf {
            self.overlays_root.join(id)
        }

        fn record(&self, id: &str) -> InstalledOverlayRecord {
            state::load_state(&self.state_dir)
                .installed_overlays
                .get(id)
                .cloned()
                .expect("record")
        }

        fn manifest(&self, id: &str) -> OverlayManifest {
            load_overlay_manifest(&self.overlay_dir(id)).expect("manifest")
        }

        fn modified(&self, id: &str) -> Vec<String> {
            overlay_modified_files(&self.overlays_root, &self.game_dir, &self.state_dir, id)
                .expect("modified files")
        }

        fn stored(&self, id: &str, rel: &str) -> Vec<u8> {
            fs::read(join_rel_path(&payload_dir_for(&self.overlay_dir(id)), rel))
                .expect("stored file")
        }
    }

    const RS: &str = "reshade-test.overlay";

    fn fate_of(kept: &[OverlayKeptFile], path: &str) -> Option<KeptFate> {
        kept.iter().find(|k| k.path == path).map(|k| k.fate)
    }

    fn reshade_v1(rig: &Rig) -> PathBuf {
        rig.zip(
            "v1.zip",
            &[("dxgi.dll", b"dxgi-1"), ("ReShade.ini", b"ini-default")],
        )
    }

    #[test]
    fn a_bad_zip_leaves_the_old_overlay_on_and_its_files_in_place() {
        let rig = Rig::new("bad-zip");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");

        let bad = rig.dir.path().join("bad.zip");
        fs::write(&bad, b"this is not a zip file").expect("write bad zip");
        let error = rig
            .update(RS, "2.0.0", &bad, false, false)
            .expect_err("bad zip");
        assert!(error.to_lowercase().contains("zip"), "got: {error}");

        assert!(rig.record(RS).enabled);
        assert_eq!(rig.record(RS).version, "1.0.0");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-1");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.manifest(RS).version, "1.0.0");
        assert_eq!(rig.stored(RS, "dxgi.dll"), b"dxgi-1");
        let leftovers: Vec<_> = fs::read_dir(&rig.overlays_root)
            .expect("list overlays root")
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.'))
            .collect();
        assert!(leftovers.is_empty(), "staging must be cleaned up");

        // An update after a failed update works as if the failure never happened.
        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-2");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.record(RS).version, "2.0.0");
    }

    #[test]
    fn an_overlay_whose_own_folder_is_gone_can_be_brought_back_or_forgotten() {
        let rig = Rig::new("lost-folder");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        fs::remove_dir_all(rig.overlay_dir(RS)).expect("lose the folder");

        let found = check_overlay_files(&rig.overlays_root, &rig.game_dir, &rig.state_dir, RS)
            .expect("check");
        assert!(found.needs_download && found.missing.is_empty());
        assert_eq!(found.total, 2);
        // It says why it can't be switched, and it doesn't stand in another overlay's way.
        let off =
            disable_overlay_in_dirs(&rig.overlays_root, &rig.game_dir, &rig.state_dir, RS, false);
        assert!(off.unwrap_err().contains("Check files"));
        let other = rig.zip("other.zip", &[("other.dll", b"other")]);
        rig.install("other.overlay", "1.0.0", &other);

        // By itself nothing happens; asked for, the same version brings it back.
        let waits = rig.update(RS, "1.0.0", &v1, false, true).expect("auto");
        assert!(waits.waiting_for_player);
        rig.update(RS, "1.0.0", &v1, false, false).expect("again");
        assert!(rig.record(RS).enabled);
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-1");
        rig.disable(RS);
        assert!(!rig.has_game("dxgi.dll"), "its own file is no original");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");

        // Lost once more, it can be taken off the list.
        rig.enable(RS);
        fs::remove_dir_all(rig.overlay_dir(RS)).expect("lose the folder again");
        rig.remove(RS);
        assert!(
            !state::load_state(&rig.state_dir)
                .installed_overlays
                .contains_key(RS)
        );
        assert!(rig.has_game("dxgi.dll"));
    }

    #[test]
    fn a_failed_switch_on_after_the_switch_off_puts_the_old_overlay_back() {
        let rig = Rig::new("failed-enable");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        // A plain file where the new version needs a folder: switching it on must fail.
        rig.write_game("extra", b"not a folder");

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("extra/thing.dll", b"thing")],
        );
        let error = rig
            .update(RS, "2.0.0", &v2, false, false)
            .expect_err("must fail");
        assert!(error.contains("switched on again"), "got: {error}");

        let record = rig.record(RS);
        assert!(record.enabled, "the old overlay is on again");
        assert_eq!(record.version, "1.0.0");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-1");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.read_game("extra"), b"not a folder");
        assert_eq!(rig.manifest(RS).version, "1.0.0");
        assert_eq!(rig.stored(RS, "dxgi.dll"), b"dxgi-1");
        assert!(!rig.overlay_dir(RS).join("modified").exists());
    }

    #[test]
    fn an_unchanged_file_of_the_player_stays_and_the_rest_updates() {
        let rig = Rig::new("keep-same");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        assert_eq!(rig.modified(RS), vec!["ReShade.ini".to_string()]);

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::KeptInPlace)
        );
        assert!(report.record.enabled);
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-2");
        assert!(!rig.overlay_dir(RS).join("modified").exists());

        // Recorded as managed with the player's hash, and the creator's hash is remembered.
        let entry = rig
            .manifest(RS)
            .files
            .into_iter()
            .find(|f| f.rel_path == "ReShade.ini")
            .expect("entry");
        assert_eq!(entry.sha256, sha256_hex(b"player-ini"));
        assert_eq!(entry.original_sha256, Some(sha256_hex(b"ini-default")));
        assert!(rig.modified(RS).is_empty(), "no longer counts as modified");

        // Switching off and on keeps the player's settings.
        assert!(rig.disable(RS).is_empty());
        assert!(!rig.has_game("ReShade.ini"));
        rig.enable(RS);
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");

        // A third version with the same file keeps it again.
        let v3 = rig.zip(
            "v3.zip",
            &[("dxgi.dll", b"dxgi-3"), ("ReShade.ini", b"ini-default")],
        );
        let report = rig
            .update(RS, "3.0.0", &v3, false, false)
            .expect("update 3");
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::KeptInPlace)
        );
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
    }

    #[test]
    fn a_changed_file_is_moved_aside_when_the_new_version_differs() {
        let rig = Rig::new("move-aside");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");

        let v2 = rig.zip(
            "v2.zip",
            &[
                ("dxgi.dll", b"dxgi-2"),
                ("ReShade.ini", b"ini-new-defaults"),
            ],
        );
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::MovedAside)
        );
        assert_eq!(rig.read_game("ReShade.ini"), b"ini-new-defaults");
        assert_eq!(
            fs::read(
                rig.overlay_dir(RS)
                    .join("modified")
                    .join("1.0.0")
                    .join("ReShade.ini")
            )
            .expect("saved copy"),
            b"player-ini"
        );
        assert!(rig.modified(RS).is_empty());
    }

    #[test]
    fn a_changed_file_the_new_version_drops_is_saved_not_deleted_and_an_unchanged_one_goes() {
        let rig = Rig::new("dropped");
        let v1 = rig.zip(
            "v1.zip",
            &[
                ("dxgi.dll", b"dxgi-1"),
                ("shaders/mine.fx", b"fx-1"),
                ("shaders/other.fx", b"other-1"),
            ],
        );
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("shaders/mine.fx", b"fx-player");

        let v2 = rig.zip("v2.zip", &[("dxgi.dll", b"dxgi-2")]);
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(
            fate_of(&report.kept, "shaders/mine.fx"),
            Some(KeptFate::MovedAside)
        );
        assert!(!rig.has_game("shaders/mine.fx"));
        assert!(
            !rig.has_game("shaders/other.fx"),
            "unchanged file is deleted"
        );
        assert!(!rig.has_game("shaders"), "empty folder is pruned");
        assert_eq!(
            fs::read(
                rig.overlay_dir(RS)
                    .join("modified")
                    .join("1.0.0")
                    .join("shaders")
                    .join("mine.fx")
            )
            .expect("saved copy in a subfolder"),
            b"fx-player"
        );
    }

    #[test]
    fn a_file_the_player_deleted_is_missing_not_modified_and_comes_back_with_the_update() {
        let rig = Rig::new("deleted");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        fs::remove_file(rig.game_dir.join("ReShade.ini")).expect("player deletes it");
        assert!(rig.modified(RS).is_empty());

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-new")],
        );
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert!(report.kept.is_empty());
        assert_eq!(rig.read_game("ReShade.ini"), b"ini-new");
        assert!(!rig.overlay_dir(RS).join("modified").exists());
    }

    #[test]
    fn a_disabled_overlay_updates_in_the_store_and_stays_off() {
        let rig = Rig::new("disabled-update");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        let saved = rig.disable(RS);
        assert_eq!(
            fate_of(&saved, "ReShade.ini"),
            Some(KeptFate::SavedForLater)
        );
        assert_eq!(rig.modified(RS), vec!["ReShade.ini".to_string()]);

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert!(!report.record.enabled);
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::KeptInPlace)
        );
        assert!(
            !rig.has_game("dxgi.dll"),
            "a disabled overlay stays out of the game folder"
        );
        assert_eq!(rig.stored(RS, "dxgi.dll"), b"dxgi-2");
        assert_eq!(rig.stored(RS, "ReShade.ini"), b"player-ini");

        rig.enable(RS);
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-2");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
    }

    #[test]
    fn a_player_file_saved_while_disabled_is_moved_aside_when_the_new_file_differs() {
        let rig = Rig::new("disabled-aside");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        rig.disable(RS);

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-new")],
        );
        let report = rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::MovedAside)
        );
        assert_eq!(rig.stored(RS, "ReShade.ini"), b"ini-new");
        assert_eq!(
            fs::read(rig.overlay_dir(RS).join("modified/1.0.0/ReShade.ini")).expect("saved"),
            b"player-ini"
        );
        assert!(!report.record.enabled);
    }

    #[test]
    fn switching_off_saves_the_players_file_into_the_store_and_on_brings_it_back() {
        let rig = Rig::new("disable-saves");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");

        let kept = rig.disable(RS);
        assert_eq!(kept.len(), 1);
        assert_eq!(fate_of(&kept, "ReShade.ini"), Some(KeptFate::SavedForLater));
        assert!(!rig.has_game("ReShade.ini"));
        assert!(!rig.has_game("dxgi.dll"));
        assert_eq!(rig.stored(RS, "ReShade.ini"), b"player-ini");
        let entry = rig
            .manifest(RS)
            .files
            .into_iter()
            .find(|f| f.rel_path == "ReShade.ini")
            .expect("entry");
        assert_eq!(entry.sha256, sha256_hex(b"player-ini"));
        assert_eq!(entry.original_sha256, Some(sha256_hex(b"ini-default")));

        rig.enable(RS);
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");

        // Putting the creator's own file back clears the difference.
        rig.write_game("ReShade.ini", b"ini-default");
        rig.disable(RS);
        let entry = rig
            .manifest(RS)
            .files
            .into_iter()
            .find(|f| f.rel_path == "ReShade.ini")
            .expect("entry");
        assert_eq!(entry.sha256, sha256_hex(b"ini-default"));
        assert_eq!(entry.original_sha256, None);
    }

    #[test]
    fn a_file_the_loader_rewrites_is_never_taken_for_the_players() {
        const CONFIG: &str = "MelonLoader/Dependencies/Il2CppAssemblyGenerator/Config.cfg";
        let rig = Rig::new("loader-rewrites");
        let zip = rig.dir.path().join("openrh.zip");
        write_overlay_zip(&zip, &[("winhttp.dll", b"proxy"), (CONFIG, b"shipped")]);
        rig.install("openrh", "0.3.0", &zip);
        rig.write_game(CONFIG, b"rewritten at the first start");

        assert!(rig.modified("openrh").is_empty());
        assert!(rig.disable("openrh").is_empty());
        assert!(!rig.has_game(CONFIG));
        assert_eq!(rig.stored("openrh", CONFIG), b"shipped");
        rig.enable("openrh");
        assert_eq!(rig.read_game(CONFIG), b"shipped");
        rig.write_game(CONFIG, b"rewritten again");
        assert!(rig.remove("openrh").is_empty());
        assert!(!rig.has_game(CONFIG));
    }

    #[test]
    fn remove_keeps_the_players_files_in_the_kept_folder_and_deletes_the_rest() {
        let rig = Rig::new("remove-keeps");
        let v1 = rig.zip(
            "v1.zip",
            &[
                ("dxgi.dll", b"dxgi-1"),
                ("ReShade.ini", b"ini-default"),
                ("reshade-shaders/Shaders/BEV.fx", b"fx-1"),
            ],
        );
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        rig.write_game("reshade-shaders/Shaders/BEV.fx", b"fx-player");

        let kept = rig.remove(RS);
        assert_eq!(kept.len(), 2);
        assert_eq!(fate_of(&kept, "ReShade.ini"), Some(KeptFate::KeptCopy));
        assert_eq!(
            fate_of(&kept, "reshade-shaders/Shaders/BEV.fx"),
            Some(KeptFate::KeptCopy)
        );
        let kept_dir = rig.overlays_root.join("_kept").join(RS);
        assert_eq!(
            fs::read(kept_dir.join("ReShade.ini")).expect("kept ini"),
            b"player-ini"
        );
        assert_eq!(
            fs::read(kept_dir.join("reshade-shaders/Shaders/BEV.fx")).expect("kept fx"),
            b"fx-player"
        );
        assert!(!rig.has_game("dxgi.dll"));
        assert!(!rig.has_game("ReShade.ini"));
        assert!(!rig.overlay_dir(RS).exists());
        assert!(
            !state::load_state(&rig.state_dir)
                .installed_overlays
                .contains_key(RS)
        );
        assert!(
            !kept_dir.join("dxgi.dll").exists(),
            "unchanged files are not kept"
        );
    }

    #[test]
    fn remove_of_a_disabled_overlay_keeps_what_was_saved_and_what_an_update_set_aside() {
        let rig = Rig::new("remove-disabled");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-new")],
        );
        rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        rig.write_game("ReShade.ini", b"player-ini-2");
        rig.disable(RS);

        let kept = rig.remove(RS);
        assert_eq!(fate_of(&kept, "ReShade.ini"), Some(KeptFate::KeptCopy));
        let kept_dir = rig.overlays_root.join("_kept").join(RS);
        assert_eq!(
            fs::read(kept_dir.join("ReShade.ini")).expect("kept"),
            b"player-ini-2"
        );
        assert_eq!(
            fs::read(kept_dir.join("modified/1.0.0/ReShade.ini")).expect("earlier copy"),
            b"player-ini"
        );

        // A second removal never replaces what is already kept.
        let v3 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v3);
        rig.write_game("ReShade.ini", b"player-ini-3");
        rig.remove(RS);
        assert_eq!(
            fs::read(kept_dir.join("ReShade.ini")).expect("still there"),
            b"player-ini-2"
        );
        assert_eq!(
            fs::read(kept_dir.join("ReShade (2).ini")).expect("second copy"),
            b"player-ini-3"
        );
    }

    #[test]
    fn read_only_files_are_saved_and_replaced_without_error() {
        let rig = Rig::new("readonly");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        let ini = rig.game_dir.join("ReShade.ini");
        let mut perms = fs::metadata(&ini).expect("meta").permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(true);
        fs::set_permissions(&ini, perms).expect("make read-only");

        // Same file in the new version: the read-only copy stays.
        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        rig.update(RS, "2.0.0", &v2, false, false)
            .expect("update keeps");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");

        // A different file in the next version: it is set aside and replaced.
        let v3 = rig.zip(
            "v3.zip",
            &[("dxgi.dll", b"dxgi-3"), ("ReShade.ini", b"ini-new")],
        );
        rig.update(RS, "3.0.0", &v3, false, false)
            .expect("update moves aside");
        assert_eq!(rig.read_game("ReShade.ini"), b"ini-new");
        assert_eq!(
            fs::read(rig.overlay_dir(RS).join("modified/2.0.0/ReShade.ini")).expect("copy"),
            b"player-ini"
        );

        // Switching off and removing work with a read-only game file too.
        let ini = rig.game_dir.join("ReShade.ini");
        rig.write_game("ReShade.ini", b"player-ini-4");
        let mut perms = fs::metadata(&ini).expect("meta").permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(true);
        fs::set_permissions(&ini, perms).expect("make read-only");
        rig.disable(RS);
        assert!(!rig.has_game("ReShade.ini"));
        rig.enable(RS);
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini-4");
        rig.remove(RS);
        assert!(!rig.has_game("ReShade.ini"));
    }

    #[test]
    fn an_update_that_clashes_with_another_enabled_overlay_changes_nothing() {
        let rig = Rig::new("update-clash");
        let a1 = rig.zip("a1.zip", &[("a.dll", b"a-1"), ("ReShade.ini", b"ini")]);
        rig.install("crow.alpha", "1.0.0", &a1);
        let b1 = rig.zip("b1.zip", &[("b.dll", b"b-1")]);
        rig.install("other.beta", "1.0.0", &b1);
        rig.write_game("ReShade.ini", b"player-ini");

        // Alpha's next version wants a file that beta already manages.
        let a2 = rig.zip(
            "a2.zip",
            &[("a.dll", b"a-2"), ("B.DLL", b"takes-beta-path")],
        );
        let error = rig
            .update("crow.alpha", "2.0.0", &a2, false, false)
            .expect_err("clash");
        assert!(is_overlay_conflict_error(&error), "got: {error}");
        assert!(rig.record("crow.alpha").enabled);
        assert_eq!(rig.record("crow.alpha").version, "1.0.0");
        assert_eq!(rig.read_game("a.dll"), b"a-1");
        assert_eq!(rig.read_game("b.dll"), b"b-1");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
    }

    #[test]
    fn an_update_is_refused_while_the_game_runs_and_touches_nothing() {
        let rig = Rig::new("update-running");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.write_game("ReShade.ini", b"player-ini");
        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-new")],
        );
        for automatic in [false, true] {
            let result = install_overlay_update(
                &rig.overlays_root,
                Some(&rig.game_dir),
                &rig.state_dir,
                RS,
                "2.0.0",
                &"2".repeat(64),
                10,
                &v2,
                None,
                false,
                false,
                false,
                true,
                automatic,
            );
            assert!(result.is_err());
        }
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-1");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.record(RS).version, "1.0.0");
        assert!(rig.record(RS).enabled);
    }

    #[test]
    fn an_automatic_update_waits_when_a_changed_file_would_be_moved_aside() {
        let rig = Rig::new("auto-waits");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);

        // Nothing changed by the player: it updates.
        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        let report = rig
            .update(RS, "2.0.0", &v2, false, true)
            .expect("auto update");
        assert!(!report.waiting_for_player);
        assert_eq!(report.record.version, "2.0.0");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-2");

        // Changed and the new file is the same: it updates and keeps the player's file.
        rig.write_game("ReShade.ini", b"player-ini");
        let v3 = rig.zip(
            "v3.zip",
            &[("dxgi.dll", b"dxgi-3"), ("ReShade.ini", b"ini-default")],
        );
        let report = rig
            .update(RS, "3.0.0", &v3, false, true)
            .expect("auto update 3");
        assert!(!report.waiting_for_player);
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-3");

        // Changed and the new file differs: nothing is touched, the update waits.
        let v4 = rig.zip(
            "v4.zip",
            &[("dxgi.dll", b"dxgi-4"), ("ReShade.ini", b"ini-other")],
        );
        let report = rig
            .update(RS, "4.0.0", &v4, false, true)
            .expect("auto waits");
        assert!(report.waiting_for_player);
        assert_eq!(report.record.version, "3.0.0");
        assert_eq!(rig.record(RS).version, "3.0.0");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-3");
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert!(rig.record(RS).enabled);

        // The player's own Update then does it, and sets the file aside.
        let report = rig.update(RS, "4.0.0", &v4, false, false).expect("manual");
        assert_eq!(
            fate_of(&report.kept, "ReShade.ini"),
            Some(KeptFate::MovedAside)
        );
        assert_eq!(rig.read_game("ReShade.ini"), b"ini-other");
    }

    #[test]
    fn an_update_keeps_the_original_a_new_file_replaced_and_restores_it_on_disable() {
        let rig = Rig::new("update-backup");
        rig.write_game("dxgi.dll", b"unmanaged-original");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-1");

        let v2 = rig.zip(
            "v2.zip",
            &[("dxgi.dll", b"dxgi-2"), ("ReShade.ini", b"ini-default")],
        );
        rig.update(RS, "2.0.0", &v2, false, false).expect("update");
        assert_eq!(rig.read_game("dxgi.dll"), b"dxgi-2");
        rig.disable(RS);
        assert_eq!(rig.read_game("dxgi.dll"), b"unmanaged-original");
    }

    #[test]
    fn modified_files_lists_only_changed_files_and_skips_missing_ones() {
        let rig = Rig::new("modified-list");
        let v1 = rig.zip(
            "v1.zip",
            &[
                ("dxgi.dll", b"dxgi-1"),
                ("ReShade.ini", b"ini-default"),
                ("shaders/a.fx", b"a"),
            ],
        );
        rig.install(RS, "1.0.0", &v1);
        assert!(rig.modified(RS).is_empty());
        rig.write_game("ReShade.ini", b"player-ini");
        fs::remove_file(rig.game_dir.join("shaders/a.fx")).expect("delete");
        assert_eq!(rig.modified(RS), vec!["ReShade.ini".to_string()]);
        // Nothing was changed by looking.
        assert_eq!(rig.read_game("ReShade.ini"), b"player-ini");
        assert!(
            overlay_modified_files(&rig.overlays_root, &rig.game_dir, &rig.state_dir, "nope.id")
                .is_err()
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_junction_in_the_game_folder_is_never_followed_out() {
        let rig = Rig::new("junction");
        let v1 = rig.zip("v1.zip", &[("Mods/a.dll", b"a-1"), ("dxgi.dll", b"d-1")]);
        rig.install(RS, "1.0.0", &v1);

        // The player replaces Mods\ with a junction to a folder elsewhere.
        let outside = rig.dir.path().join("Outside");
        fs::create_dir_all(&outside).expect("outside");
        fs::write(outside.join("a.dll"), b"outside-file").expect("outside file");
        fs::remove_dir_all(rig.game_dir.join("Mods")).expect("remove Mods");
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(rig.game_dir.join("Mods"))
            .arg(&outside)
            .output();
        let Ok(output) = made else { return };
        if !output.status.success() {
            return;
        }

        assert!(rig.modified(RS).is_empty(), "never read through a junction");
        let v2 = rig.zip("v2.zip", &[("Mods/a.dll", b"a-2"), ("dxgi.dll", b"d-2")]);
        assert!(rig.update(RS, "2.0.0", &v2, false, false).is_err());
        assert!(rig.record(RS).enabled);
        assert_eq!(rig.read_game("dxgi.dll"), b"d-1");
        assert_eq!(
            fs::read(outside.join("a.dll")).expect("outside file survives"),
            b"outside-file"
        );
        assert!(rig.remove_attempt_is_refused());
        assert_eq!(
            fs::read(outside.join("a.dll")).expect("outside file survives remove"),
            b"outside-file"
        );
    }

    #[cfg(windows)]
    impl Rig {
        fn remove_attempt_is_refused(&self) -> bool {
            remove_overlay_reporting(
                &self.overlays_root,
                Some(&self.game_dir),
                &self.state_dir,
                RS,
                false,
            )
            .is_err()
        }
    }

    #[test]
    fn the_kept_folder_name_cannot_be_an_overlay_id() {
        let root = Path::new("Overlays");
        assert!(overlay_dir_for(root, KEPT_DIR_NAME).is_err());
        assert!(overlay_dir_for(root, "crow.reshade").is_ok());
    }

    #[test]
    fn plan_update_tells_unchanged_creator_files_from_changed_ones() {
        let change = |rel: &str, original: &str| PlayerChange {
            rel_path: rel.to_string(),
            player_sha256: "p".repeat(64),
            original_sha256: original.repeat(64),
        };
        let new_file = |rel: &str, sha: &str| ExtractedEntry {
            rel_path: rel.to_string(),
            sha256: sha.repeat(64),
            size_bytes: 1,
        };
        let plan = plan_update(
            &[
                change("A.ini", "a"),
                change("b.ini", "b"),
                change("c.ini", "c"),
            ],
            &[new_file("a.INI", "a"), new_file("b.ini", "x")],
        );
        assert_eq!(plan.keep.len(), 1);
        assert_eq!(plan.keep[0].1, "a.INI");
        assert_eq!(
            plan.aside
                .iter()
                .map(|c| c.rel_path.as_str())
                .collect::<Vec<_>>(),
            vec!["b.ini", "c.ini"]
        );
    }

    #[test]
    fn remove_hash_checks_disabled_payload_files_and_handles_older_manifests_without_sha256() {
        let rig = Rig::new("remove-hash-check");
        let v1 = reshade_v1(&rig);
        rig.install(RS, "1.0.0", &v1);
        rig.disable(RS);

        // Player edits the stored payload copy directly while the overlay is disabled so its
        // SHA-256 differs from the manifest without original_sha256 being set yet.
        let stored_ini = payload_dir_for(&rig.overlay_dir(RS)).join("ReShade.ini");
        fs::write(&stored_ini, b"player-edited-while-disabled").expect("edit stored file");

        let kept = rig.remove(RS);
        assert_eq!(fate_of(&kept, "ReShade.ini"), Some(KeptFate::KeptCopy));
        assert_eq!(fate_of(&kept, "dxgi.dll"), None);
        let kept_dir = rig.overlays_root.join("_kept").join(RS);
        assert_eq!(
            fs::read(kept_dir.join("ReShade.ini")).expect("kept edited payload"),
            b"player-edited-while-disabled"
        );
        assert!(!kept_dir.join("dxgi.dll").exists());

        // Older manifest without a per-file sha256 field loads and removes cleanly.
        rig.install(RS, "1.0.0", &v1);
        let legacy_json = serde_json::json!({
            "id": RS,
            "version": "1.0.0",
            "archiveSha256": "a".repeat(64),
            "files": [
                { "relPath": "dxgi.dll", "sizeBytes": 6 },
                { "relPath": "ReShade.ini", "sizeBytes": 11 }
            ],
            "backedUpPaths": [],
            "createdDirs": []
        });
        fs::write(
            rig.overlay_dir(RS).join(OVERLAY_MANIFEST_FILE),
            serde_json::to_string_pretty(&legacy_json).expect("json"),
        )
        .expect("write legacy manifest");
        let legacy_kept = rig.remove(RS);
        assert!(legacy_kept.is_empty());
        assert!(!rig.has_game("dxgi.dll"));
        assert!(!rig.has_game("ReShade.ini"));
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        use sha2::Digest;
        use sha2::Sha256;
        let digest = Sha256::digest(bytes);
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }
}
