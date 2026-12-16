//! SHA-256 of the `.wotwmod` files in `Mods\`, worked out once and remembered.
//!
//! The interface recognises a mod only by the SHA-256 of its file, never by the id or name
//! inside it (both can be faked). Files run from a few MB to about 5 GB, so a hash is never
//! taken while the window waits: the snapshot reports a file whose hash is not known yet as
//! pending, [`hash_pending_files`] fills the gaps one file at a time on a background thread,
//! and each result is saved in `state.json` (`fileHashes`) with the size and modified time it
//! was taken at. A file is hashed again only when its name, size or modified time changes.
//! Mods Redline installs itself are recorded from the hash it already verified at download.

use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::state;
use crate::state::FileHashRecord;
use crate::state::LauncherState;

use super::cache::is_lower_sha256_hex;
use super::cache::sha256_file_lower;
use super::scanner::DiskMod;
use super::scanner::mods_dir_for;
use super::scanner::scan_mods_dir;

/// Event the interface listens to: some file hashes were worked out in the background, so
/// the list of installed mods should be read again.
pub const MODS_HASHED_EVENT: &str = "redline://mods-hashed";

/// How often one file is tried again when it changes while it is being read.
const MAX_ATTEMPTS_PER_FILE: u8 = 3;

/// The key a file's record is kept under: its lower-case file name (Windows ignores case).
pub fn file_key(path: &Path) -> Option<String> {
    path.file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
}

fn record_matches(record: &FileHashRecord, size_bytes: u64, modified_secs: u64) -> bool {
    record.size_bytes == size_bytes
        && record.modified_secs == modified_secs
        && is_lower_sha256_hex(&record.sha256.to_ascii_lowercase())
}

/// The remembered SHA-256 of a `.wotwmod` file, or `None` when it is a folder or has not been
/// hashed at its present size and modified time (the hash is then pending). The Defender scan
/// record, which also holds a hash taken at install, is read as a second source.
pub fn recorded_hash(disk_mod: &DiskMod, saved: &LauncherState) -> Option<String> {
    if disk_mod.is_folder {
        return None;
    }
    if let Some(record) = file_key(&disk_mod.path).and_then(|key| saved.file_hashes.get(&key))
        && record_matches(record, disk_mod.size_bytes, disk_mod.modified_secs)
    {
        return Some(record.sha256.to_ascii_lowercase());
    }
    if let Some(record) = saved.scanned_mods.get(&disk_mod.manifest.id)
        && record.size_bytes == disk_mod.size_bytes
        && record.modified_secs == disk_mod.modified_secs
    {
        let lower = record.sha256.to_ascii_lowercase();
        if is_lower_sha256_hex(&lower) {
            return Some(lower);
        }
    }
    None
}

/// Remembers the hash of a file Redline just wrote (the one it verified during the download).
pub fn remember_file_hash(
    saved: &mut LauncherState,
    path: &Path,
    sha256: &str,
    size_bytes: u64,
    modified_secs: u64,
) {
    let Some(key) = file_key(path) else { return };
    saved.file_hashes.insert(
        key,
        FileHashRecord {
            sha256: sha256.to_ascii_lowercase(),
            size_bytes,
            modified_secs,
        },
    );
}

/// Forgets the records of files that are no longer in `Mods\` (removed, renamed or replaced).
fn drop_records_of_missing_files(saved: &mut LauncherState, present: &BTreeSet<String>) -> bool {
    let before = saved.file_hashes.len();
    saved.file_hashes.retain(|key, _| present.contains(key));
    saved.file_hashes.len() != before
}

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let meta = fs::symlink_metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    Some((meta.len(), modified))
}

/// True when some `.wotwmod` file in `Mods\` has no remembered hash yet.
pub fn has_pending_files(data_dir: &Path, saved: &LauncherState) -> bool {
    scan_mods_dir(&mods_dir_for(data_dir))
        .map(|mods| {
            mods.iter()
                .any(|entry| !entry.is_folder && recorded_hash(entry, saved).is_none())
        })
        .unwrap_or(false)
}

