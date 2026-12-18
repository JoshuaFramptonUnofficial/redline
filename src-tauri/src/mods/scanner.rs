//! Disk scanner for installed `.wotwmod` archives and unpacked mod folders.
//!
//! Reads `mod.json` from `.wotwmod` ZIP archives without extracting anything,
//! enforces the 64 KiB manifest cap (FIRST-BUILD-SPEC F3), validates mod IDs,
//! checks for duplicates against `<GameFolder>\Mods`, and refuses symlinks and
//! NTFS junctions (`FILE_ATTRIBUTE_REPARSE_POINT`).

use std::collections::BTreeMap;
use std::fs;
use std::io::Read as _;
use std::path::Path;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;

use crate::catalogue::is_valid_mod_id;

/// Maximum uncompressed size allowed for `mod.json` (64 KiB, FIRST-BUILD-SPEC F3).
pub const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

pub(crate) const GAME_COMPANY_DIR: &str = "FlipSwitch Games";
pub(crate) const GAME_PRODUCT_DIR: &str = "War of the Worlds";
const WOTWMOD_EXTENSION: &str = "wotwmod";

fn deserialize_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

/// Unity's `JsonUtility` serializes `gameBuild` as a string (often `""` or `"27174492"`),
/// while other manifests may omit it, set `null`, or write a JSON integer. Accept all of
/// them without failing to read an otherwise valid `mod.json`.
fn deserialize_optional_game_build<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::Number(num)) => num.as_u64().filter(|&n| n > 0),
        Some(serde_json::Value::String(text)) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                None
            } else {
                trimmed.parse::<u64>().ok().filter(|&n| n > 0)
            }
        }
        _ => None,
    })
}

/// Subset of `mod.json` fields needed by Redline for listing, verification,
/// and exact `profile.json` slot routing.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModManifest {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub format_version: u32,
    pub id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub display_name: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub version: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub author: String,
    /// The creator's own blurb, written by the SDK as `description`. Already cleaned by
    /// [`sanitize_mod_description`] when read through the functions in this module.
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub description: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub slot: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub content_profile_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub unity_version: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub bundle_sha256: String,
    #[serde(default, deserialize_with = "deserialize_optional_game_build")]
    pub game_build: Option<u64>,
}

/// Longest description kept from a mod file, in characters.
pub const MAX_DESCRIPTION_CHARS: usize = 2000;

/// Turns the free text a mod file carries as its description into plain, safe text: control
/// characters are dropped (a line break stays a line break, a tab becomes a space), text
/// direction overrides and zero-width characters are dropped, runs of blank lines shrink to
/// one, the ends are trimmed, and it is cut to [`MAX_DESCRIPTION_CHARS`] characters. The
/// interface shows it as text only, never as HTML.
pub fn sanitize_mod_description(raw: &str) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    let mut newlines_in_a_row = 0usize;
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        let kept = match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    continue;
                }
                Some('\n')
            }
            '\n' => Some('\n'),
            '\t' => Some(' '),
            c if c.is_control() => None,
            // Text-direction overrides and isolates, zero-width characters, byte-order mark.
            '\u{200B}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{2069}'
            | '\u{FEFF}' => None,
            c => Some(c),
        };
        let Some(kept) = kept else { continue };
        if kept == '\n' {
            newlines_in_a_row += 1;
            if newlines_in_a_row > 2 {
                continue;
            }
        } else {
            newlines_in_a_row = 0;
        }
        if count >= MAX_DESCRIPTION_CHARS {
            break;
        }
        out.push(kept);
        count += 1;
    }
    out.trim().to_string()
}

/// One valid mod entry discovered on disk inside a `Mods` folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiskMod {
    pub path: PathBuf,
    pub is_folder: bool,
    pub size_bytes: u64,
    pub modified_secs: u64,
    pub manifest: ModManifest,
}

/// Returns `true` when `path` exists as a symlink or Windows reparse point
/// (such as an NTFS junction or symbolic link).
pub fn is_reparse_point(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    is_metadata_reparse_point(&metadata)
}

