//! Standalone Tool installation, safe ZIP extraction (shared with overlays),
//! verified Open / Open folder, and clean removal (FIRST-BUILD-SPEC F14).
//!
//! Standalone tools unpack strictly under `%LOCALAPPDATA%\Redline\Tools\<toolId>\`.
//! Redline never executes anything during installation and never accepts raw paths
//! from the interface (F13).

use std::collections::HashSet;
use std::fs;
use std::io::BufWriter;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use serde::Deserialize;
use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::catalogue::is_valid_mod_id;
use crate::reports::current_iso_timestamp;
use crate::state;
use crate::state::InstalledToolRecord;

use super::scanner::ensure_not_reparse_point;

/// Maximum number of entries allowed inside a Tool or Overlay ZIP archive.
pub const MAX_ZIP_ENTRIES: usize = 4_096;

/// Maximum uncompressed size of any single file inside a Tool or Overlay ZIP (4 GiB).
pub const MAX_ZIP_SINGLE_ENTRY_BYTES: u64 = 4 * 1024 * 1024 * 1024;

/// Maximum total uncompressed size across all entries in a Tool or Overlay ZIP (16 GiB).
pub const MAX_ZIP_TOTAL_BYTES: u64 = 16 * 1024 * 1024 * 1024;

/// Minimum uncompressed entry size at which compression-ratio enforcement activates (64 MiB).
pub const RATIO_CHECK_MIN_BYTES: u64 = 64 * 1024 * 1024;

/// Maximum allowed uncompressed:compressed ratio for large entries (1000:1).
pub const MAX_COMPRESSION_RATIO: u64 = 1_000;

static TEMP_DIR_NONCE: AtomicU64 = AtomicU64::new(1);

/// Controls mode-specific ZIP entry validation rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZipExtractMode {
    /// Standalone tool unpacked into `%LOCALAPPDATA%\Redline\Tools\<id>\`.
    Tool,
    /// Game-folder overlay unpacked into `%LOCALAPPDATA%\Redline\Overlays\<id>\payload\`.
    Overlay,
}

/// Metadata recorded for each file extracted from a verified ZIP archive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedEntry {
    pub rel_path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

/// RAII cleanup guard for a temporary extraction directory.
pub(crate) struct TempDirGuard {
    path: Option<PathBuf>,
}

impl TempDirGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    pub(crate) fn path(&self) -> &Path {
        self.path.as_deref().expect("temp dir guard still armed")
    }

    pub(crate) fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_dir_all(path);
        }
    }
}

/// Removes a folder on drop when nothing is left in it.
pub(crate) struct EmptyDirGuard(PathBuf);

impl EmptyDirGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self(path)
    }
}

impl Drop for EmptyDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

pub(crate) fn next_temp_nonce() -> String {
    let seq = TEMP_DIR_NONCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("{pid}-{seq}")
}

