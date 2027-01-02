//! Overlays dropped into the game folder by hand: read-only detection, and adoption.
//!
//! The signed catalogue lists overlay listings and, for a version whose file list the server
//! knew, up to 64 `signaturePaths` that characterise it. [`detect_overlays_in_dirs`] scans the
//! game folder (read only) and reports a listing when every one of its signature paths exists
//! there, unless Redline already manages that overlay. It also lists a few well-known overlay
//! folders and files that nothing explains, as "other files".
//! [`adopt_detected_overlay`] then takes a detected overlay over so it behaves like any
//! Redline overlay: its files are copied (never moved) into
//! `%LOCALAPPDATA%\Redline\Overlays\<id>\payload\`, a manifest is built from the real files,
//! and it is recorded as installed and on, with the version "unknown".
//!
//! Nothing here crosses the webview boundary as a path: results carry listing ids and fixed
//! labels only.

use std::collections::BTreeMap;
use std::collections::HashSet;
use std::fs;
use std::path::Path;
use std::path::PathBuf;

use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::catalogue::Catalogue;
use crate::catalogue::Listing;
use crate::catalogue::ListingKind;
use crate::catalogue::Version;
use crate::catalogue::is_valid_mod_id;
use crate::catalogue::is_valid_signature_path;
use crate::reports::current_iso_timestamp;
use crate::state;
use crate::state::InstalledOverlayRecord;
use crate::state::LauncherState;

use super::cache::sha256_file_lower;
use super::overlays::OverlayFileEntry;
use super::overlays::OverlayManifest;
use super::overlays::OverlayOpOutcome;
use super::overlays::check_enabled_overlay_conflicts;
use super::overlays::join_rel_path;
use super::overlays::load_overlay_manifest;
use super::overlays::overlay_dir_for;
use super::overlays::payload_dir_for;
use super::overlays::save_overlay_manifest;
use super::overlays::validate_game_dir;
use super::overlays::verify_overlay_rel_path;
use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::tools::TempDirGuard;
use super::tools::is_protected_game_core_path;
use super::tools::next_temp_nonce;

/// Deepest folder level the scan reads (a top-level entry is level 1).
pub const MAX_SCAN_DEPTH: usize = 6;

/// Most files and folders the scan looks at before it stops.
pub const MAX_SCAN_ENTRIES: usize = 20_000;

/// The version written for an overlay Redline took over from the game folder.
pub const ADOPTED_VERSION: &str = "unknown";

/// One catalogue overlay found in the game folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedOverlay {
    /// The catalogue listing id.
    pub listing_id: String,
    /// How many of the overlay's files were recognised.
    pub file_count: u32,
}

/// A well-known overlay folder or file that nothing else explains. `id` and `label` are
/// fixed words, never a path from this PC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OtherGameFolderItem {
    pub id: String,
    pub label: String,
}

/// What the scan of the game folder found.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameFolderDetection {
    pub matches: Vec<DetectedOverlay>,
    pub others: Vec<OtherGameFolderItem>,
}

/// Every file found in the game folder, keyed by lower-case relative path with forward
/// slashes; the value is the same path as it is written on disk.
#[derive(Debug, Default)]
pub struct GameFolderIndex {
    files: BTreeMap<String, String>,
    /// `true` when the entry cap stopped the scan early.
    pub truncated: bool,
}

impl GameFolderIndex {
    #[cfg(test)]
    fn contains(&self, lower_path: &str) -> bool {
        self.files.contains_key(lower_path)
    }

    /// Number of files read.
    pub fn len(&self) -> usize {
        self.files.len()
    }

    /// `true` when no file was read.
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }
}

/// One catalogue overlay whose signature is complete in the game folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlayMatch {
    pub listing_id: String,
    /// Signature paths, lower case.
    pub lower_paths: Vec<String>,
    /// The same files as they are written on disk, in the same order.
    pub disk_paths: Vec<String>,
}

// ---------------------------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------------------------

fn is_wotwmod_file_name(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("wotwmod"))
}

/// Reads the game folder without changing it: never follows a link or junction, goes at most
/// [`MAX_SCAN_DEPTH`] levels down, stops after [`MAX_SCAN_ENTRIES`] entries, skips the game's
/// own protected files and folders, and leaves out the game's mods (`.wotwmod` files and
/// unpacked mod folders under `Mods\`) because those are not overlays.
pub fn scan_game_folder(game_dir: &Path) -> GameFolderIndex {
    let mut index = GameFolderIndex::default();
    let Ok(root_meta) = fs::symlink_metadata(game_dir) else {
        return index;
    };
    if is_reparse_point(game_dir) || !root_meta.is_dir() {
        return index;
    }

    let mut seen_entries = 0usize;
    // (folder on disk, its relative path or "" for the root, depth of its entries)
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(game_dir.to_path_buf(), String::new(), 1)];

    while let Some((folder, prefix, depth)) = stack.pop() {
        let Ok(read) = fs::read_dir(&folder) else {
            continue;
        };
        let mut children: Vec<(String, PathBuf)> = read
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                Some((name, entry.path()))
            })
            .collect();
        children.sort_by(|a, b| a.0.cmp(&b.0));

        // Pushed in reverse so the stack pops them in name order.
        let mut folders: Vec<(PathBuf, String, usize)> = Vec::new();
        for (name, path) in children {
            let rel = if prefix.is_empty() {
                name.clone()
            } else {
                format!("{prefix}/{name}")
            };
            if is_protected_game_core_path(&rel) {
                continue;
            }
            seen_entries += 1;
            if seen_entries > MAX_SCAN_ENTRIES {
                index.truncated = true;
                return index;
            }
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_reparse_point(&path) {
                continue;
            }
            let lower_rel = rel.to_lowercase();
            let in_mods_root = prefix.eq_ignore_ascii_case("mods");
            if meta.is_dir() {
                if in_mods_root && path.join("mod.json").is_file() {
                    // An unpacked game mod, not an overlay.
                    continue;
                }
                if depth < MAX_SCAN_DEPTH {
                    folders.push((path, rel, depth + 1));
                }
            } else if meta.is_file() {
                if in_mods_root && is_wotwmod_file_name(&name) {
                    continue;
                }
                index.files.insert(lower_rel, rel);
            }
        }
        stack.extend(folders.into_iter().rev());
    }
    index
}

/// Lower-case relative paths of every file an enabled, Redline-managed overlay owns.
pub fn managed_overlay_paths(overlays_root: &Path, saved: &LauncherState) -> HashSet<String> {
    let mut managed = HashSet::new();
    for (id, record) in &saved.installed_overlays {
        if !record.enabled {
            continue;
        }
        let Ok(dir) = overlay_dir_for(overlays_root, id) else {
            continue;
        };
        let Ok(manifest) = load_overlay_manifest(&dir) else {
            continue;
        };
        for entry in manifest.files {
            managed.insert(entry.rel_path.to_lowercase());
        }
    }
    managed
}