fn is_metadata_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt as _;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        (metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

/// Refuses `path` if it is a symlink or NTFS junction. Missing paths are allowed.
/// Only `path` itself is looked at, so a link above it is fine: on Linux `compatdata` (the Wine
/// prefix) may be a symlink, while the Mods folder and what is in it may not.
pub fn ensure_not_reparse_point(path: &Path) -> Result<(), String> {
    if is_reparse_point(path) {
        return Err("Refused to use a symlink or junction in the game's Mods folder.".to_string());
    }
    Ok(())
}

fn parse_manifest_bytes(bytes: &[u8]) -> Result<ModManifest, String> {
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return Err("mod.json is larger than the 64 KiB limit.".to_string());
    }
    let text =
        std::str::from_utf8(bytes).map_err(|_| "mod.json is not valid UTF-8.".to_string())?;
    let trimmed = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut manifest: ModManifest = serde_json::from_str(trimmed)
        .map_err(|error| format!("mod.json could not be parsed: {error}"))?;
    manifest.description = sanitize_mod_description(&manifest.description);
    if !is_valid_mod_id(&manifest.id) {
        return Err("mod.json contains an invalid mod id.".to_string());
    }
    Ok(manifest)
}

/// Reads and validates `mod.json` directly from the root of a `.wotwmod` ZIP
/// archive without extracting any files.
pub fn read_manifest_from_archive(archive_path: &Path) -> Result<ModManifest, String> {
    ensure_not_reparse_point(archive_path)?;
    let meta = fs::symlink_metadata(archive_path)
        .map_err(|error| format!("Could not inspect mod archive: {error}"))?;
    if is_metadata_reparse_point(&meta) {
        return Err("Refused to open a symlink or junction mod archive.".to_string());
    }
    if !meta.is_file() {
        return Err("Mod archive path is not a regular file.".to_string());
    }

    let file = fs::File::open(archive_path)
        .map_err(|error| format!("Could not open mod archive: {error}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("Mod file is not a valid archive: {error}"))?;

    let mut manifest_index: Option<usize> = None;
    for index in 0..archive.len() {
        let entry = archive
            .by_index_raw(index)
            .map_err(|error| format!("Could not read archive entry: {error}"))?;
        let name = entry.name();
        if !entry.is_dir() && !name.contains('/') && !name.contains('\\') {
            if name == "mod.json" {
                manifest_index = Some(index);
                break;
            }
            if name.eq_ignore_ascii_case("mod.json") && manifest_index.is_none() {
                manifest_index = Some(index);
            }
        }
    }

    let index =
        manifest_index.ok_or_else(|| "mod.json is missing from the archive.".to_string())?;
    let entry = archive
        .by_index(index)
        .map_err(|error| format!("Could not read mod.json from archive: {error}"))?;
    if entry.size() > MAX_MANIFEST_BYTES {
        return Err("mod.json is larger than the 64 KiB limit.".to_string());
    }

    let mut bytes = Vec::with_capacity(entry.size().min(MAX_MANIFEST_BYTES) as usize);
    entry
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read mod.json from archive: {error}"))?;

    parse_manifest_bytes(&bytes)
}

/// Reads and validates `<folder>/mod.json` for an unpacked mod directory.
pub fn read_manifest_from_folder(folder_path: &Path) -> Result<ModManifest, String> {
    ensure_not_reparse_point(folder_path)?;
    let manifest_path = folder_path.join("mod.json");
    ensure_not_reparse_point(&manifest_path)?;

    let meta = fs::symlink_metadata(&manifest_path)
        .map_err(|error| format!("Could not inspect mod.json: {error}"))?;
    if is_metadata_reparse_point(&meta) {
        return Err("Refused to open a symlink or junction mod.json.".to_string());
    }
    if !meta.is_file() {
        return Err("mod.json is not a regular file.".to_string());
    }
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err("mod.json is larger than the 64 KiB limit.".to_string());
    }

    let file = fs::File::open(&manifest_path)
        .map_err(|error| format!("Could not open mod.json: {error}"))?;
    let mut bytes = Vec::with_capacity(meta.len().min(MAX_MANIFEST_BYTES) as usize);
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read mod.json: {error}"))?;

    parse_manifest_bytes(&bytes)
}

fn modified_unix_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn has_wotwmod_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(WOTWMOD_EXTENSION))
}