/// Resolves `%LOCALAPPDATA%` on Windows using `SHGetKnownFolderPath(FOLDERID_LocalAppData)`,
/// falling back to the `LOCALAPPDATA` environment variable.
pub fn resolve_local_app_data_dir() -> Result<PathBuf, String> {
    if let Some(local) = known_local_app_data_dir() {
        return Ok(local);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA")
        && !local.is_empty()
    {
        return Ok(PathBuf::from(local));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE")
        && !profile.is_empty()
    {
        return Ok(PathBuf::from(profile).join("AppData").join("Local"));
    }
    Err("Could not locate the local application data folder.".to_string())
}

#[cfg(windows)]
fn known_local_app_data_dir() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt as _;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::FOLDERID_LocalAppData;
    use windows_sys::Win32::UI::Shell::SHGetKnownFolderPath;

    let mut raw_ptr: *mut u16 = std::ptr::null_mut();
    let hr = unsafe {
        SHGetKnownFolderPath(
            &FOLDERID_LocalAppData,
            0,
            std::ptr::null_mut(),
            &mut raw_ptr,
        )
    };
    if hr != 0 || raw_ptr.is_null() {
        if !raw_ptr.is_null() {
            unsafe { CoTaskMemFree(raw_ptr as *const std::ffi::c_void) };
        }
        return None;
    }

    let mut len = 0usize;
    unsafe {
        while *raw_ptr.add(len) != 0 {
            len += 1;
        }
    }
    let slice = unsafe { std::slice::from_raw_parts(raw_ptr, len) };
    let path = OsString::from_wide(slice);
    unsafe { CoTaskMemFree(raw_ptr as *const std::ffi::c_void) };

    if path.is_empty() {
        None
    } else {
        Some(PathBuf::from(path))
    }
}

/// On Linux the local data folder is `$XDG_DATA_HOME` (`~/.local/share`).
#[cfg(not(windows))]
fn known_local_app_data_dir() -> Option<PathBuf> {
    crate::platform::data_home()
}

/// Message for anything that would install or start a Tool on Linux.
pub const TOOLS_WINDOWS_ONLY_MESSAGE: &str = "Tools are Windows only.";

/// Returns `%LOCALAPPDATA%\Redline\Tools` (`~/.local/share/redline/Tools` on Linux).
pub fn resolve_tools_root_dir() -> Result<PathBuf, String> {
    Ok(resolve_local_app_data_dir()?
        .join(crate::platform::APP_DIR_NAME)
        .join("Tools"))
}

/// Validates `tool_id` and returns `<tools_root>\<tool_id>`.
pub fn tool_dir_for(tools_root: &Path, tool_id: &str) -> Result<PathBuf, String> {
    if !is_valid_mod_id(tool_id) {
        return Err("Invalid tool id.".to_string());
    }
    Ok(tools_root.join(tool_id))
}

fn is_windows_reserved_name(segment: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    let stem = segment.split('.').next().unwrap_or(segment);
    RESERVED.iter().any(|reserved| {
        segment.eq_ignore_ascii_case(reserved) || stem.eq_ignore_ascii_case(reserved)
    })
}

/// Returns `true` if a normalized relative path targets a protected core game
/// binary or Unity engine directory (PLAN-11 D6).
pub fn is_protected_game_core_path(rel_path: &str) -> bool {
    const PROTECTED_FILES: &[&str] = &[
        "war of the worlds.exe",
        "unityplayer.dll",
        "gameassembly.dll",
        "winpixeventruntime.dll",
        "steam_api64.dll",
        "steam_api64.dll.bak",
        "baselib.dll",
    ];
    const PROTECTED_DIRS: &[&str] = &["war of the worlds_data", "monobleedingedge"];

    let lower = rel_path.replace('\\', "/").to_ascii_lowercase();
    let trimmed = lower.trim_end_matches('/');

    if PROTECTED_FILES.contains(&trimmed) {
        return true;
    }
    for dir in PROTECTED_DIRS {
        if trimmed == *dir || trimmed.starts_with(&format!("{dir}/")) {
            return true;
        }
    }
    false
}

/// Normalizes and validates a relative path inside a ZIP archive (or `startFile`).
///
/// Rejects absolute paths, drive letters/colons, traversal (`..` / `.`),
/// control characters, trailing spaces/dots, empty segments, and Windows
/// reserved device names.
pub fn normalize_safe_zip_rel_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("Archive contains an empty file path.".to_string());
    }
    if raw.chars().any(|ch| ch == '\0' || ch.is_control()) {
        return Err("Archive path contains invalid control characters.".to_string());
    }
    if raw.starts_with('/') || raw.starts_with('\\') {
        return Err("Archive contains an absolute path.".to_string());
    }
    if raw.contains(':') {
        return Err("Archive path contains a drive letter or colon.".to_string());
    }

    let replaced = raw.replace('\\', "/");
    let trimmed = replaced.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("Archive contains an empty file path.".to_string());
    }

    let mut segments = Vec::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(format!("Archive path is not safe: \"{raw}\"."));
        }
        if segment.ends_with(' ') || segment.ends_with('.') {
            return Err(format!(
                "Archive path segment has a trailing space or dot: \"{raw}\"."
            ));
        }
        if is_windows_reserved_name(segment) {
            return Err(format!(
                "Archive path uses a reserved Windows device name: \"{raw}\"."
            ));
        }
        segments.push(segment);
    }

    Ok(segments.join("/"))
}

fn encode_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn check_compression_ratio(uncompressed: u64, compressed: u64) -> Result<(), String> {
    if uncompressed > RATIO_CHECK_MIN_BYTES
        && (compressed == 0 || uncompressed / compressed > MAX_COMPRESSION_RATIO)
    {
        return Err("Archive exceeds the safe compression ratio limit.".to_string());
    }
    Ok(())
}