// ---------------------------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------------------------

fn newest_first(versions: &[Version]) -> Vec<&Version> {
    let mut ordered: Vec<(usize, &Version)> = versions.iter().enumerate().collect();
    ordered.sort_by(|a, b| b.1.date.cmp(&a.1.date).then(b.0.cmp(&a.0)));
    ordered.into_iter().map(|(_, version)| version).collect()
}

/// The signature of the newest version of `listing` whose files are all in the game folder.
fn complete_signature(
    listing: &Listing,
    index: &GameFolderIndex,
    managed: &HashSet<String>,
) -> Option<OverlayMatch> {
    for version in newest_first(&listing.versions) {
        let Some(paths) = version.signature_paths.as_ref() else {
            continue;
        };
        if paths.is_empty() {
            continue;
        }
        let mut lower_paths = Vec::with_capacity(paths.len());
        let mut disk_paths = Vec::with_capacity(paths.len());
        let mut complete = true;
        for path in paths {
            let lower = path.to_lowercase();
            if !is_valid_signature_path(&lower) || is_protected_game_core_path(&lower) {
                complete = false;
                break;
            }
            match index.files.get(&lower) {
                Some(disk) if !managed.contains(&lower) => {
                    lower_paths.push(lower);
                    disk_paths.push(disk.clone());
                }
                _ => {
                    complete = false;
                    break;
                }
            }
        }
        if complete {
            return Some(OverlayMatch {
                listing_id: listing.id.clone(),
                lower_paths,
                disk_paths,
            });
        }
    }
    None
}

/// Every overlay listing with a signature that is complete in the game folder and that
/// Redline does not already manage. A file in `managed` does not count as present.
pub fn match_overlays(
    catalogue: &Catalogue,
    index: &GameFolderIndex,
    managed: &HashSet<String>,
    saved: &LauncherState,
) -> Vec<OverlayMatch> {
    catalogue
        .listings
        .iter()
        .filter(|listing| listing.kind == ListingKind::Overlay)
        .filter(|listing| !saved.installed_overlays.contains_key(&listing.id))
        .filter_map(|listing| complete_signature(listing, index, managed))
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Leftovers worth showing
// ---------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum MarkerKind {
    /// One file in the game folder's top level.
    File,
    /// A top-level folder.
    Folder,
    /// The `Mods\` folder, judged file by file because other overlays live in it.
    LooseMods,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    MelonLoader,
    ReShade,
    None,
}

struct Marker {
    id: &'static str,
    label: &'static str,
    /// Lower-case name of the file or folder in the game folder.
    name: &'static str,
    kind: MarkerKind,
    family: Family,
}

const MARKERS: &[Marker] = &[
    Marker {
        id: "melonloader",
        label: "MelonLoader folder",
        name: "melonloader",
        kind: MarkerKind::Folder,
        family: Family::MelonLoader,
    },
    Marker {
        id: "mods",
        label: "Mods folder",
        name: "mods",
        kind: MarkerKind::LooseMods,
        family: Family::None,
    },
    Marker {
        id: "plugins",
        label: "Plugins folder",
        name: "plugins",
        kind: MarkerKind::Folder,
        family: Family::MelonLoader,
    },
    Marker {
        id: "userdata",
        label: "UserData folder",
        name: "userdata",
        kind: MarkerKind::Folder,
        family: Family::MelonLoader,
    },
    Marker {
        id: "version-dll",
        label: "version.dll",
        name: "version.dll",
        kind: MarkerKind::File,
        family: Family::MelonLoader,
    },
    Marker {
        id: "winhttp-dll",
        label: "winhttp.dll",
        name: "winhttp.dll",
        kind: MarkerKind::File,
        family: Family::MelonLoader,
    },
    Marker {
        id: "dobby-dll",
        label: "dobby.dll",
        name: "dobby.dll",
        kind: MarkerKind::File,
        family: Family::MelonLoader,
    },
    Marker {
        id: "dxgi-dll",
        label: "dxgi.dll",
        name: "dxgi.dll",
        kind: MarkerKind::File,
        family: Family::ReShade,
    },
    Marker {
        id: "reshade-ini",
        label: "ReShade.ini",
        name: "reshade.ini",
        kind: MarkerKind::File,
        family: Family::ReShade,
    },
    Marker {
        id: "reshade-shaders",
        label: "reshade-shaders folder",
        name: "reshade-shaders",
        kind: MarkerKind::Folder,
        family: Family::ReShade,
    },
];

fn marker_covers(marker: &Marker, lower_path: &str) -> bool {
    match marker.kind {
        MarkerKind::File => lower_path == marker.name,
        MarkerKind::Folder | MarkerKind::LooseMods => lower_path
            .strip_prefix(marker.name)
            .is_some_and(|rest| rest.starts_with('/')),
    }
}

/// How many loose files are named before the rest is only counted.
const NAMED_LOOSE_MODS: usize = 6;

/// "Mods folder: A.dll, B.dll and 3 more". Code files come first: they are the mods, the rest
/// belongs to them.
fn loose_mods_label(
    folder: &str,
    lower_paths: &[&String],
    index: &GameFolderIndex,
    claimed: &HashSet<String>,
) -> String {
    let mut names: Vec<&str> = lower_paths
        .iter()
        .filter(|path| !claimed.contains(**path))
        .filter_map(|path| index.files.get(*path))
        .map(|rel| rel.rsplit('/').next().unwrap_or(rel))
        .collect();
    let is_code = |name: &str| name.to_ascii_lowercase().ends_with(".dll");
    if names.iter().any(|name| is_code(name)) {
        names.retain(|name| is_code(name));
    }
    names.sort_by_key(|name| name.to_lowercase());
    names.dedup();
    let more = names.len().saturating_sub(NAMED_LOOSE_MODS);
    names.truncate(NAMED_LOOSE_MODS);
    let listed = names.join(", ");
    if more > 0 {
        format!("{folder}: {listed} and {more} more")
    } else {
        format!("{folder}: {listed}")
    }
}