/// Scans `mods_dir` for all `*.wotwmod` files and unpacked subdirectories
/// holding a valid `mod.json`. Refuses symlinks/junctions and skips non-mod
/// or unreadable entries gracefully.
pub fn scan_mods_dir(mods_dir: &Path) -> Result<Vec<DiskMod>, String> {
    let dir_meta = match fs::symlink_metadata(mods_dir) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Could not inspect Mods folder: {error}")),
    };
    if is_metadata_reparse_point(&dir_meta) {
        return Err("Refused to read a symlink or junction Mods folder.".to_string());
    }
    if !dir_meta.is_dir() {
        return Err("The game's Mods path is not a folder.".to_string());
    }

    let entries =
        fs::read_dir(mods_dir).map_err(|error| format!("Could not read Mods folder: {error}"))?;
    let mut found = Vec::new();

    for entry in entries.flatten() {
        let entry_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if is_metadata_reparse_point(&meta) {
            continue;
        }

        if meta.is_file() && has_wotwmod_extension(&entry_path) {
            if let Ok(manifest) = read_manifest_from_archive(&entry_path) {
                found.push(DiskMod {
                    path: entry_path,
                    is_folder: false,
                    size_bytes: meta.len(),
                    modified_secs: modified_unix_secs(&meta),
                    manifest,
                });
            }
        } else if meta.is_dir()
            && let Ok(manifest) = read_manifest_from_folder(&entry_path)
        {
            found.push(DiskMod {
                path: entry_path,
                is_folder: true,
                size_bytes: 0,
                modified_secs: modified_unix_secs(&meta),
                manifest,
            });
        }
    }

    found.sort_by(|a, b| {
        a.manifest
            .id
            .cmp(&b.manifest.id)
            .then_with(|| a.path.cmp(&b.path))
    });

    Ok(found)
}

/// Collects every mod ID appearing more than once across the user's `Mods\`
/// folder and the read-only `<GameFolder>\Mods` folder (if configured).
pub fn collect_duplicate_ids(user_mods: &[DiskMod], game_mods_dir: Option<&Path>) -> Vec<String> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for disk_mod in user_mods {
        *counts.entry(disk_mod.manifest.id.clone()).or_insert(0) += 1;
    }

    if let Some(dir) = game_mods_dir
        && let Ok(game_mods) = scan_mods_dir(dir)
    {
        for disk_mod in game_mods {
            *counts.entry(disk_mod.manifest.id).or_insert(0) += 1;
        }
    }

    counts
        .into_iter()
        .filter_map(|(id, count)| (count > 1).then_some(id))
        .collect()
}

/// Resolves `<LocalLow>\FlipSwitch Games\War of the Worlds` using Win32
/// `SHGetKnownFolderPath(FOLDERID_LocalAppDataLow)`, falling back to
/// `%USERPROFILE%\AppData\LocalLow`. On Linux the folder is inside the game's Wine prefix:
/// the one Redline remembers, else the one found from the saved game folder
/// (`game::linux_layout::resolve_data_dir`).
pub fn resolve_game_data_dir() -> Result<PathBuf, String> {
    if !cfg!(windows) {
        let saved = crate::state::load_state(&crate::platform::state_dir_without_app()?);
        return crate::game::linux_layout::resolve_data_dir(
            &saved,
            crate::platform::home_dir().as_deref(),
        );
    }
    if let Some(local_low) = known_local_low_dir() {
        return Ok(local_low.join(GAME_COMPANY_DIR).join(GAME_PRODUCT_DIR));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE") {
        return Ok(PathBuf::from(profile)
            .join("AppData")
            .join("LocalLow")
            .join(GAME_COMPANY_DIR)
            .join(GAME_PRODUCT_DIR));
    }
    Err("Could not locate the game's LocalLow data folder.".to_string())
}