/// Safely extracts a verified ZIP archive into `dest_dir`, enforcing entry count,
/// single-file & total size caps, compression ratio, symlink/special-mode bans,
/// path-escape protection, case-insensitive duplicate bans, `mod.json` ban, and
/// (in [`ZipExtractMode::Overlay`]) the protected core game file deny-list.
pub fn extract_safe_zip(
    zip_path: &Path,
    dest_dir: &Path,
    mode: ZipExtractMode,
) -> Result<Vec<ExtractedEntry>, String> {
    ensure_not_reparse_point(zip_path)?;
    let zip_meta = fs::symlink_metadata(zip_path)
        .map_err(|error| format!("Could not inspect archive: {error}"))?;
    if !zip_meta.is_file() {
        return Err("Archive path is not a regular file.".to_string());
    }

    let file =
        fs::File::open(zip_path).map_err(|error| format!("Could not open archive: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Downloaded file is not a valid ZIP archive: {error}"))?;

    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(format!(
            "Archive has too many entries (limit is {MAX_ZIP_ENTRIES})."
        ));
    }

    // Pass 1: validate every header before writing a single byte to disk.
    let mut seen_lower: HashSet<String> = HashSet::new();
    let mut declared_total: u64 = 0;
    let mut files_to_extract: Vec<(usize, String, u64)> = Vec::new();

    for index in 0..archive.len() {
        let entry = archive
            .by_index_raw(index)
            .map_err(|error| format!("Could not read archive entry: {error}"))?;

        if entry.is_symlink() {
            return Err("Archive contains a symbolic link, which is not allowed.".to_string());
        }
        if let Some(unix_mode) = entry.unix_mode() {
            let file_type = unix_mode & 0o170_000;
            if file_type == 0o120_000 {
                return Err("Archive contains a symbolic link, which is not allowed.".to_string());
            }
            if file_type != 0 && file_type != 0o100_000 && file_type != 0o040_000 {
                return Err("Archive contains an unsupported special file.".to_string());
            }
        }

        let raw_name = entry.name();
        if entry.is_dir() {
            if !raw_name.trim_matches(['/', '\\']).is_empty() {
                let norm_dir = normalize_safe_zip_rel_path(raw_name)?;
                if mode == ZipExtractMode::Overlay && is_protected_game_core_path(&norm_dir) {
                    return Err(format!(
                        "Overlay archive targets a protected game folder: \"{norm_dir}\"."
                    ));
                }
            }
            continue;
        }

        let rel_path = normalize_safe_zip_rel_path(raw_name)?;
        if rel_path.eq_ignore_ascii_case("mod.json") {
            return Err(match mode {
                ZipExtractMode::Tool => {
                    "Tool archive contains mod.json at its root and cannot be installed as a tool."
                        .to_string()
                }
                ZipExtractMode::Overlay => {
                    "Overlay archive contains mod.json at its root and cannot be installed as an overlay."
                        .to_string()
                }
            });
        }
        if mode == ZipExtractMode::Overlay && is_protected_game_core_path(&rel_path) {
            return Err(format!(
                "Overlay archive targets a protected core game file: \"{rel_path}\"."
            ));
        }

        let lower_key = rel_path.to_ascii_lowercase();
        if !seen_lower.insert(lower_key) {
            return Err(format!(
                "Archive contains duplicate case-insensitive path: \"{rel_path}\"."
            ));
        }

        let declared_size = entry.size();
        let compressed_size = entry.compressed_size();
        if declared_size > MAX_ZIP_SINGLE_ENTRY_BYTES {
            return Err("Archive contains a file larger than the 4 GiB limit.".to_string());
        }
        declared_total = declared_total
            .checked_add(declared_size)
            .ok_or_else(|| "Archive total size overflowed.".to_string())?;
        if declared_total > MAX_ZIP_TOTAL_BYTES {
            return Err("Archive total uncompressed size exceeds the 16 GiB limit.".to_string());
        }
        check_compression_ratio(declared_size, compressed_size)?;

        files_to_extract.push((index, rel_path, compressed_size));
    }

    if files_to_extract.is_empty() {
        return Err("Archive does not contain any files.".to_string());
    }

    // Pass 2: stream files to disk while enforcing actual decompressed byte caps and hashing.
    ensure_not_reparse_point(dest_dir)?;
    fs::create_dir_all(dest_dir)
        .map_err(|error| format!("Could not create extraction folder: {error}"))?;
    ensure_not_reparse_point(dest_dir)?;

    let mut actual_total: u64 = 0;
    let mut extracted = Vec::with_capacity(files_to_extract.len());
    let mut buf = [0u8; 64 * 1024];

    for (index, rel_path, compressed_size) in files_to_extract {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("Could not open archive entry \"{rel_path}\": {error}"))?;

        let mut target_path = dest_dir.to_path_buf();
        let parts: Vec<&str> = rel_path.split('/').collect();
        for dir_part in &parts[..parts.len() - 1] {
            target_path.push(dir_part);
            ensure_not_reparse_point(&target_path)?;
            if !target_path.exists() {
                fs::create_dir(&target_path).map_err(|error| {
                    format!("Could not create folder for \"{rel_path}\": {error}")
                })?;
            }
            ensure_not_reparse_point(&target_path)?;
        }
        target_path.push(parts[parts.len() - 1]);
        ensure_not_reparse_point(&target_path)?;

        let out_file = fs::File::create(&target_path)
            .map_err(|error| format!("Could not create \"{rel_path}\": {error}"))?;
        let mut writer = BufWriter::with_capacity(64 * 1024, out_file);
        let mut hasher = Sha256::new();
        let mut entry_written: u64 = 0;

        loop {
            let read = entry
                .read(&mut buf)
                .map_err(|error| format!("Could not extract \"{rel_path}\": {error}"))?;
            if read == 0 {
                break;
            }
            entry_written = entry_written
                .checked_add(read as u64)
                .ok_or_else(|| "Extracted file size overflowed.".to_string())?;
            actual_total = actual_total
                .checked_add(read as u64)
                .ok_or_else(|| "Total extracted size overflowed.".to_string())?;
            if entry_written > MAX_ZIP_SINGLE_ENTRY_BYTES {
                return Err("Archive contains a file larger than the 4 GiB limit.".to_string());
            }
            if actual_total > MAX_ZIP_TOTAL_BYTES {
                return Err("Archive total uncompressed size exceeds the 16 GiB limit.".to_string());
            }
            check_compression_ratio(entry_written, compressed_size)?;

            writer
                .write_all(&buf[..read])
                .map_err(|error| format!("Could not write \"{rel_path}\": {error}"))?;
            hasher.update(&buf[..read]);
        }

        writer
            .flush()
            .map_err(|error| format!("Could not flush \"{rel_path}\": {error}"))?;
        let inner = writer
            .into_inner()
            .map_err(|error| format!("Could not finish \"{rel_path}\": {error}"))?;
        inner
            .sync_all()
            .map_err(|error| format!("Could not sync \"{rel_path}\": {error}"))?;

        let sha256 = encode_hex_lower(&hasher.finalize());
        extracted.push(ExtractedEntry {
            rel_path,
            sha256,
            size_bytes: entry_written,
        });
    }

    extracted.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(extracted)
}