/// Well-known overlay folders and files that are present and that nothing explains: nothing
/// Redline manages and no matched overlay owns them. A family (MelonLoader, ReShade) counts
/// as explained once any file in it is claimed, because a loader's own folders and
/// generated files cannot be listed one by one.
pub fn leftover_items(
    index: &GameFolderIndex,
    claimed: &HashSet<String>,
) -> Vec<OtherGameFolderItem> {
    let family_explained = |family: Family| {
        family != Family::None
            && MARKERS
                .iter()
                .filter(|marker| marker.family == family)
                .any(|marker| claimed.iter().any(|path| marker_covers(marker, path)))
    };

    let mut items = Vec::new();
    for marker in MARKERS {
        let present: Vec<&String> = index
            .files
            .keys()
            .filter(|path| marker_covers(marker, path))
            .collect();
        if present.is_empty() {
            continue;
        }
        let unexplained = match marker.kind {
            MarkerKind::LooseMods => present.iter().any(|path| !claimed.contains(*path)),
            MarkerKind::File | MarkerKind::Folder => {
                !family_explained(marker.family)
                    && present.iter().any(|path| !claimed.contains(*path))
            }
        };
        if unexplained {
            // The Mods folder is named with what lies in it, or nobody knows what is meant.
            let label = match marker.kind {
                MarkerKind::LooseMods => loose_mods_label(marker.label, &present, index, claimed),
                MarkerKind::File | MarkerKind::Folder => marker.label.to_string(),
            };
            items.push(OtherGameFolderItem {
                id: marker.id.to_string(),
                label,
            });
        }
    }
    items
}

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

/// Pure part of detection: what `index` shows, given what Redline already manages.
pub fn detect_from_index(
    catalogue: &Catalogue,
    index: &GameFolderIndex,
    managed: &HashSet<String>,
    saved: &LauncherState,
) -> GameFolderDetection {
    let matches = match_overlays(catalogue, index, managed, saved);
    let mut claimed: HashSet<String> = managed.clone();
    for found in &matches {
        claimed.extend(found.lower_paths.iter().cloned());
    }
    // The index already leaves out what Redline manages, but a file Redline manages can sit
    // in the index when its manifest was read after the scan; claimed covers that too.
    let others = leftover_items(index, &claimed);
    GameFolderDetection {
        matches: matches
            .into_iter()
            .map(|found| DetectedOverlay {
                listing_id: found.listing_id,
                file_count: u32::try_from(found.lower_paths.len()).unwrap_or(u32::MAX),
            })
            .collect(),
        others,
    }
}

/// Scans the saved game folder (read only) and reports the catalogue overlays found in it and
/// the leftovers worth showing. No saved or valid game folder is an empty answer, not an error.
pub fn detect_overlays_in_dirs(
    overlays_root: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
) -> GameFolderDetection {
    let saved = state::load_state(state_dir);
    let Some(folder) = saved.game_folder.as_deref() else {
        return GameFolderDetection::default();
    };
    let game_dir = Path::new(folder);
    if validate_game_dir(game_dir).is_err() {
        return GameFolderDetection::default();
    }
    let index = scan_game_folder(game_dir);
    let managed = managed_overlay_paths(overlays_root, &saved);
    detect_from_index(catalogue, &index, &managed, &saved)
}

// ---------------------------------------------------------------------------------------------
// Adoption
// ---------------------------------------------------------------------------------------------

/// A hash over the adopted files, written where an installed overlay keeps its archive hash.
fn fingerprint(files: &[OverlayFileEntry]) -> String {
    let mut hasher = Sha256::new();
    for entry in files {
        hasher.update(entry.rel_path.to_lowercase().as_bytes());
        hasher.update([0u8]);
        hasher.update(entry.sha256.as_bytes());
        hasher.update(b"\n");
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// Refuses a source path that passes through any link or junction below the game folder.
fn ensure_no_link_below(game_dir: &Path, rel: &str) -> Result<(), String> {
    let mut current = game_dir.to_path_buf();
    for segment in rel.split('/') {
        current.push(segment);
        if is_reparse_point(&current) {
            return Err(format!(
                "Refused to follow a symlink or junction inside the game folder at \"{rel}\"."
            ));
        }
    }
    Ok(())
}

/// Takes over the detected overlay `listing_id` so Redline manages it like any overlay.
///
/// The recognised files are copied (never moved) from the game folder into
/// `<overlays_root>\<id>\payload\`, `manifest.json` is built from the real files (relative
/// path, SHA-256, size), and the overlay is recorded as installed and on with the version
/// [`ADOPTED_VERSION`]. Disable, Remove and Update then work through the normal overlay code,
/// and Update replaces it with the verified catalogue version. Needs the game closed. Refuses
/// when the overlay is already managed, is no longer fully in the game folder, or another
/// enabled overlay already manages one of the same files.
pub fn adopt_detected_overlay(
    overlays_root: &Path,
    game_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    listing_id: &str,
    game_running: bool,
) -> Result<OverlayOpOutcome, String> {
    if !is_valid_mod_id(listing_id) {
        return Err("Invalid overlay id.".to_string());
    }
    if game_running {
        return Ok(OverlayOpOutcome::GameRunning);
    }
    let canonical_game = validate_game_dir(game_dir)?;
    let saved = state::load_state(state_dir);
    if saved.installed_overlays.contains_key(listing_id) {
        return Err("Redline already manages this overlay.".to_string());
    }

    // Matched without the "managed" exclusion, so a file another overlay owns shows up as a
    // conflict below rather than as "not found".
    let index = scan_game_folder(game_dir);
    let found = match_overlays(catalogue, &index, &HashSet::new(), &saved)
        .into_iter()
        .find(|candidate| candidate.listing_id == listing_id)
        .ok_or_else(|| "These files are no longer in your game folder.".to_string())?;

    let mut disk_paths = Vec::with_capacity(found.disk_paths.len());
    for raw in &found.disk_paths {
        disk_paths.push(verify_overlay_rel_path(raw)?);
    }
    disk_paths.sort();
    let target_refs: Vec<&str> = disk_paths.iter().map(String::as_str).collect();
    check_enabled_overlay_conflicts(overlays_root, &saved, listing_id, &target_refs)?;

    ensure_not_reparse_point(overlays_root)?;
    fs::create_dir_all(overlays_root)
        .map_err(|error| format!("Could not create Overlays folder: {error}"))?;
    ensure_not_reparse_point(overlays_root)?;
    let overlay_dir = overlay_dir_for(overlays_root, listing_id)?;
    ensure_not_reparse_point(&overlay_dir)?;

    // Copy every file into a staging folder first, hashing the copy.
    let nonce = next_temp_nonce();
    let mut staging = TempDirGuard::new(overlays_root.join(format!(".{listing_id}.adopt-{nonce}")));
    fs::create_dir_all(staging.path())
        .map_err(|error| format!("Could not prepare the overlay copy: {error}"))?;

    let mut files = Vec::with_capacity(disk_paths.len());
    let mut total_bytes = 0u64;
    for rel in &disk_paths {
        ensure_no_link_below(game_dir, rel)?;
        let source = join_rel_path(game_dir, rel);
        let meta = fs::symlink_metadata(&source)
            .map_err(|error| format!("Could not read \"{rel}\": {error}"))?;
        if !meta.is_file() {
            return Err(format!("\"{rel}\" is not a regular file."));
        }
        let canonical_parent = source
            .parent()
            .map(fs::canonicalize)
            .and_then(Result::ok)
            .ok_or_else(|| format!("Could not verify the folder of \"{rel}\"."))?;
        if !canonical_parent.starts_with(&canonical_game) {
            return Err(format!(
                "Refused to read outside the game folder: \"{rel}\"."
            ));
        }

        let target = join_rel_path(staging.path(), rel);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("Could not prepare the overlay copy: {error}"))?;
        }
        fs::copy(&source, &target).map_err(|error| format!("Could not copy \"{rel}\": {error}"))?;
        let size_bytes = fs::metadata(&target)
            .map_err(|error| format!("Could not read the copy of \"{rel}\": {error}"))?
            .len();
        let sha256 = sha256_file_lower(&target)?;
        total_bytes = total_bytes.saturating_add(size_bytes);
        files.push(OverlayFileEntry {
            rel_path: rel.clone(),
            sha256,
            size_bytes,
            original_sha256: None,
        });
    }

    // Only now touch Redline's own storage. A folder left behind with no record is an
    // orphan of an earlier attempt and is replaced.
    if overlay_dir.exists() {
        fs::remove_dir_all(&overlay_dir)
            .map_err(|error| format!("Could not replace an old overlay folder: {error}"))?;
    }
    fs::create_dir_all(&overlay_dir)
        .map_err(|error| format!("Could not create the overlay folder: {error}"))?;
    let mut finish = || -> Result<(), String> {
        fs::rename(staging.path(), payload_dir_for(&overlay_dir))
            .map_err(|error| format!("Could not store the overlay copy: {error}"))?;
        staging.disarm();

        let print = fingerprint(&files);
        let manifest = OverlayManifest {
            id: listing_id.to_string(),
            version: ADOPTED_VERSION.to_string(),
            archive_sha256: print.clone(),
            files: files.clone(),
            backed_up_paths: Vec::new(),
            created_dirs: Vec::new(),
        };
        save_overlay_manifest(&overlay_dir, &manifest)?;

        let mut latest = state::load_state(state_dir);
        latest.installed_overlays.insert(
            listing_id.to_string(),
            InstalledOverlayRecord {
                id: listing_id.to_string(),
                version: ADOPTED_VERSION.to_string(),
                sha256: print,
                size_bytes: total_bytes,
                enabled: true,
                scanned: false,
                excluded_defender: false,
                start_file: None,
                file_count: u32::try_from(files.len()).unwrap_or(u32::MAX),
                installed_at: current_iso_timestamp(),
            },
        );
        state::save_state(state_dir, &latest)
    };
    if let Err(reason) = finish() {
        let _ = fs::remove_dir_all(&overlay_dir);
        return Err(reason);
    }
    Ok(OverlayOpOutcome::Done)
}

