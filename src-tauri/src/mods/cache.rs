//! Safe `PackageCache\v1` inspection, cleaning, and pre-download free-space
//! checks (FIRST-BUILD-SPEC F10).
//!
//! Only direct children of `<LocalLow>\FlipSwitch Games\War of the Worlds\WotWMods\PackageCache\v1`
//! that pass all four safety predicates are ever counted or removed:
//! 1. Folder name is exactly 64 lowercase ASCII hex characters (`[0-9a-f]{64}`).
//! 2. Entry is NOT a symlink, NTFS junction, or Windows reparse point.
//! 3. Entry is a real directory.
//! 4. Entry contains `.wotwmod-cache.json` directly inside it as a regular,
//!    non-symlink file.

use std::collections::BTreeSet;
use std::fs;
use std::io::Read as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::state::LauncherState;

use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::scanner::mods_dir_for;
use super::scanner::scan_mods_dir;

/// Threshold above which Redline surfaces a >10 GiB PackageCache warning notice (F10).
pub const CACHE_WARN_THRESHOLD_BYTES: u64 = 10 * 1024 * 1024 * 1024;

/// Required marker file proving a `v1/<sha>` directory belongs to the game's PackageCache.
pub const CACHE_MARKER_FILE: &str = ".wotwmod-cache.json";

/// Summary of `WotWMods\PackageCache\v1` usage and reclaimable space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStatus {
    pub total_bytes: u64,
    pub reclaimable_bytes: u64,
    pub entry_count: u32,
    pub reclaimable_count: u32,
    pub over_threshold: bool,
    pub threshold_bytes: u64,
    pub auto_clean: bool,
    /// `false` when `PackageCache\v1` does not exist (the game has not imported a mod yet).
    pub available: bool,
}

/// Result of cleaning unused `PackageCache\v1` entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CleanCacheResult {
    Cleaned {
        freed_bytes: u64,
        removed_count: u32,
        status: CacheStatus,
    },
    GameRunning {
        status: CacheStatus,
    },
    NothingToClean {
        status: CacheStatus,
    },
    Error {
        reason: String,
    },
}

/// Structured warning returned when available disk space is below 2x the download size (F10).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LowDiskSpaceInfo {
    pub available_bytes: u64,
    pub required_bytes: u64,
}

/// Returns `<data_dir>\WotWMods\PackageCache\v1`.
pub fn package_cache_v1_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("WotWMods").join("PackageCache").join("v1")
}

/// Returns `true` iff `name` is exactly 64 lowercase ASCII hex characters (`[0-9a-f]{64}`).
pub fn is_lower_sha256_hex(name: &str) -> bool {
    name.len() == 64
        && name
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Returns `true` when `total_bytes` exceeds [`CACHE_WARN_THRESHOLD_BYTES`] (10 GiB).
pub fn is_over_threshold(total_bytes: u64) -> bool {
    total_bytes > CACHE_WARN_THRESHOLD_BYTES
}

#[derive(Debug, Clone)]
struct VerifiedCacheEntry {
    hash: String,
    path: PathBuf,
    size_bytes: u64,
}

fn ensure_cache_ancestors_safe(data_dir: &Path) -> Result<(), String> {
    let wotw_mods = data_dir.join("WotWMods");
    let package_cache = wotw_mods.join("PackageCache");
    let v1 = package_cache.join("v1");
    ensure_not_reparse_point(data_dir)?;
    ensure_not_reparse_point(&wotw_mods)?;
    ensure_not_reparse_point(&package_cache)?;
    ensure_not_reparse_point(&v1)?;
    Ok(())
}

/// Verifies all four F10 safety predicates on a single direct child of `PackageCache\v1`.
fn is_verified_cache_entry_dir(child: &Path, name: &str) -> bool {
    if !is_lower_sha256_hex(name) {
        return false;
    }
    if is_reparse_point(child) {
        return false;
    }
    let Ok(meta) = fs::symlink_metadata(child) else {
        return false;
    };
    if !meta.is_dir() {
        return false;
    }
    let marker = child.join(CACHE_MARKER_FILE);
    if is_reparse_point(&marker) {
        return false;
    }
    let Ok(marker_meta) = fs::symlink_metadata(&marker) else {
        return false;
    };
    marker_meta.is_file()
}

/// Sums regular file sizes inside `root` without ever following symlinks or junctions.
fn dir_size_bytes(root: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        if is_reparse_point(&dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if is_reparse_point(&path) {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                stack.push(path);
            }
        }
    }

    total
}