/// Unpacks a verified Tool ZIP inside `<tools_root>\<tool_id>` (the folder "Add exception"
/// covers), then makes the unpacked files that folder with two renames, and updates
/// `state.installed_tools`. Never executes any file.
#[allow(clippy::too_many_arguments)]
pub fn install_tool_from_verified_zip(
    tools_root: &Path,
    state_dir: &Path,
    tool_id: &str,
    version: &str,
    archive_sha256: &str,
    archive_size: u64,
    zip_path: &Path,
    start_file: Option<&str>,
    scanned: bool,
    excluded_defender: bool,
) -> Result<InstalledToolRecord, String> {
    let target_dir = tool_dir_for(tools_root, tool_id)?;
    let requested_start = match start_file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_safe_zip_rel_path(raw)?),
        None => None,
    };

    ensure_not_reparse_point(tools_root)?;
    fs::create_dir_all(tools_root)
        .map_err(|error| format!("Could not create Tools folder: {error}"))?;
    ensure_not_reparse_point(tools_root)?;
    ensure_not_reparse_point(&target_dir)?;

    let nonce = next_temp_nonce();
    let staging_name = format!(".staging-{nonce}");
    let _own_dir = EmptyDirGuard::new(target_dir.clone());
    let mut staging_guard = TempDirGuard::new(target_dir.join(&staging_name));

    let extracted = extract_safe_zip(zip_path, staging_guard.path(), ZipExtractMode::Tool)?;

    let resolved_start_file = match requested_start {
        Some(wanted) => {
            let matched = extracted
                .iter()
                .find(|entry| entry.rel_path.eq_ignore_ascii_case(&wanted))
                .map(|entry| entry.rel_path.clone())
                .ok_or_else(|| {
                    "The tool's start file is missing from the downloaded archive.".to_string()
                })?;
            Some(matched)
        }
        None => None,
    };

    let old_aside = tools_root.join(format!(".{tool_id}.old-{nonce}"));
    // Whatever is in the folder now (the version before, the downloaded ZIP) goes with it.
    fs::rename(&target_dir, &old_aside)
        .map_err(|error| format!("Could not replace the previous tool installation: {error}"))?;
    if let Err(error) = fs::rename(old_aside.join(&staging_name), &target_dir) {
        let _ = fs::rename(&old_aside, &target_dir);
        return Err(format!("Could not install tool files: {error}"));
    }
    staging_guard.disarm();
    let _ = fs::remove_dir_all(&old_aside);

    let record = InstalledToolRecord {
        id: tool_id.to_string(),
        version: version.to_string(),
        sha256: archive_sha256.to_ascii_lowercase(),
        size_bytes: archive_size,
        start_file: resolved_start_file,
        scanned,
        excluded_defender,
        installed_at: current_iso_timestamp(),
    };

    let mut saved = state::load_state(state_dir);
    saved
        .installed_tools
        .insert(tool_id.to_string(), record.clone());
    state::save_state(state_dir, &saved)?;

    Ok(record)
}