#[cfg(test)]
mod tests {
    use super::super::overlays::disable_overlay_in_dirs;
    use super::super::overlays::enable_overlay_in_dirs;
    use super::super::overlays::install_overlay_from_verified_zip;
    use super::super::overlays::is_overlay_conflict_error;
    use super::super::overlays::remove_overlay_in_dirs;
    use super::*;
    use crate::catalogue::PulledReason;
    use crate::game;
    use std::io::Write as _;
    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    struct TestDir {
        path: PathBuf,
    }

    impl TestDir {
        fn new(label: &str) -> Self {
            let nonce = next_temp_nonce();
            let path = std::env::temp_dir().join(format!("redline-detect-test-{label}-{nonce}"));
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
        let game_dir = root.join("Game");
        fs::create_dir_all(&game_dir).expect("create game dir");
        fs::write(game_dir.join(game::GAME_EXE_NAME), b"game-exe").expect("write game exe");
        game_dir
    }

    fn put(game_dir: &Path, rel: &str, bytes: &[u8]) {
        let path = join_rel_path(game_dir, rel);
        fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
        fs::write(path, bytes).expect("write file");
    }

    struct VersionSpec<'a> {
        version: &'a str,
        date: &'a str,
        signature: Option<&'a [&'a str]>,
        pulled: Option<PulledReason>,
    }

    fn overlay_listing(id: &str, kind: ListingKind, versions: &[VersionSpec<'_>]) -> Listing {
        Listing {
            id: id.to_string(),
            kind,
            category: "Frameworks".to_string(),
            title: format!("Title {id}"),
            creator: "A creator".to_string(),
            co_owners: Vec::new(),
            description: "Text.".to_string(),
            screenshots: Vec::new(),
            parts: Vec::new(),
            dependencies: Vec::new(),
            pack_only: false,
            testing: false,
            labels: Vec::new(),
            addons: Vec::new(),
            donation_link: None,
            source_url: None,
            license: None,
            needs_redline: None,
            broken_for_builds: Vec::new(),
            video: None,
            versions: versions
                .iter()
                .map(|spec| Version {
                    version: spec.version.to_string(),
                    game_build: 1,
                    date: spec.date.to_string(),
                    notes: String::new(),
                    bundle_sha256: "a".repeat(64),
                    size_bytes: 10,
                    file_url: "https://files.example/x.zip".to_string(),
                    fallback_url: None,
                    pulled: spec.pulled,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: spec
                        .signature
                        .map(|paths| paths.iter().map(|p| (*p).to_string()).collect()),
                })
                .collect(),
        }
    }

    fn one_version<'a>(signature: &'a [&'a str]) -> Vec<VersionSpec<'a>> {
        vec![VersionSpec {
            version: "1.0.0",
            date: "2026-12-01",
            signature: Some(signature),
            pulled: None,
        }]
    }

    fn catalogue_of(listings: Vec<Listing>) -> Catalogue {
        Catalogue {
            schema_version: 1,
            generated_at: "2026-12-15T12:00:00Z".to_string(),
            number: 1,
            status: Vec::new(),
            news: Vec::new(),
            builds: Vec::new(),
            listings,
        }
    }

    fn state_with_game(state_dir: &Path, game_dir: &Path) {
        let mut saved = state::load_state(state_dir);
        saved.game_folder = Some(game_dir.to_string_lossy().into_owned());
        state::save_state(state_dir, &saved).expect("save state");
    }

    const MELON: &[&str] = &["version.dll", "MelonLoader/Dependencies/core.dll"];

    fn melon_catalogue() -> Catalogue {
        catalogue_of(vec![overlay_listing(
            "slythixx.melonloader",
            ListingKind::Overlay,
            &one_version(MELON),
        )])
    }

    // ------------------------------------------------------------------ scanning

    #[test]
    fn scan_reads_files_case_insensitively_and_leaves_out_the_games_own_files() {
        let dir = TestDir::new("scan-basic");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "Version.DLL", b"x");
        put(&game_dir, "MelonLoader/Dependencies/Core.dll", b"x");
        put(&game_dir, "War of the Worlds_Data/Managed/a.dll", b"x");
        put(&game_dir, "MonoBleedingEdge/EmbedRuntime/b.dll", b"x");
        put(&game_dir, "Mods/Real.wotwmod", b"x");
        put(&game_dir, "Mods/Unpacked/mod.json", b"{}");
        put(&game_dir, "Mods/Unpacked/content.wotw", b"x");
        put(&game_dir, "Mods/F18Flight.dll", b"x");

        let index = scan_game_folder(&game_dir);
        assert!(index.contains("version.dll"));
        assert_eq!(index.files["version.dll"], "Version.DLL");
        assert!(index.contains("melonloader/dependencies/core.dll"));
        assert!(index.contains("mods/f18flight.dll"));
        assert!(!index.contains("mods/real.wotwmod"));
        assert!(!index.contains("mods/unpacked/mod.json"));
        assert!(!index.contains("mods/unpacked/content.wotw"));
        assert!(
            !index
                .files
                .keys()
                .any(|p| p.starts_with("war of the worlds_data"))
        );
        assert!(
            !index
                .files
                .keys()
                .any(|p| p.starts_with("monobleedingedge"))
        );
        assert!(!index.truncated);
    }

    #[test]
    fn scan_stops_at_the_depth_limit() {
        let dir = TestDir::new("scan-depth");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "a/b/c/d/e/six.txt", b"x");
        put(&game_dir, "a/b/c/d/e/f/seven.txt", b"x");
        let index = scan_game_folder(&game_dir);
        assert!(index.contains("a/b/c/d/e/six.txt"));
        assert!(!index.contains("a/b/c/d/e/f/seven.txt"));
    }

    #[test]
    fn scan_stops_at_the_entry_cap() {
        let dir = TestDir::new("scan-cap");
        let game_dir = make_game_dir(dir.path());
        let bulk = game_dir.join("bulk");
        fs::create_dir_all(&bulk).expect("bulk");
        for n in 0..(MAX_SCAN_ENTRIES + 50) {
            fs::write(bulk.join(format!("f{n:06}.txt")), b"").expect("write");
        }
        let index = scan_game_folder(&game_dir);
        assert!(index.truncated);
        assert!(index.len() <= MAX_SCAN_ENTRIES);
    }

    #[cfg(windows)]
    #[test]
    fn scan_never_follows_a_junction() {
        let dir = TestDir::new("scan-junction");
        let game_dir = make_game_dir(dir.path());
        let outside = dir.path().join("Outside");
        fs::create_dir_all(&outside).expect("outside");
        fs::write(outside.join("secret.dll"), b"x").expect("secret");
        let link = game_dir.join("Linked");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&outside)
            .output();
        let Ok(output) = status else { return };
        if !output.status.success() {
            // Junctions could not be made here; nothing to prove.
            return;
        }
        let index = scan_game_folder(&game_dir);
        assert!(!index.files.keys().any(|p| p.starts_with("linked")));
        assert!(!index.contains("linked/secret.dll"));
    }

    // ------------------------------------------------------------------ matching

    #[test]
    fn a_listing_matches_only_when_every_signature_path_exists() {
        let dir = TestDir::new("match-all");
        let game_dir = make_game_dir(dir.path());
        let catalogue = melon_catalogue();
        let saved = LauncherState::default();
        let managed = HashSet::new();

        put(&game_dir, "version.dll", b"v");
        let index = scan_game_folder(&game_dir);
        assert!(match_overlays(&catalogue, &index, &managed, &saved).is_empty());

        // Written with different capitals than the catalogue: still a match.
        put(&game_dir, "MELONLOADER/dependencies/CORE.DLL", b"c");
        let index = scan_game_folder(&game_dir);
        let found = match_overlays(&catalogue, &index, &managed, &saved);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].listing_id, "slythixx.melonloader");
        assert_eq!(found[0].lower_paths.len(), 2);
        assert!(
            found[0]
                .disk_paths
                .contains(&"MELONLOADER/dependencies/CORE.DLL".to_string())
        );
    }

    #[test]
    fn listings_without_a_signature_or_of_other_kinds_never_match() {
        let dir = TestDir::new("match-kinds");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        let catalogue = catalogue_of(vec![
            overlay_listing(
                "overlay.nosig",
                ListingKind::Overlay,
                &[VersionSpec {
                    version: "1.0.0",
                    date: "2026-12-01",
                    signature: None,
                    pulled: None,
                }],
            ),
            overlay_listing("overlay.empty", ListingKind::Overlay, &one_version(&[])),
            overlay_listing("a.tool", ListingKind::Tool, &one_version(&["version.dll"])),
            overlay_listing("a.mod", ListingKind::Mod, &one_version(&["version.dll"])),
        ]);
        let index = scan_game_folder(&game_dir);
        assert!(
            match_overlays(
                &catalogue,
                &index,
                &HashSet::new(),
                &LauncherState::default()
            )
            .is_empty()
        );
    }

    #[test]
    fn an_overlay_redline_already_manages_is_not_reported() {
        let dir = TestDir::new("match-managed");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        let catalogue = melon_catalogue();
        let index = scan_game_folder(&game_dir);

        let mut saved = LauncherState::default();
        saved.installed_overlays.insert(
            "slythixx.melonloader".to_string(),
            InstalledOverlayRecord {
                id: "slythixx.melonloader".to_string(),
                version: "0.6.6".to_string(),
                sha256: "0".repeat(64),
                size_bytes: 1,
                enabled: true,
                scanned: false,
                excluded_defender: false,
                start_file: None,
                file_count: 2,
                installed_at: "2026-12-15T12:00:00Z".to_string(),
            },
        );
        assert!(match_overlays(&catalogue, &index, &HashSet::new(), &saved).is_empty());
    }

    #[test]
    fn files_owned_by_another_enabled_overlay_do_not_count_as_found() {
        let dir = TestDir::new("match-other-managed");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        let index = scan_game_folder(&game_dir);
        let managed: HashSet<String> = ["version.dll".to_string()].into_iter().collect();
        assert!(
            match_overlays(
                &melon_catalogue(),
                &index,
                &managed,
                &LauncherState::default()
            )
            .is_empty()
        );
    }

    #[test]
    fn the_newest_complete_version_signature_wins_and_a_partial_one_is_skipped() {
        let dir = TestDir::new("match-versions");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "old.dll", b"o");
        put(&game_dir, "shared.dll", b"s");
        let catalogue = catalogue_of(vec![overlay_listing(
            "an.overlay",
            ListingKind::Overlay,
            &[
                VersionSpec {
                    version: "1.0.0",
                    date: "2026-01-01",
                    signature: Some(&["old.dll", "shared.dll"]),
                    pulled: None,
                },
                VersionSpec {
                    version: "2.0.0",
                    date: "2026-06-01",
                    signature: Some(&["new.dll", "shared.dll"]),
                    pulled: None,
                },
            ],
        )]);
        let index = scan_game_folder(&game_dir);
        let found = match_overlays(
            &catalogue,
            &index,
            &HashSet::new(),
            &LauncherState::default(),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].lower_paths, vec!["old.dll", "shared.dll"]);
    }

    #[test]
    fn a_signature_naming_a_protected_game_file_never_matches() {
        let dir = TestDir::new("match-protected");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "UnityPlayer.dll", b"u");
        put(&game_dir, "version.dll", b"v");
        let catalogue = catalogue_of(vec![overlay_listing(
            "bad.overlay",
            ListingKind::Overlay,
            &one_version(&["version.dll", "unityplayer.dll"]),
        )]);
        let index = scan_game_folder(&game_dir);
        assert!(
            match_overlays(
                &catalogue,
                &index,
                &HashSet::new(),
                &LauncherState::default()
            )
            .is_empty()
        );
    }

    // ------------------------------------------------------------------ leftovers

    fn others(game_dir: &Path, catalogue: &Catalogue) -> Vec<String> {
        let index = scan_game_folder(game_dir);
        detect_from_index(
            catalogue,
            &index,
            &HashSet::new(),
            &LauncherState::default(),
        )
        .others
        .into_iter()
        .map(|item| item.id)
        .collect()
    }

    #[test]
    fn unmatched_well_known_files_are_listed_and_nothing_else_is() {
        let dir = TestDir::new("others");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "dxgi.dll", b"d");
        put(&game_dir, "ReShade.ini", b"i");
        put(&game_dir, "reshade-shaders/Shaders/a.fx", b"f");
        put(&game_dir, "UserData/MelonPreferences.cfg", b"p");
        put(&game_dir, "Mods/Real.wotwmod", b"m");
        put(&game_dir, "Mods/Tank.dll", b"t");
        put(&game_dir, "readme.txt", b"r");
        put(&game_dir, "Unrelated/file.bin", b"u");

        let found = others(&game_dir, &catalogue_of(Vec::new()));
        assert_eq!(
            found,
            vec![
                "mods",
                "userdata",
                "version-dll",
                "dxgi-dll",
                "reshade-ini",
                "reshade-shaders"
            ]
        );
    }

    #[test]
    fn mods_is_not_listed_when_it_holds_only_game_mods() {
        let dir = TestDir::new("others-mods");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "Mods/Real.wotwmod", b"m");
        put(&game_dir, "Mods/Unpacked/mod.json", b"{}");
        assert!(others(&game_dir, &catalogue_of(Vec::new())).is_empty());
    }

    #[test]
    fn a_matched_overlays_family_is_not_repeated_as_other_files() {
        let dir = TestDir::new("others-family");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        put(&game_dir, "MelonLoader/net6/extra.dll", b"e");
        put(&game_dir, "UserData/MelonPreferences.cfg", b"p");
        put(&game_dir, "Plugins/p.dll", b"p");
        put(&game_dir, "dxgi.dll", b"d");

        let index = scan_game_folder(&game_dir);
        let detection = detect_from_index(
            &melon_catalogue(),
            &index,
            &HashSet::new(),
            &LauncherState::default(),
        );
        assert_eq!(detection.matches.len(), 1);
        assert_eq!(detection.matches[0].file_count, 2);
        // MelonLoader's folders and files are explained by the match; ReShade's are not.
        let ids: Vec<&str> = detection
            .others
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, vec!["dxgi-dll"]);
    }

    #[test]
    fn loose_files_in_mods_stay_listed_when_a_loader_is_matched() {
        let dir = TestDir::new("others-mods-loose");
        let game_dir = make_game_dir(dir.path());
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        put(&game_dir, "Mods/Unknown.dll", b"u");
        let index = scan_game_folder(&game_dir);
        let detection = detect_from_index(
            &melon_catalogue(),
            &index,
            &HashSet::new(),
            &LauncherState::default(),
        );
        let ids: Vec<&str> = detection
            .others
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, vec!["mods"]);
        assert_eq!(detection.others[0].label, "Mods folder: Unknown.dll");
    }

    #[test]
    fn loose_mods_are_named_a_few_of_them_and_their_code_only() {
        let dir = TestDir::new("loose-names");
        let game_dir = make_game_dir(dir.path());
        for letter in ["H", "g", "F", "E", "D", "C", "B", "A"] {
            put(&game_dir, &format!("Mods/OpenRH/{letter}.dll"), b"x");
        }
        put(&game_dir, "Mods/OpenRH/Assets/picture.png", b"p");
        let index = scan_game_folder(&game_dir);
        let claimed = HashSet::from(["mods/openrh/a.dll".to_string()]);
        let items = leftover_items(&index, &claimed);
        assert_eq!(
            items[0].label,
            "Mods folder: B.dll, C.dll, D.dll, E.dll, F.dll, g.dll and 1 more"
        );

        let none = HashSet::from_iter(index.files.keys().cloned());
        assert!(leftover_items(&index, &none).is_empty());
    }

    #[test]
    fn detection_without_a_valid_game_folder_is_empty() {
        let dir = TestDir::new("detect-nofolder");
        let state_dir = dir.path().join("State");
        let overlays_root = dir.path().join("Overlays");
        let none = detect_overlays_in_dirs(&overlays_root, &state_dir, &melon_catalogue());
        assert_eq!(none, GameFolderDetection::default());

        let not_a_game = dir.path().join("NotAGame");
        fs::create_dir_all(&not_a_game).expect("dir");
        state_with_game(&state_dir, &not_a_game);
        let still_none = detect_overlays_in_dirs(&overlays_root, &state_dir, &melon_catalogue());
        assert_eq!(still_none, GameFolderDetection::default());
    }

    #[test]
    fn detection_leaves_the_game_folder_untouched() {
        let dir = TestDir::new("detect-readonly");
        let game_dir = make_game_dir(dir.path());
        let state_dir = dir.path().join("State");
        let overlays_root = dir.path().join("Overlays");
        put(&game_dir, "version.dll", b"v");
        put(&game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        state_with_game(&state_dir, &game_dir);

        let snapshot = |root: &Path| -> BTreeMap<String, u64> {
            let mut out = BTreeMap::new();
            let mut stack = vec![root.to_path_buf()];
            while let Some(folder) = stack.pop() {
                for entry in fs::read_dir(folder).expect("read").flatten() {
                    let meta = entry.metadata().expect("meta");
                    if meta.is_dir() {
                        stack.push(entry.path());
                    }
                    out.insert(entry.path().to_string_lossy().into_owned(), meta.len());
                }
            }
            out
        };
        let before = snapshot(&game_dir);
        let detection = detect_overlays_in_dirs(&overlays_root, &state_dir, &melon_catalogue());
        assert_eq!(detection.matches.len(), 1);
        assert_eq!(before, snapshot(&game_dir));
        assert!(!overlays_root.exists());
    }

    #[test]
    fn detection_skips_overlays_redline_enabled_and_their_files() {
        let dir = TestDir::new("detect-managed");
        let overlays_root = dir.path().join("Overlays");
        let state_dir = dir.path().join("State");
        let game_dir = make_game_dir(dir.path());
        state_with_game(&state_dir, &game_dir);

        let zip_path = dir.path().join("melon.zip");
        write_zip(
            &zip_path,
            &[
                ("version.dll", b"v".as_slice()),
                ("MelonLoader/Dependencies/core.dll", b"c".as_slice()),
            ],
        );
        install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            "slythixx.melonloader",
            "0.6.6",
            &"1".repeat(64),
            100,
            &zip_path,
            None,
            false,
            false,
            true,
            false,
        )
        .expect("install and enable");

        // Another listing with the same files, and the managed overlay itself.
        let catalogue = catalogue_of(vec![
            overlay_listing(
                "slythixx.melonloader",
                ListingKind::Overlay,
                &one_version(MELON),
            ),
            overlay_listing("copycat.overlay", ListingKind::Overlay, &one_version(MELON)),
        ]);
        let detection = detect_overlays_in_dirs(&overlays_root, &state_dir, &catalogue);
        assert!(detection.matches.is_empty(), "{detection:?}");
        assert!(detection.others.is_empty(), "{detection:?}");
    }

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = fs::File::create(path).expect("create zip");
        let mut writer = zip::ZipWriter::new(file);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for &(name, data) in entries {
            writer.start_file(name, options).expect("start entry");
            writer.write_all(data).expect("write entry");
        }
        writer.finish().expect("finish zip");
    }

    // ------------------------------------------------------------------ adoption

    struct Rig {
        dir: TestDir,
        game_dir: PathBuf,
        state_dir: PathBuf,
        overlays_root: PathBuf,
    }

    fn rig(label: &str) -> Rig {
        let dir = TestDir::new(label);
        let game_dir = make_game_dir(dir.path());
        let state_dir = dir.path().join("State");
        let overlays_root = dir.path().join("Overlays");
        state_with_game(&state_dir, &game_dir);
        Rig {
            dir,
            game_dir,
            state_dir,
            overlays_root,
        }
    }

    fn adopt(rig: &Rig, catalogue: &Catalogue, id: &str) -> Result<OverlayOpOutcome, String> {
        adopt_detected_overlay(
            &rig.overlays_root,
            &rig.game_dir,
            &rig.state_dir,
            catalogue,
            id,
            false,
        )
    }

    #[test]
    fn adopt_copies_the_files_builds_a_manifest_and_records_it_enabled() {
        let rig = rig("adopt-basic");
        put(&rig.game_dir, "Version.dll", b"proxy");
        put(
            &rig.game_dir,
            "MelonLoader/Dependencies/core.dll",
            b"core-bytes",
        );
        put(
            &rig.game_dir,
            "MelonLoader/Logs/latest.log",
            b"not in the signature",
        );
        put(&rig.game_dir, "Mods/Own.dll", b"untouched");

        let outcome = adopt(&rig, &melon_catalogue(), "slythixx.melonloader").expect("adopt");
        assert_eq!(outcome, OverlayOpOutcome::Done);

        // Copy, never move: the game folder is unchanged.
        assert_eq!(
            fs::read(rig.game_dir.join("Version.dll")).unwrap(),
            b"proxy"
        );
        assert!(
            rig.game_dir
                .join("MelonLoader/Dependencies/core.dll")
                .is_file()
        );
        assert!(rig.game_dir.join("MelonLoader/Logs/latest.log").is_file());

        let overlay_dir = rig.overlays_root.join("slythixx.melonloader");
        let payload = overlay_dir.join("payload");
        assert_eq!(fs::read(payload.join("Version.dll")).unwrap(), b"proxy");
        assert_eq!(
            fs::read(payload.join("MelonLoader/Dependencies/core.dll")).unwrap(),
            b"core-bytes"
        );
        // Only the recognised files are taken over.
        assert!(!payload.join("MelonLoader/Logs/latest.log").exists());
        assert!(!payload.join("Mods").exists());

        let manifest = load_overlay_manifest(&overlay_dir).expect("manifest");
        assert_eq!(manifest.version, ADOPTED_VERSION);
        assert!(manifest.backed_up_paths.is_empty());
        assert!(manifest.created_dirs.is_empty());
        let by_path: BTreeMap<&str, &OverlayFileEntry> = manifest
            .files
            .iter()
            .map(|entry| (entry.rel_path.as_str(), entry))
            .collect();
        assert_eq!(by_path.len(), 2);
        let version_entry = by_path["Version.dll"];
        assert_eq!(version_entry.size_bytes, 5);
        assert_eq!(
            version_entry.sha256,
            sha256_file_lower(&payload.join("Version.dll")).unwrap()
        );
        assert!(by_path.contains_key("MelonLoader/Dependencies/core.dll"));

        let saved = state::load_state(&rig.state_dir);
        let record = &saved.installed_overlays["slythixx.melonloader"];
        assert!(record.enabled);
        assert_eq!(record.version, "unknown");
        assert_eq!(record.file_count, 2);
        assert_eq!(record.size_bytes, 5 + 10);

        // Once managed, it is no longer reported as found.
        let detection =
            detect_overlays_in_dirs(&rig.overlays_root, &rig.state_dir, &melon_catalogue());
        assert!(detection.matches.is_empty());
        // Only the unrelated file in Mods is left over; the loader itself is explained.
        let ids: Vec<&str> = detection
            .others
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, vec!["mods"], "{detection:?}");
    }

    #[test]
    fn an_adopted_overlay_disables_enables_and_removes_like_any_overlay() {
        let rig = rig("adopt-lifecycle");
        put(&rig.game_dir, "version.dll", b"proxy");
        put(&rig.game_dir, "MelonLoader/Dependencies/core.dll", b"core");
        put(&rig.game_dir, "Mods/Own.dll", b"own");
        adopt(&rig, &melon_catalogue(), "slythixx.melonloader").expect("adopt");

        assert_eq!(
            disable_overlay_in_dirs(
                &rig.overlays_root,
                &rig.game_dir,
                &rig.state_dir,
                "slythixx.melonloader",
                false
            )
            .expect("disable"),
            OverlayOpOutcome::Done
        );
        assert!(!rig.game_dir.join("version.dll").exists());
        assert!(
            !rig.game_dir
                .join("MelonLoader/Dependencies/core.dll")
                .exists()
        );
        assert!(rig.game_dir.join("Mods/Own.dll").is_file());

        assert_eq!(
            enable_overlay_in_dirs(
                &rig.overlays_root,
                &rig.game_dir,
                &rig.state_dir,
                "slythixx.melonloader",
                false
            )
            .expect("enable"),
            OverlayOpOutcome::Done
        );
        assert_eq!(
            fs::read(rig.game_dir.join("version.dll")).unwrap(),
            b"proxy"
        );

        assert_eq!(
            remove_overlay_in_dirs(
                &rig.overlays_root,
                Some(&rig.game_dir),
                &rig.state_dir,
                "slythixx.melonloader",
                false
            )
            .expect("remove"),
            OverlayOpOutcome::Done
        );
        assert!(!rig.game_dir.join("version.dll").exists());
        assert!(!rig.overlays_root.join("slythixx.melonloader").exists());
        assert!(
            state::load_state(&rig.state_dir)
                .installed_overlays
                .is_empty()
        );
    }

    #[test]
    fn update_replaces_an_adopted_overlay_with_the_verified_version() {
        let rig = rig("adopt-update");
        put(&rig.game_dir, "version.dll", b"old-proxy");
        put(
            &rig.game_dir,
            "MelonLoader/Dependencies/core.dll",
            b"old-core",
        );
        adopt(&rig, &melon_catalogue(), "slythixx.melonloader").expect("adopt");

        let zip_path = rig.dir.path().join("verified.zip");
        write_zip(
            &zip_path,
            &[
                ("version.dll", b"new-proxy".as_slice()),
                ("MelonLoader/Dependencies/core.dll", b"new-core".as_slice()),
                ("MelonLoader/Dependencies/extra.dll", b"extra".as_slice()),
            ],
        );
        let record = install_overlay_from_verified_zip(
            &rig.overlays_root,
            Some(&rig.game_dir),
            &rig.state_dir,
            "slythixx.melonloader",
            "0.6.6",
            &"2".repeat(64),
            300,
            &zip_path,
            None,
            true,
            false,
            false,
            false,
        )
        .expect("update");
        assert!(record.enabled);
        assert_eq!(record.version, "0.6.6");
        assert_eq!(record.file_count, 3);
        assert_eq!(
            fs::read(rig.game_dir.join("version.dll")).unwrap(),
            b"new-proxy"
        );
        assert!(
            rig.game_dir
                .join("MelonLoader/Dependencies/extra.dll")
                .is_file()
        );
    }

    #[test]
    fn adopt_refuses_while_the_game_runs_and_changes_nothing() {
        let rig = rig("adopt-running");
        put(&rig.game_dir, "version.dll", b"v");
        put(&rig.game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        let outcome = adopt_detected_overlay(
            &rig.overlays_root,
            &rig.game_dir,
            &rig.state_dir,
            &melon_catalogue(),
            "slythixx.melonloader",
            true,
        )
        .expect("outcome");
        assert_eq!(outcome, OverlayOpOutcome::GameRunning);
        assert!(!rig.overlays_root.exists());
        assert!(
            state::load_state(&rig.state_dir)
                .installed_overlays
                .is_empty()
        );
    }

    #[test]
    fn adopt_refuses_when_the_files_are_gone_or_the_overlay_is_already_managed() {
        let rig = rig("adopt-refusals");
        put(&rig.game_dir, "version.dll", b"v");
        // core.dll is missing.
        let missing = adopt(&rig, &melon_catalogue(), "slythixx.melonloader").unwrap_err();
        assert!(
            missing.contains("no longer in your game folder"),
            "{missing}"
        );

        let unknown = adopt(&rig, &melon_catalogue(), "not.in.catalogue").unwrap_err();
        assert!(
            unknown.contains("no longer in your game folder"),
            "{unknown}"
        );
        assert!(
            adopt(&rig, &melon_catalogue(), "x")
                .unwrap_err()
                .contains("Invalid")
        );

        put(&rig.game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        adopt(&rig, &melon_catalogue(), "slythixx.melonloader").expect("adopt");
        let again = adopt(&rig, &melon_catalogue(), "slythixx.melonloader").unwrap_err();
        assert!(again.contains("already manages"), "{again}");
    }

    #[test]
    fn adopt_refuses_when_another_enabled_overlay_claims_the_same_files() {
        let rig = rig("adopt-conflict");
        let zip_path = rig.dir.path().join("other.zip");
        write_zip(
            &zip_path,
            &[
                ("version.dll", b"other".as_slice()),
                ("MelonLoader/Dependencies/core.dll", b"other".as_slice()),
            ],
        );
        install_overlay_from_verified_zip(
            &rig.overlays_root,
            Some(&rig.game_dir),
            &rig.state_dir,
            "other.loader",
            "1.0.0",
            &"3".repeat(64),
            10,
            &zip_path,
            None,
            false,
            false,
            true,
            false,
        )
        .expect("install other");

        let error = adopt(&rig, &melon_catalogue(), "slythixx.melonloader").unwrap_err();
        assert!(is_overlay_conflict_error(&error), "{error}");
        assert!(error.contains("other.loader"), "{error}");
        assert!(!rig.overlays_root.join("slythixx.melonloader").exists());
        assert!(
            !state::load_state(&rig.state_dir)
                .installed_overlays
                .contains_key("slythixx.melonloader")
        );
    }

    #[test]
    fn adopt_leaves_no_staging_folder_behind_and_replaces_an_orphan_folder() {
        let rig = rig("adopt-orphan");
        put(&rig.game_dir, "version.dll", b"v");
        put(&rig.game_dir, "MelonLoader/Dependencies/core.dll", b"c");
        let orphan = rig.overlays_root.join("slythixx.melonloader");
        fs::create_dir_all(orphan.join("payload")).expect("orphan");
        fs::write(orphan.join("payload/stale.bin"), b"stale").expect("stale");

        adopt(&rig, &melon_catalogue(), "slythixx.melonloader").expect("adopt");
        assert!(!orphan.join("payload/stale.bin").exists());
        let leftovers: Vec<String> = fs::read_dir(&rig.overlays_root)
            .expect("read")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(leftovers, vec!["slythixx.melonloader"]);
    }

    #[test]
    fn marker_table_uses_unique_ids_and_lower_case_names() {
        let mut seen = HashSet::new();
        for marker in MARKERS {
            assert!(seen.insert(marker.id), "duplicate id {}", marker.id);
            assert_eq!(marker.name, marker.name.to_lowercase());
        }
    }
}