fn enumerate_verified_cache_entries(data_dir: &Path) -> Result<Vec<VerifiedCacheEntry>, String> {
    ensure_cache_ancestors_safe(data_dir)?;
    let v1_dir = package_cache_v1_dir(data_dir);
    let dir_meta = match fs::symlink_metadata(&v1_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Could not inspect PackageCache folder: {error}")),
    };
    if !dir_meta.is_dir() {
        return Ok(Vec::new());
    }

    let entries = fs::read_dir(&v1_dir)
        .map_err(|error| format!("Could not read PackageCache folder: {error}"))?;

    let mut verified = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !is_verified_cache_entry_dir(&path, &name) {
            continue;
        }
        let size_bytes = dir_size_bytes(&path);
        verified.push(VerifiedCacheEntry {
            hash: name,
            path,
            size_bytes,
        });
    }

    verified.sort_by(|a, b| a.hash.cmp(&b.hash));
    Ok(verified)
}

/// Computes lowercase SHA-256 hex digest of a regular file without following symlinks.
pub(crate) fn sha256_file_lower(path: &Path) -> Result<String, String> {
    if is_reparse_point(path) {
        return Err("Refused to hash a symlink or junction file.".to_string());
    }
    let meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Could not inspect file for hashing: {error}"))?;
    if !meta.is_file() {
        return Err("Target path is not a regular file.".to_string());
    }
    let mut file = fs::File::open(path)
        .map_err(|error| format!("Could not open file for hashing: {error}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|error| format!("Could not read file for hashing: {error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(out)
}

/// Collects lowercase SHA-256 hashes of all currently installed `.wotwmod` files in `Mods\`.
///
/// Uses the remembered hash (`saved.file_hashes`, or the Defender scan record) as a fast path
/// when the file's size and modified time still match. Otherwise it asks for the hash through
/// `hashing::sha256_shared`, which reads the file only if the background thread has not.
pub fn collect_installed_mod_hashes(
    data_dir: &Path,
    saved: &LauncherState,
) -> Result<BTreeSet<String>, String> {
    let mods_dir = mods_dir_for(data_dir);
    let disk_mods = scan_mods_dir(&mods_dir)?;
    let mut hashes = BTreeSet::new();
    let mut seen_paths: BTreeSet<PathBuf> = BTreeSet::new();

    for disk_mod in &disk_mods {
        if disk_mod.is_folder {
            continue;
        }
        seen_paths.insert(disk_mod.path.clone());
        if let Some(known) = super::hashing::recorded_hash(disk_mod, saved) {
            hashes.insert(known);
            continue;
        }
        // Shared with the background hashing thread: a file it is reading is waited for and a
        // file it has read is not read again. A mod that cannot be hashed must never make its
        // cache entry look unused.
        hashes.insert(super::hashing::sha256_shared(
            &disk_mod.path,
            disk_mod.size_bytes,
            disk_mod.modified_secs,
        )?);
    }

    // Be conservative: a `.wotwmod` the scanner skipped (unreadable `mod.json`) still
    // keeps its cache entry.
    if let Ok(entries) = fs::read_dir(&mods_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let is_wotwmod = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("wotwmod"));
            if !is_wotwmod || seen_paths.contains(&path) || is_reparse_point(&path) {
                continue;
            }
            if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
                hashes.insert(sha256_file_lower(&path)?);
            }
        }
    }

    Ok(hashes)
}