/// Resolves a tool's `start_file`, proving (after canonicalizing both paths) that it
/// is a regular non-symlink file strictly inside `<tools_root>\<tool_id>`. Returns the
/// plain joined path, not the `\?\`-prefixed canonical one, because that is what
/// Windows `ShellExecuteW` handles reliably.
pub fn resolve_verified_tool_start_path(
    tools_root: &Path,
    record: &InstalledToolRecord,
) -> Result<PathBuf, String> {
    let tool_dir = tool_dir_for(tools_root, &record.id)?;
    let raw_start = record
        .start_file
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "This tool does not declare a start file. Use Open folder instead.".to_string()
        })?;
    let rel_start = normalize_safe_zip_rel_path(raw_start)?;

    ensure_not_reparse_point(tools_root)?;
    ensure_not_reparse_point(&tool_dir)?;
    let canonical_root = fs::canonicalize(&tool_dir)
        .map_err(|error| format!("Could not locate the installed tool folder: {error}"))?;

    let mut candidate = tool_dir.clone();
    for segment in rel_start.split('/') {
        candidate.push(segment);
        ensure_not_reparse_point(&candidate)?;
    }

    let meta = fs::symlink_metadata(&candidate)
        .map_err(|error| format!("Could not find the tool's start file: {error}"))?;
    if !meta.is_file() {
        return Err("The tool's start file is not a regular file.".to_string());
    }

    let canonical_target = fs::canonicalize(&candidate)
        .map_err(|error| format!("Could not verify the tool's start file path: {error}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Refused to open a file outside the tool's install folder.".to_string());
    }

    Ok(candidate)
}

/// Launches an executable or file via Windows `ShellExecuteW` (`"open"`).
#[cfg(windows)]
pub(crate) fn shell_open_file(target: &Path, working_dir: Option<&Path>) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt as _;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn os_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = os_wide_null(OsStr::new("open"));
    let file = os_wide_null(target.as_os_str());
    let dir_buf = working_dir.map(|d| os_wide_null(d.as_os_str()));
    let dir_ptr = dir_buf
        .as_ref()
        .map_or(std::ptr::null(), |buf| buf.as_ptr());

    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            dir_ptr,
            SW_SHOWNORMAL,
        )
    };
    if (result as usize) <= 32 {
        return Err(format!(
            "Windows could not open the file (code {}).",
            result as usize
        ));
    }
    Ok(())
}

/// Launches an installed standalone tool's verified `start_file`.
pub fn open_installed_tool(tools_root: &Path, record: &InstalledToolRecord) -> Result<(), String> {
    let target = resolve_verified_tool_start_path(tools_root, record)?;
    let parent = target.parent();

    #[cfg(windows)]
    {
        shell_open_file(&target, parent)
    }
    #[cfg(not(windows))]
    {
        let _ = (&target, parent);
        Err(TOOLS_WINDOWS_ONLY_MESSAGE.to_string())
    }
}