/// Hashes every `.wotwmod` in `Mods\` that has no up-to-date record, one file at a time, and
/// saves each result at once so a long file never holds back the short ones before it.
/// `on_hashed` runs after each save. Records of files that are gone are dropped. A file that
/// cannot be read is skipped; a file that changes while it is read is tried again, at most
/// [`MAX_ATTEMPTS_PER_FILE`] times. Returns how many files were hashed.
pub fn hash_pending_files<F>(data_dir: &Path, state_dir: &Path, mut on_hashed: F) -> usize
where
    F: FnMut(),
{
    let mods_dir = mods_dir_for(data_dir);
    let mut attempts: BTreeMap<String, u8> = BTreeMap::new();
    let mut hashed = 0usize;

    while let Ok(disk_mods) = scan_mods_dir(&mods_dir) {
        let saved = state::load_state(state_dir);

        let present: BTreeSet<String> = disk_mods
            .iter()
            .filter(|entry| !entry.is_folder)
            .filter_map(|entry| file_key(&entry.path))
            .collect();

        let next = disk_mods.iter().find(|entry| {
            !entry.is_folder
                && recorded_hash(entry, &saved).is_none()
                && file_key(&entry.path).is_some_and(|key| {
                    attempts.get(&key).copied().unwrap_or(0) < MAX_ATTEMPTS_PER_FILE
                })
        });
        let Some(next) = next else {
            // Nothing left to hash: tidy the records of files that are gone.
            let _guard = state::lock_state_writes();
            let mut latest = state::load_state(state_dir);
            if drop_records_of_missing_files(&mut latest, &present) {
                let _ = state::save_state(state_dir, &latest);
            }
            break;
        };
        let Some(key) = file_key(&next.path) else {
            break;
        };
        *attempts.entry(key.clone()).or_insert(0) += 1;

        let Ok(sha256) = sha256_file_lower(&next.path) else {
            continue;
        };
        // A file replaced or still being copied while it was read says nothing: try it again.
        if file_stamp(&next.path) != Some((next.size_bytes, next.modified_secs)) {
            continue;
        }

        {
            let _guard = state::lock_state_writes();
            let mut latest = state::load_state(state_dir);
            remember_file_hash(
                &mut latest,
                &next.path,
                &sha256,
                next.size_bytes,
                next.modified_secs,
            );
            drop_records_of_missing_files(&mut latest, &present);
            if state::save_state(state_dir, &latest).is_err() {
                break;
            }
        }
        hashed += 1;
        on_hashed();
    }

    hashed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mods::scanner::ModManifest;
    use std::io::Write as _;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;
    use zip::write::SimpleFileOptions;

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "redline-hashing-test-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn write_mod(path: &Path, id: &str, payload: &[u8]) {
        let file = fs::File::create(path).expect("create mod file");
        let mut writer = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default();
        writer.start_file("mod.json", options).expect("start");
        writer
            .write_all(format!(r#"{{"id":"{id}","version":"1.0.0"}}"#).as_bytes())
            .expect("write manifest");
        writer.start_file("payload.bin", options).expect("start");
        writer.write_all(payload).expect("write payload");
        writer.finish().expect("finish");
    }

    fn disk_mod_for(path: &Path, id: &str) -> DiskMod {
        let (size_bytes, modified_secs) = file_stamp(path).expect("stamp");
        DiskMod {
            path: path.to_path_buf(),
            is_folder: false,
            size_bytes,
            modified_secs,
            manifest: ModManifest {
                id: id.to_string(),
                ..ModManifest::default()
            },
        }
    }

    #[test]
    fn a_record_counts_only_while_name_size_and_time_match() {
        let dir = TempDir::new("record");
        let path = dir.0.join("A.Mod.wotwmod");
        write_mod(&path, "a.mod", b"one");
        let entry = disk_mod_for(&path, "a.mod");
        let sha = "ab".repeat(32);

        let mut saved = LauncherState::default();
        assert_eq!(recorded_hash(&entry, &saved), None);

        remember_file_hash(
            &mut saved,
            &path,
            &sha.to_ascii_uppercase(),
            entry.size_bytes,
            entry.modified_secs,
        );
        assert_eq!(recorded_hash(&entry, &saved), Some(sha.clone()));

        // A file replaced in place changes its size or time: the record no longer counts.
        let mut changed = entry.clone();
        changed.size_bytes += 1;
        assert_eq!(recorded_hash(&changed, &saved), None);
        let mut touched = entry.clone();
        touched.modified_secs += 1;
        assert_eq!(recorded_hash(&touched, &saved), None);

        // A renamed file has no record under its new name (it is hashed again, once).
        let renamed = dir.0.join("other-name.wotwmod");
        fs::rename(&path, &renamed).expect("rename");
        assert_eq!(
            recorded_hash(&disk_mod_for(&renamed, "a.mod"), &saved),
            None
        );
    }

    #[test]
    fn a_folder_has_no_hash_and_a_bad_record_is_ignored() {
        let dir = TempDir::new("folder");
        let path = dir.0.join("a.mod.wotwmod");
        write_mod(&path, "a.mod", b"one");
        let mut entry = disk_mod_for(&path, "a.mod");
        let mut saved = LauncherState::default();
        remember_file_hash(
            &mut saved,
            &path,
            "not a hash",
            entry.size_bytes,
            entry.modified_secs,
        );
        assert_eq!(recorded_hash(&entry, &saved), None);

        let sha = "cd".repeat(32);
        remember_file_hash(
            &mut saved,
            &path,
            &sha,
            entry.size_bytes,
            entry.modified_secs,
        );
        entry.is_folder = true;
        assert_eq!(recorded_hash(&entry, &saved), None);
    }

    #[test]
    fn the_defender_scan_record_is_a_second_source_for_a_file_without_its_own_record() {
        let dir = TempDir::new("scan-record");
        let path = dir.0.join("a.mod.wotwmod");
        write_mod(&path, "a.mod", b"one");
        let entry = disk_mod_for(&path, "a.mod");
        let sha = "ef".repeat(32);
        let mut saved = LauncherState::default();
        saved.scanned_mods.insert(
            "a.mod".to_string(),
            crate::state::ScannedModRecord {
                sha256: sha.clone(),
                size_bytes: entry.size_bytes,
                modified_secs: entry.modified_secs,
            },
        );
        assert_eq!(recorded_hash(&entry, &saved), Some(sha));
    }

    #[test]
    fn hashing_fills_the_gaps_once_and_drops_records_of_files_that_are_gone() {
        let dir = TempDir::new("pass");
        let data_dir = dir.0.join("data");
        let state_dir = dir.0.join("state");
        let mods_dir = mods_dir_for(&data_dir);
        fs::create_dir_all(&mods_dir).expect("mods dir");
        let first = mods_dir.join("first.wotwmod");
        let second = mods_dir.join("second.wotwmod");
        write_mod(&first, "first.mod", b"first payload");
        write_mod(&second, "second.mod", b"second payload");
        // A folder-style mod is never hashed.
        let folder = mods_dir.join("folder-mod");
        fs::create_dir_all(&folder).expect("folder mod");
        fs::write(folder.join("mod.json"), r#"{"id":"folder.mod"}"#).expect("manifest");

        let mut stale = LauncherState::default();
        stale.file_hashes.insert(
            "gone.wotwmod".to_string(),
            FileHashRecord {
                sha256: "00".repeat(32),
                size_bytes: 1,
                modified_secs: 1,
            },
        );
        state::save_state(&state_dir, &stale).expect("save");

        let saved = state::load_state(&state_dir);
        assert!(has_pending_files(&data_dir, &saved));

        let mut calls = 0;
        let hashed = hash_pending_files(&data_dir, &state_dir, || calls += 1);
        assert_eq!(hashed, 2);
        assert_eq!(calls, 2);

        let saved = state::load_state(&state_dir);
        assert!(!has_pending_files(&data_dir, &saved));
        assert_eq!(
            saved
                .file_hashes
                .get("first.wotwmod")
                .map(|r| r.sha256.clone()),
            Some(sha256_file_lower(&first).expect("hash"))
        );
        assert!(saved.file_hashes.contains_key("second.wotwmod"));
        assert!(!saved.file_hashes.contains_key("gone.wotwmod"));
        assert!(!saved.file_hashes.contains_key("folder-mod"));

        // A second pass has nothing to do: the files are not read again.
        assert_eq!(hash_pending_files(&data_dir, &state_dir, || {}), 0);

        // A file replaced in place is hashed again, and only that one.
        write_mod(&first, "first.mod", b"a different and longer payload");
        let hashed = hash_pending_files(&data_dir, &state_dir, || {});
        assert_eq!(hashed, 1);
        let saved = state::load_state(&state_dir);
        assert_eq!(
            saved
                .file_hashes
                .get("first.wotwmod")
                .map(|r| r.sha256.clone()),
            Some(sha256_file_lower(&first).expect("hash"))
        );
    }

    #[test]
    fn two_files_with_the_same_bytes_get_the_same_hash() {
        let dir = TempDir::new("twins");
        let data_dir = dir.0.join("data");
        let state_dir = dir.0.join("state");
        let mods_dir = mods_dir_for(&data_dir);
        fs::create_dir_all(&mods_dir).expect("mods dir");
        let a = mods_dir.join("a.wotwmod");
        write_mod(&a, "same.mod", b"identical");
        fs::copy(&a, mods_dir.join("copy-of-a.wotwmod")).expect("copy");

        assert_eq!(hash_pending_files(&data_dir, &state_dir, || {}), 2);
        let saved = state::load_state(&state_dir);
        assert_eq!(
            saved.file_hashes["a.wotwmod"].sha256,
            saved.file_hashes["copy-of-a.wotwmod"].sha256
        );
    }
}