/// Inspects `WotWMods\PackageCache\v1` and reports total & reclaimable usage.
pub fn inspect_package_cache(
    data_dir: &Path,
    saved: &LauncherState,
) -> Result<CacheStatus, String> {
    let installed_hashes = collect_installed_mod_hashes(data_dir, saved)?;
    let entries = enumerate_verified_cache_entries(data_dir)?;

    let mut total_bytes: u64 = 0;
    let mut reclaimable_bytes: u64 = 0;
    let mut entry_count: u32 = 0;
    let mut reclaimable_count: u32 = 0;

    for entry in &entries {
        total_bytes = total_bytes.saturating_add(entry.size_bytes);
        entry_count = entry_count.saturating_add(1);
        if !installed_hashes.contains(&entry.hash) {
            reclaimable_bytes = reclaimable_bytes.saturating_add(entry.size_bytes);
            reclaimable_count = reclaimable_count.saturating_add(1);
        }
    }

    Ok(CacheStatus {
        total_bytes,
        reclaimable_bytes,
        entry_count,
        reclaimable_count,
        over_threshold: is_over_threshold(total_bytes),
        threshold_bytes: CACHE_WARN_THRESHOLD_BYTES,
        auto_clean: saved.cache_auto_clean,
        available: fs::symlink_metadata(package_cache_v1_dir(data_dir))
            .is_ok_and(|meta| meta.is_dir()),
    })
}

/// Deletes verified unused `PackageCache\v1\<sha>` folders.
///
/// - Refuses while `game_running` is true (`CleanCacheResult::GameRunning`).
/// - Always keeps hashes of currently installed `.wotwmod` files.
/// - When `include_previous` is true (auto-clean mode), also keeps hashes listed
///   in `saved.previous_mod_hashes` so rollback remains instant.
pub fn clean_package_cache(
    data_dir: &Path,
    saved: &LauncherState,
    include_previous: bool,
    game_running: bool,
) -> Result<CleanCacheResult, String> {
    if game_running {
        let status = inspect_package_cache(data_dir, saved)?;
        return Ok(CleanCacheResult::GameRunning { status });
    }

    let mut keep_hashes = collect_installed_mod_hashes(data_dir, saved)?;
    if include_previous {
        for prev_hash in saved.previous_mod_hashes.values() {
            let lower = prev_hash.to_ascii_lowercase();
            if is_lower_sha256_hex(&lower) {
                keep_hashes.insert(lower);
            }
        }
    }

    let entries = enumerate_verified_cache_entries(data_dir)?;
    let v1_dir = package_cache_v1_dir(data_dir);
    let mut freed_bytes: u64 = 0;
    let mut removed_count: u32 = 0;

    for entry in &entries {
        if keep_hashes.contains(&entry.hash) {
            continue;
        }
        if entry.path.parent() != Some(v1_dir.as_path()) {
            continue;
        }
        // Re-verify all four safety predicates immediately before deletion.
        if !is_verified_cache_entry_dir(&entry.path, &entry.hash) {
            continue;
        }
        match fs::remove_dir_all(&entry.path) {
            Ok(()) => {
                freed_bytes = freed_bytes.saturating_add(entry.size_bytes);
                removed_count = removed_count.saturating_add(1);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(format!("Could not remove cached mod data: {error}"));
            }
        }
    }

    let status = inspect_package_cache(data_dir, saved)?;
    if removed_count == 0 {
        return Ok(CleanCacheResult::NothingToClean { status });
    }
    Ok(CleanCacheResult::Cleaned {
        freed_bytes,
        removed_count,
        status,
    })
}

/// Returns free bytes available to the current user on the volume containing `path`.
///
/// Walks up `path.ancestors()` until an existing directory is found.
#[cfg(windows)]
pub fn available_disk_bytes(path: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let existing = path.ancestors().find(|candidate| candidate.exists())?;
    let mut wide: Vec<u16> = existing.as_os_str().encode_wide().collect();
    wide.push(0);

    let mut free_bytes_to_caller: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_bytes_to_caller,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Some(free_bytes_to_caller)
    } else {
        None
    }
}

#[cfg(not(windows))]
pub fn available_disk_bytes(_path: &Path) -> Option<u64> {
    None
}