/// Opens `<tools_root>\<tool_id>` in Windows Explorer after verifying it is not a symlink.
pub fn open_tool_folder(tools_root: &Path, tool_id: &str) -> Result<(), String> {
    let tool_dir = tool_dir_for(tools_root, tool_id)?;
    ensure_not_reparse_point(tools_root)?;
    ensure_not_reparse_point(&tool_dir)?;

    let meta = fs::symlink_metadata(&tool_dir)
        .map_err(|_| "That tool folder is no longer on disk.".to_string())?;
    if !meta.is_dir() {
        return Err("Tool path is not a folder.".to_string());
    }
    let canonical_root = fs::canonicalize(tools_root)
        .map_err(|error| format!("Could not verify Tools folder: {error}"))?;
    let canonical_dir = fs::canonicalize(&tool_dir)
        .map_err(|error| format!("Could not verify tool folder: {error}"))?;
    if !canonical_dir.starts_with(&canonical_root) {
        return Err("Refused to open a folder outside Redline's Tools directory.".to_string());
    }

    #[cfg(windows)]
    {
        std::process::Command::new("explorer.exe")
            .arg(&tool_dir)
            .spawn()
            .map_err(|error| format!("Could not open the tool folder: {error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        crate::platform::xdg_open(tool_dir.as_os_str())
            .map_err(|error| format!("Could not open the tool folder: {error}"))
    }
}

/// Removes `<tools_root>\<tool_id>` from disk and deletes its record from `state.json`.
pub fn remove_installed_tool(
    tools_root: &Path,
    state_dir: &Path,
    tool_id: &str,
) -> Result<(), String> {
    let tool_dir = tool_dir_for(tools_root, tool_id)?;
    ensure_not_reparse_point(tools_root)?;
    if tool_dir.exists() {
        ensure_not_reparse_point(&tool_dir)?;
        let canonical_root = fs::canonicalize(tools_root)
            .map_err(|error| format!("Could not verify Tools folder: {error}"))?;
        let canonical_dir = fs::canonicalize(&tool_dir)
            .map_err(|error| format!("Could not verify tool folder: {error}"))?;
        if !canonical_dir.starts_with(&canonical_root) || canonical_dir == canonical_root {
            return Err("Refused to remove a path outside Redline's Tools folder.".to_string());
        }
        fs::remove_dir_all(&tool_dir)
            .map_err(|error| format!("Could not remove tool files: {error}"))?;
    }

    let mut saved = state::load_state(state_dir);
    saved.installed_tools.remove(tool_id);
    state::save_state(state_dir, &saved)?;
    Ok(())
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
            let path = std::env::temp_dir().join(format!("redline-tools-test-{label}-{nonce}"));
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

    fn write_zip(path: &Path, entries: &[(&str, &[u8], Option<u32>)]) {
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        for &(name, data, unix_mode) in entries {
            let mut opts =
                SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
            // `unix_permissions` keeps only the permission bits, so a symlink needs its own call.
            if unix_mode == Some(0o120_777) {
                let target = String::from_utf8_lossy(data).into_owned();
                writer
                    .add_symlink(name, target, opts)
                    .expect("add symlink entry");
                continue;
            }
            if let Some(mode) = unix_mode {
                opts = opts.unix_permissions(mode);
            }
            writer.start_file(name, opts).expect("start entry");
            writer.write_all(data).expect("write entry");
        }
        writer.finish().expect("finish zip");
    }

    #[test]
    fn safe_zip_extracts_valid_tool_and_computes_hashes() {
        let dir = TestDir::new("valid-extract");
        let zip_path = dir.path().join("tool.zip");
        let dest = dir.path().join("out");
        write_zip(
            &zip_path,
            &[
                ("bin/helper.exe", b"mz-stub", None),
                ("README.txt", b"hello tool", None),
            ],
        );

        let entries = extract_safe_zip(&zip_path, &dest, ZipExtractMode::Tool).expect("extract");
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].rel_path, "README.txt");
        assert_eq!(entries[0].size_bytes, 10);
        assert_eq!(entries[0].sha256.len(), 64);
        assert_eq!(entries[1].rel_path, "bin/helper.exe");
        assert!(dest.join("bin").join("helper.exe").is_file());
    }

    #[test]
    fn safe_zip_rejects_traversal_absolute_reserved_duplicates_symlinks_and_mod_json() {
        let dir = TestDir::new("rejections");

        type Entry<'a> = (&'a str, &'a [u8], Option<u32>);
        let cases: Vec<(&str, Vec<Entry<'_>>)> = vec![
            ("traversal", vec![("../escape.exe", &b"x"[..], None)]),
            ("absolute-unix", vec![("/etc/passwd", &b"x"[..], None)]),
            ("drive-letter", vec![("C:/evil.exe", &b"x"[..], None)]),
            ("reserved-name", vec![("sub/CON.txt", &b"x"[..], None)]),
            (
                "duplicate-case",
                vec![
                    ("ReadMe.txt", &b"a"[..], None),
                    ("readme.txt", &b"b"[..], None),
                ],
            ),
            ("root-mod-json", vec![("mod.json", &b"{}"[..], None)]),
            (
                "unix-symlink",
                vec![("link.exe", &b"/bin/sh"[..], Some(0o120_777))],
            ),
        ];

        for (label, files) in &cases {
            let zip_path = dir.path().join(format!("{label}.zip"));
            let dest = dir.path().join(format!("out-{label}"));
            write_zip(&zip_path, files);
            let res = extract_safe_zip(&zip_path, &dest, ZipExtractMode::Tool);
            assert!(res.is_err(), "case '{label}' should be rejected");
            assert!(
                !dest.exists(),
                "rejected case '{label}' must not leave extracted files on disk"
            );
        }
    }

    #[test]
    fn install_verify_start_path_and_remove_tool_round_trip() {
        let dir = TestDir::new("install-remove");
        let tools_root = dir.path().join("Tools");
        let state_dir = dir.path().join("State");
        let zip_path = dir.path().join("helper.zip");
        write_zip(
            &zip_path,
            &[
                ("bin/helper.exe", b"binary-bytes", None),
                ("notes.txt", b"readme", None),
            ],
        );

        let record = install_tool_from_verified_zip(
            &tools_root,
            &state_dir,
            "community.helper-tool",
            "1.2.0",
            &"a".repeat(64),
            1234,
            &zip_path,
            Some("bin/helper.exe"),
            true,
            false,
        )
        .expect("install tool");

        assert_eq!(record.id, "community.helper-tool");
        assert_eq!(record.start_file.as_deref(), Some("bin/helper.exe"));
        assert!(record.scanned);
        assert!(!record.excluded_defender);

        let resolved =
            resolve_verified_tool_start_path(&tools_root, &record).expect("resolve start path");
        assert!(resolved.is_file());

        // Traversal start_file must be refused.
        let mut tampered = record.clone();
        tampered.start_file = Some("../outside.exe".to_string());
        assert!(resolve_verified_tool_start_path(&tools_root, &tampered).is_err());

        // Persisted in state.json.
        let saved = state::load_state(&state_dir);
        assert_eq!(
            saved.installed_tools.get("community.helper-tool"),
            Some(&record)
        );

        // Remove cleans folder and state entry.
        remove_installed_tool(&tools_root, &state_dir, "community.helper-tool")
            .expect("remove tool");
        assert!(!tools_root.join("community.helper-tool").exists());
        assert!(
            !state::load_state(&state_dir)
                .installed_tools
                .contains_key("community.helper-tool")
        );
    }

    #[test]
    fn rel_path_normalizer_accepts_plain_paths_and_rejects_unsafe_ones() {
        assert_eq!(
            normalize_safe_zip_rel_path(r"bin\helper.exe").expect("backslash path"),
            "bin/helper.exe"
        );
        assert_eq!(
            normalize_safe_zip_rel_path("dir/sub/").expect("trailing slash"),
            "dir/sub"
        );
        for bad in [
            "",
            "/abs",
            r"\abs",
            r"C:\x",
            "a/../b",
            "./a",
            "a//b",
            "a/b.",
            "a/b ",
            "aux",
            "nul.txt",
            "a/COM1",
            "bad\u{0}name",
            "a\tb",
        ] {
            assert!(
                normalize_safe_zip_rel_path(bad).is_err(),
                "{bad:?} must be rejected"
            );
        }
    }

    #[test]
    fn protected_game_core_paths_are_matched_case_insensitively() {
        for protected in [
            "War of the Worlds.exe",
            "UNITYPLAYER.DLL",
            "GameAssembly.dll",
            "steam_api64.dll.bak",
            "War of the Worlds_Data/Managed/Assembly-CSharp.dll",
            r"war of the worlds_data\level0",
            "MonoBleedingEdge",
        ] {
            assert!(
                is_protected_game_core_path(protected),
                "{protected:?} must be protected"
            );
        }
        for allowed in [
            "version.dll",
            "dxgi.dll",
            "Mods/F18Flight.dll",
            "MelonLoader/a.dll",
        ] {
            assert!(
                !is_protected_game_core_path(allowed),
                "{allowed:?} must be allowed"
            );
        }
    }

    #[test]
    fn compression_ratio_limit_applies_only_to_large_entries() {
        assert!(check_compression_ratio(10, 0).is_ok());
        assert!(check_compression_ratio(RATIO_CHECK_MIN_BYTES + 1, 0).is_err());
        assert!(check_compression_ratio(2_000_000_000, 1_000_000).is_err());
        assert!(check_compression_ratio(2_000_000_000, 2_000_000).is_ok());
    }

    #[test]
    fn zip_with_too_many_entries_is_refused_before_anything_is_written() {
        let dir = TestDir::new("entry-count");
        let zip_path = dir.path().join("many.zip");
        let dest = dir.path().join("out");
        let names: Vec<String> = (0..=MAX_ZIP_ENTRIES).map(|i| format!("f{i}.txt")).collect();
        let entries: Vec<(&str, &[u8], Option<u32>)> = names
            .iter()
            .map(|name| (name.as_str(), &b"x"[..], None))
            .collect();
        write_zip(&zip_path, &entries);

        let err = extract_safe_zip(&zip_path, &dest, ZipExtractMode::Tool)
            .expect_err("too many entries must be refused");
        assert!(err.contains("too many entries"), "unexpected error: {err}");
        assert!(!dest.exists());
    }

    #[test]
    fn overlay_mode_refuses_protected_core_files_that_tool_mode_allows() {
        let dir = TestDir::new("modes");
        let zip_path = dir.path().join("core.zip");
        write_zip(&zip_path, &[("UnityPlayer.dll", &b"dll"[..], None)]);

        let overlay_dest = dir.path().join("overlay-out");
        assert!(extract_safe_zip(&zip_path, &overlay_dest, ZipExtractMode::Overlay).is_err());
        assert!(!overlay_dest.exists());

        let tool_dest = dir.path().join("tool-out");
        assert!(extract_safe_zip(&zip_path, &tool_dest, ZipExtractMode::Tool).is_ok());
    }

    #[test]
    fn reinstall_swaps_tool_folder_and_missing_start_file_changes_nothing() {
        let dir = TestDir::new("reinstall");
        let tools_root = dir.path().join("Tools");
        let state_dir = dir.path().join("State");
        let tool_id = "community.helper-tool";

        let v1 = dir.path().join("v1.zip");
        write_zip(&v1, &[("old.txt", &b"old"[..], None)]);
        let v2 = dir.path().join("v2.zip");
        write_zip(&v2, &[("new.txt", &b"new"[..], None)]);

        install_tool_from_verified_zip(
            &tools_root,
            &state_dir,
            tool_id,
            "1.0.0",
            &"a".repeat(64),
            10,
            &v1,
            None,
            false,
            true,
        )
        .expect("install v1");

        // A start file that is not in the archive fails before the live folder is touched.
        let missing_start = install_tool_from_verified_zip(
            &tools_root,
            &state_dir,
            tool_id,
            "2.0.0",
            &"b".repeat(64),
            10,
            &v2,
            Some("missing.exe"),
            false,
            false,
        );
        assert!(missing_start.is_err());
        assert!(tools_root.join(tool_id).join("old.txt").is_file());

        let record = install_tool_from_verified_zip(
            &tools_root,
            &state_dir,
            tool_id,
            "2.0.0",
            &"b".repeat(64),
            10,
            &v2,
            None,
            true,
            false,
        )
        .expect("install v2");
        assert_eq!(record.version, "2.0.0");
        assert!(!tools_root.join(tool_id).join("old.txt").exists());
        assert!(tools_root.join(tool_id).join("new.txt").is_file());

        let leftovers: Vec<String> = fs::read_dir(&tools_root)
            .expect("read Tools")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, vec![tool_id.to_string()]);

        let saved = state::load_state(&state_dir);
        let stored = saved.installed_tools.get(tool_id).expect("record stored");
        assert_eq!(stored.version, "2.0.0");
        assert!(stored.scanned);
        assert!(!stored.excluded_defender);
    }
}