#[cfg(windows)]
fn known_local_low_dir() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt as _;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::FOLDERID_LocalAppDataLow;
    use windows_sys::Win32::UI::Shell::SHGetKnownFolderPath;

    let mut raw_ptr: *mut u16 = std::ptr::null_mut();
    let hr = unsafe {
        SHGetKnownFolderPath(
            &FOLDERID_LocalAppDataLow,
            0,
            std::ptr::null_mut(),
            &mut raw_ptr,
        )
    };
    if hr != 0 || raw_ptr.is_null() {
        if !raw_ptr.is_null() {
            unsafe { CoTaskMemFree(raw_ptr.cast()) };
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
    unsafe { CoTaskMemFree(raw_ptr.cast()) };

    if path.is_empty() {
        None
    } else {
        Some(PathBuf::from(path))
    }
}

#[cfg(not(windows))]
fn known_local_low_dir() -> Option<PathBuf> {
    None
}

/// Returns `<data_dir>/Mods`.
pub fn mods_dir_for(data_dir: &Path) -> PathBuf {
    data_dir.join("Mods")
}

/// Returns `<data_dir>/WotWMods/profile.json`.
pub fn profile_path_for(data_dir: &Path) -> PathBuf {
    data_dir.join("WotWMods").join("profile.json")
}

#[cfg(test)]
mod description_tests {
    use super::*;

    #[test]
    fn description_is_plain_capped_and_free_of_control_characters() {
        assert_eq!(
            sanitize_mod_description("  Santa hat.\r\nLights on his legs.\u{7}\u{0}\ttab  "),
            "Santa hat.\nLights on his legs. tab"
        );
        assert_eq!(sanitize_mod_description("a\n\n\n\n\nb"), "a\n\nb");
        assert_eq!(
            sanitize_mod_description("safe\u{202E}evil\u{200B}\u{FEFF}"),
            "safeevil"
        );
        // Markup is not touched: it is only ever shown as text.
        assert_eq!(
            sanitize_mod_description("<b>bold</b> & <script>x</script>"),
            "<b>bold</b> & <script>x</script>"
        );
        let long = "x".repeat(MAX_DESCRIPTION_CHARS + 500);
        assert_eq!(
            sanitize_mod_description(&long).chars().count(),
            MAX_DESCRIPTION_CHARS
        );
        let wide = "\u{1F600}".repeat(MAX_DESCRIPTION_CHARS + 1);
        assert_eq!(
            sanitize_mod_description(&wide).chars().count(),
            MAX_DESCRIPTION_CHARS
        );
        assert_eq!(sanitize_mod_description(""), "");
    }

    #[test]
    fn manifest_reads_the_description_the_sdk_writes() {
        let json = br#"{"formatVersion":1,"id":"ztmy-s.jeffy-christmas","displayName":"Jeffy Christmas","version":"1.0.0","description":"Christmas special.","author":"Ztmy","slot":"tripod","gameBuild":""}"#;
        let manifest = parse_manifest_bytes(json).expect("parse");
        assert_eq!(manifest.description, "Christmas special.");

        let without = br#"{"id":"ztmy-s.jeffy-christmas"}"#;
        assert_eq!(
            parse_manifest_bytes(without).expect("parse").description,
            ""
        );

        let null_description = br#"{"id":"ztmy-s.jeffy-christmas","description":null}"#;
        assert_eq!(
            parse_manifest_bytes(null_description)
                .expect("parse")
                .description,
            ""
        );

        let hostile = br#"{"id":"ztmy-s.jeffy-christmas","description":"ok\u0007\u0000 text"}"#;
        assert_eq!(
            parse_manifest_bytes(hostile).expect("parse").description,
            "ok text"
        );
    }
}