/// Pure free-space check: returns `Some(LowDiskSpaceInfo)` when `available < size_bytes * 2`.
pub fn check_free_space_with_available(
    available: Option<u64>,
    size_bytes: u64,
) -> Option<LowDiskSpaceInfo> {
    let available_bytes = available?;
    let required_bytes = size_bytes.saturating_mul(2);
    if available_bytes < required_bytes {
        Some(LowDiskSpaceInfo {
            available_bytes,
            required_bytes,
        })
    } else {
        None
    }
}

/// Checks whether `target_dir`'s volume has at least `2 * size_bytes` free (F10).
pub fn check_free_space_for_download(
    target_dir: &Path,
    size_bytes: u64,
) -> Option<LowDiskSpaceInfo> {
    check_free_space_with_available(available_disk_bytes(target_dir), size_bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;
    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-cache-test-{label}-{pid}-{id}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp dir");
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

    fn write_test_wotwmod(path: &Path, mod_id: &str, payload: &[u8]) -> String {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        writer.start_file("mod.json", opts).expect("start mod.json");
        let manifest = format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0"}}"#);
        writer
            .write_all(manifest.as_bytes())
            .expect("write mod.json");
        writer.start_file("data.bin", opts).expect("start data.bin");
        writer.write_all(payload).expect("write data");
        let bytes = writer.finish().expect("finish zip").into_inner();
        fs::write(path, bytes).expect("write wotwmod");
        sha256_file_lower(path).expect("hash wotwmod")
    }

    fn seed_cache_entry(v1_dir: &Path, name: &str, with_marker: bool, payload_len: usize) {
        let dir = v1_dir.join(name);
        fs::create_dir_all(&dir).expect("create cache entry dir");
        if with_marker {
            fs::write(dir.join(CACHE_MARKER_FILE), b"{}").expect("write marker");
        }
        fs::write(dir.join("bundle.bin"), vec![0x5a; payload_len]).expect("write bundle");
    }

    #[test]
    fn sha256_hex_validation_accepts_only_64_lowercase_hex() {
        assert!(is_lower_sha256_hex(&"0123456789abcdef".repeat(4)));
        assert!(!is_lower_sha256_hex(&"0123456789ABCDEF".repeat(4)));
        assert!(!is_lower_sha256_hex(&"a".repeat(63)));
        assert!(!is_lower_sha256_hex(&"a".repeat(65)));
        assert!(!is_lower_sha256_hex(&format!("{}g", "a".repeat(63))));
        assert!(!is_lower_sha256_hex("../escape"));
    }

    #[test]
    fn inspect_and_clean_skip_unverified_folders_and_respect_game_running() {
        let dir = TempDir::new("safety");
        let data_dir = dir.path();
        let mods_dir = mods_dir_for(data_dir);
        let v1_dir = package_cache_v1_dir(data_dir);
        fs::create_dir_all(&mods_dir).expect("create Mods");
        fs::create_dir_all(&v1_dir).expect("create v1");

        let current_hash = write_test_wotwmod(
            &mods_dir.join("active.mod.wotwmod"),
            "active.mod",
            b"current-payload",
        );
        let unused_hash = "b".repeat(64);
        let no_marker_hash = "c".repeat(64);
        let non_hex_name = "not-a-sha-folder";

        seed_cache_entry(&v1_dir, &current_hash, true, 1_000);
        seed_cache_entry(&v1_dir, &unused_hash, true, 2_000);
        seed_cache_entry(&v1_dir, &no_marker_hash, false, 5_000);
        seed_cache_entry(&v1_dir, non_hex_name, true, 7_000);

        let saved = LauncherState::default();
        let status = inspect_package_cache(data_dir, &saved).expect("inspect");
        // Only the two valid entries (current + unused) are counted.
        assert_eq!(status.entry_count, 2);
        assert_eq!(status.reclaimable_count, 1);
        assert_eq!(status.total_bytes, 1_002 + 2_002);
        assert_eq!(status.reclaimable_bytes, 2_002);
        assert!(!status.over_threshold);

        // Refuses while game is running; nothing deleted.
        let blocked = clean_package_cache(data_dir, &saved, false, true).expect("clean running");
        assert!(matches!(blocked, CleanCacheResult::GameRunning { .. }));
        assert!(v1_dir.join(&unused_hash).is_dir());

        // Manual clean deletes only unused_hash and never touches current_hash, no_marker_hash, or non_hex_name.
        let cleaned = clean_package_cache(data_dir, &saved, false, false).expect("clean manual");
        match cleaned {
            CleanCacheResult::Cleaned {
                freed_bytes,
                removed_count,
                status,
            } => {
                assert_eq!(removed_count, 1);
                assert_eq!(freed_bytes, 2_002);
                assert_eq!(status.entry_count, 1);
                assert_eq!(status.reclaimable_count, 0);
                assert_eq!(status.reclaimable_bytes, 0);
            }
            other => panic!("expected Cleaned, got {other:?}"),
        }
        assert!(v1_dir.join(&current_hash).is_dir());
        assert!(!v1_dir.join(&unused_hash).exists());
        assert!(v1_dir.join(&no_marker_hash).is_dir());
        assert!(v1_dir.join(non_hex_name).is_dir());
    }

    #[test]
    fn auto_clean_keeps_previous_mod_hash_while_manual_clean_removes_it() {
        let dir = TempDir::new("auto-vs-manual");
        let data_dir = dir.path();
        let mods_dir = mods_dir_for(data_dir);
        let v1_dir = package_cache_v1_dir(data_dir);
        fs::create_dir_all(&mods_dir).expect("create Mods");
        fs::create_dir_all(&v1_dir).expect("create v1");

        let current_hash = write_test_wotwmod(
            &mods_dir.join("test.mod.wotwmod"),
            "test.mod",
            b"v2-payload",
        );
        let previous_hash = "d".repeat(64);
        let ancient_hash = "e".repeat(64);

        seed_cache_entry(&v1_dir, &current_hash, true, 500);
        seed_cache_entry(&v1_dir, &previous_hash, true, 600);
        seed_cache_entry(&v1_dir, &ancient_hash, true, 700);

        let mut saved = LauncherState {
            cache_auto_clean: true,
            ..LauncherState::default()
        };
        saved
            .previous_mod_hashes
            .insert("test.mod".to_string(), previous_hash.clone());

        // Auto-clean keeps current + previous, removes ancient only.
        let auto_res = clean_package_cache(data_dir, &saved, true, false).expect("auto clean");
        match auto_res {
            CleanCacheResult::Cleaned { removed_count, .. } => assert_eq!(removed_count, 1),
            other => panic!("expected Cleaned, got {other:?}"),
        }
        assert!(v1_dir.join(&current_hash).is_dir());
        assert!(v1_dir.join(&previous_hash).is_dir());
        assert!(!v1_dir.join(&ancient_hash).exists());

        // Manual clean removes previous as well, leaving only current.
        let manual_res = clean_package_cache(data_dir, &saved, false, false).expect("manual clean");
        match manual_res {
            CleanCacheResult::Cleaned { removed_count, .. } => assert_eq!(removed_count, 1),
            other => panic!("expected Cleaned, got {other:?}"),
        }
        assert!(v1_dir.join(&current_hash).is_dir());
        assert!(!v1_dir.join(&previous_hash).exists());
    }

    #[test]
    fn threshold_and_low_disk_space_helpers_enforce_10gb_and_2x_rules() {
        assert!(!is_over_threshold(CACHE_WARN_THRESHOLD_BYTES));
        assert!(is_over_threshold(CACHE_WARN_THRESHOLD_BYTES + 1));

        let low = check_free_space_with_available(Some(999), 500).expect("below 2x");
        assert_eq!(low.available_bytes, 999);
        assert_eq!(low.required_bytes, 1_000);

        assert!(check_free_space_with_available(Some(1_000), 500).is_none());
        assert!(check_free_space_with_available(None, 500).is_none());
    }

    #[test]
    fn missing_cache_folder_reports_unavailable_and_nothing_to_clean() {
        let dir = TempDir::new("missing-v1");
        let saved = LauncherState::default();

        let status = inspect_package_cache(dir.path(), &saved).expect("inspect missing");
        assert!(!status.available);
        assert_eq!(status.entry_count, 0);
        assert_eq!(status.total_bytes, 0);

        let res = clean_package_cache(dir.path(), &saved, false, false).expect("clean missing");
        assert!(matches!(res, CleanCacheResult::NothingToClean { .. }));
    }

    #[test]
    fn unreadable_wotwmod_in_mods_folder_still_keeps_its_cache_entry() {
        let dir = TempDir::new("skipped-mod");
        let data_dir = dir.path();
        let mods_dir = mods_dir_for(data_dir);
        let v1_dir = package_cache_v1_dir(data_dir);
        fs::create_dir_all(&mods_dir).expect("create Mods");
        fs::create_dir_all(&v1_dir).expect("create v1");

        // Not a ZIP, so the scanner skips it, but the game may still have imported it.
        let broken = mods_dir.join("broken.wotwmod");
        fs::write(&broken, b"not-a-zip").expect("write broken");
        let broken_hash = sha256_file_lower(&broken).expect("hash broken");
        seed_cache_entry(&v1_dir, &broken_hash, true, 100);
        seed_cache_entry(&v1_dir, &"9".repeat(64), true, 100);

        let saved = LauncherState::default();
        let res = clean_package_cache(data_dir, &saved, false, false).expect("clean");
        match res {
            CleanCacheResult::Cleaned { removed_count, .. } => assert_eq!(removed_count, 1),
            other => panic!("expected Cleaned, got {other:?}"),
        }
        assert!(v1_dir.join(&broken_hash).is_dir());
    }

    #[test]
    fn previous_hashes_that_are_not_valid_hex_are_ignored_by_the_keep_set() {
        let dir = TempDir::new("bad-previous");
        let data_dir = dir.path();
        let v1_dir = package_cache_v1_dir(data_dir);
        fs::create_dir_all(mods_dir_for(data_dir)).expect("create Mods");
        fs::create_dir_all(&v1_dir).expect("create v1");
        let unused = "f".repeat(64);
        seed_cache_entry(&v1_dir, &unused, true, 10);

        let mut saved = LauncherState::default();
        saved
            .previous_mod_hashes
            .insert("a.mod".to_string(), "../../escape".to_string());
        let res = clean_package_cache(data_dir, &saved, true, false).expect("auto clean");
        assert!(matches!(res, CleanCacheResult::Cleaned { .. }));
        assert!(!v1_dir.join(&unused).exists());
    }

    #[test]
    fn cache_results_serialize_with_the_interface_tags() {
        let status = CacheStatus {
            total_bytes: 3,
            reclaimable_bytes: 2,
            entry_count: 2,
            reclaimable_count: 1,
            over_threshold: false,
            threshold_bytes: CACHE_WARN_THRESHOLD_BYTES,
            auto_clean: false,
            available: true,
        };
        let status_json = serde_json::to_value(&status).expect("serialize status");
        assert_eq!(status_json["totalBytes"], 3);
        assert_eq!(status_json["reclaimableCount"], 1);
        assert_eq!(status_json["overThreshold"], false);
        assert_eq!(status_json["available"], true);

        let cleaned = serde_json::to_value(CleanCacheResult::Cleaned {
            freed_bytes: 2,
            removed_count: 1,
            status: status.clone(),
        })
        .expect("serialize cleaned");
        assert_eq!(cleaned["outcome"], "cleaned");
        assert_eq!(cleaned["freedBytes"], 2);
        assert_eq!(cleaned["removedCount"], 1);

        let running = serde_json::to_value(CleanCacheResult::GameRunning {
            status: status.clone(),
        })
        .expect("serialize running");
        assert_eq!(running["outcome"], "gameRunning");
        let nothing = serde_json::to_value(CleanCacheResult::NothingToClean { status })
            .expect("serialize nothing");
        assert_eq!(nothing["outcome"], "nothingToClean");
        let error = serde_json::to_value(CleanCacheResult::Error {
            reason: "no".to_string(),
        })
        .expect("serialize error");
        assert_eq!(error["outcome"], "error");
        assert_eq!(error["reason"], "no");
    }
}
