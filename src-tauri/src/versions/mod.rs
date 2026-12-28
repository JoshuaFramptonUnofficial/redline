//! Kept game versions: full copies of the game folder that can be played later.
//!
//! Steam only has the newest build. A kept version is a copy of the whole game folder, made by
//! Redline where the player chose, or a folder the player already had. It is started directly
//! with the app id in the environment, which is what Steam does; the game still asks Steam
//! whether the player owns it, so Steam has to be running.
//!
//! What a copy never does: replace or change anything in Steam's folder, count as finished
//! before every file was read back, or leave a half copy behind under a real name. What removing
//! never does: touch a folder that does not carry Redline's own list with the same id.

pub mod commands;

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use serde::Deserialize;
use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::game;
use crate::game::steam;
use crate::mods::cache::available_disk_bytes;
use crate::mods::scanner::is_reparse_point;
use crate::mods::tools::is_protected_game_core_path;
use crate::mods::tools::resolve_local_app_data_dir;
use crate::reports::current_iso_timestamp;
use crate::state;
use crate::state::LauncherState;

/// Redline's list inside a copy: what it is and the hash of every file.
const LIST_FILE: &str = "redline-version.json";
/// Lies in an unfinished copy, so that a left-over one is recognised before it is deleted.
const PARTIAL_MARK: &str = "redline-unfinished.txt";
const PARTIAL_SUFFIX: &str = ".unfinished";
const MAX_LIST_BYTES: u64 = 64 * 1024 * 1024;
const MAX_FILES: usize = 200_000;
const MAX_DEPTH: usize = 32;
const MAX_NAME_CHARS: usize = 40;
const COPY_BUFFER: usize = 4 * 1024 * 1024;
/// Kept free on the drive beside the copy itself.
const SPARE_BYTES: u64 = 1024 * 1024 * 1024;

const SAVE_COPIES: usize = 10;
const MAX_SAVES_BYTES: u64 = 512 * 1024 * 1024;

/// `play_target` for "the installed game, without letting Steam update it first".
pub const TARGET_INSTALLED: &str = "installed";
/// `play_target` for "through Steam", saved as nothing.
pub const TARGET_STEAM: &str = "steam";

pub const PROGRESS_EVENT: &str = "redline://version-progress";

/// A kept version as `state.json` remembers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptVersion {
    pub id: String,
    pub folder: String,
    #[serde(default)]
    pub build: Option<u64>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub size_bytes: u64,
    pub kept_at: String,
    /// Redline made this copy, so it knows its files and may delete them.
    #[serde(default)]
    pub copied: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListedFile {
    path: String,
    size: u64,
    sha256: String,
}

/// The contents of [`LIST_FILE`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionList {
    schema_version: u32,
    id: String,
    build: Option<u64>,
    kept_at: String,
    files: Vec<ListedFile>,
}

/// One kept version as the interface shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptVersionInfo {
    pub id: String,
    pub build: Option<u64>,
    pub name: Option<String>,
    pub folder_display: String,
    /// The game is there right now; not when its drive is unplugged.
    pub available: bool,
    pub size_bytes: u64,
    pub kept_at: String,
    pub copied: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum JobPhase {
    Copying,
    Checking,
}

/// How far a copy or a check has got.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobProgress {
    pub phase: JobPhase,
    /// The version being checked; none for a new copy.
    pub id: Option<String>,
    pub done_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionsSnapshot {
    /// False on Linux, where the game has to start through Proton.
    pub supported: bool,
    pub installed_build: Option<u64>,
    pub update_waiting: bool,
    pub kept: Vec<KeptVersionInfo>,
    /// `steam`, `installed` or the id of a kept version.
    pub play_target: String,
    pub job: Option<JobProgress>,
}

/// What the folder picker for a new copy found out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum PickedPlace {
    Cancelled,
    Invalid {
        reason: String,
    },
    Ready {
        folder_display: String,
        needed_bytes: u64,
        free_bytes: Option<u64>,
        enough: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VersionResult {
    Done {
        snapshot: VersionsSnapshot,
    },
    Cancelled {
        snapshot: VersionsSnapshot,
    },
    Failed {
        reason: String,
        snapshot: VersionsSnapshot,
    },
}

/// What checking a copy's files found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CheckResult {
    Fine { files: usize },
    Damaged { missing: usize, changed: usize },
    Cancelled,
    Failed { reason: String },
}

/// The folder picked for the next copy, and the one long job that may run.
#[derive(Default)]
pub struct VersionsRuntime {
    pending_place: Mutex<Option<PathBuf>>,
    job: Mutex<Option<JobProgress>>,
    busy: AtomicBool,
    cancel: AtomicBool,
}

/// Frees the runtime for the next job when this one ends, however it ends.
pub struct JobGuard<'a>(&'a VersionsRuntime);

impl Drop for JobGuard<'_> {
    fn drop(&mut self) {
        *lock(&self.0.job) = None;
        self.0.busy.store(false, Ordering::SeqCst);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl VersionsRuntime {
    pub fn begin(&self) -> Result<JobGuard<'_>, String> {
        if self.busy.swap(true, Ordering::SeqCst) {
            return Err("Redline is still busy with another game version.".to_string());
        }
        self.cancel.store(false, Ordering::SeqCst);
        Ok(JobGuard(self))
    }

    pub fn cancel(&self) {
        self.cancel.store(true, Ordering::SeqCst);
    }

    fn is_busy(&self) -> bool {
        self.busy.load(Ordering::SeqCst)
    }

    pub fn progress(&self) -> Option<JobProgress> {
        lock(&self.job).clone()
    }

    pub fn set_place(&self, place: Option<PathBuf>) {
        *lock(&self.pending_place) = place;
    }

    pub fn place(&self) -> Option<PathBuf> {
        lock(&self.pending_place).clone()
    }
}

/// Counts bytes, passes them on a few times a second, and notices a cancel.
struct Meter<'a> {
    runtime: &'a VersionsRuntime,
    report: &'a dyn Fn(&JobProgress),
    progress: JobProgress,
    last: Instant,
}

/// Why a long job stopped early.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Failed(String),
}

impl From<String> for Stop {
    fn from(reason: String) -> Self {
        Self::Failed(reason)
    }
}

impl<'a> Meter<'a> {
    fn new(
        runtime: &'a VersionsRuntime,
        report: &'a dyn Fn(&JobProgress),
        phase: JobPhase,
        id: Option<String>,
        total_bytes: u64,
    ) -> Self {
        let meter = Self {
            runtime,
            report,
            progress: JobProgress {
                phase,
                id,
                done_bytes: 0,
                total_bytes,
            },
            last: Instant::now(),
        };
        meter.publish();
        meter
    }

    fn publish(&self) {
        *lock(&self.runtime.job) = Some(self.progress.clone());
        (self.report)(&self.progress);
    }

    fn add(&mut self, bytes: u64) -> Result<(), Stop> {
        self.progress.done_bytes += bytes;
        if self.last.elapsed() >= Duration::from_millis(200) {
            self.last = Instant::now();
            self.publish();
        }
        if self.runtime.cancel.load(Ordering::SeqCst) {
            return Err(Stop::Cancelled);
        }
        Ok(())
    }
}

/// Every plain file under `root` with its size, as `a/b/c` paths. A link is an error: a copy
/// that silently lacks something is worse than none.
fn list_files(root: &Path) -> Result<Vec<(String, u64)>, String> {
    fn walk(
        dir: &Path,
        rel: &str,
        depth: usize,
        out: &mut Vec<(String, u64)>,
    ) -> Result<(), String> {
        if depth > MAX_DEPTH {
            return Err("The game folder has too many folders inside each other.".to_string());
        }
        let entries = fs::read_dir(dir)
            .map_err(|error| format!("Could not read the game folder: {error}"))?;
        for entry in entries {
            let entry =
                entry.map_err(|error| format!("Could not read the game folder: {error}"))?;
            let name = entry.file_name().into_string().map_err(|_| {
                "A file in the game folder has a name Redline can't read.".to_string()
            })?;
            let path = entry.path();
            let rel_path = if rel.is_empty() {
                name.clone()
            } else {
                format!("{rel}/{name}")
            };
            if is_reparse_point(&path) {
                return Err(format!(
                    "\"{rel_path}\" is a link to another place, so Redline can't copy it."
                ));
            }
            let meta = entry
                .metadata()
                .map_err(|error| format!("Could not read \"{rel_path}\": {error}"))?;
            if meta.is_dir() {
                walk(&path, &rel_path, depth + 1, out)?;
            } else if rel_path != LIST_FILE {
                out.push((rel_path, meta.len()));
                if out.len() > MAX_FILES {
                    return Err("The game folder has too many files.".to_string());
                }
            }
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(root, "", 0, &mut out)?;
    out.sort_unstable();
    Ok(out)
}

fn join(root: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .fold(root.to_path_buf(), |path, part| path.join(part))
}

/// A path from a list in a folder that may have come from anywhere: only plain parts below it.
fn is_plain_rel_path(rel: &str) -> bool {
    !rel.is_empty()
        && !rel.contains(['\\', ':', '\0'])
        && rel
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
}

fn total(files: &[(String, u64)]) -> u64 {
    files.iter().map(|(_, size)| size).sum()
}

/// Copies one file, hashing what was read. The time of the last change is kept.
fn copy_file(
    src: &Path,
    dst: &Path,
    meter: &mut Meter<'_>,
    buffer: &mut [u8],
) -> Result<(u64, String), Stop> {
    let fail = |what: &str, error: std::io::Error| {
        let name = src.file_name().unwrap_or_default().to_string_lossy();
        Stop::Failed(format!("Could not {what} \"{name}\": {error}"))
    };
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|error| fail("make the folder for", error))?;
    }
    let mut from = fs::File::open(src).map_err(|error| fail("read", error))?;
    let mut to = fs::File::create_new(dst).map_err(|error| fail("write", error))?;
    let mut hasher = Sha256::new();
    let mut size = 0u64;
    loop {
        let read = from.read(buffer).map_err(|error| fail("read", error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        to.write_all(&buffer[..read])
            .map_err(|error| fail("write", error))?;
        size += read as u64;
        meter.add(read as u64)?;
    }
    if let Ok(modified) = from.metadata().and_then(|meta| meta.modified()) {
        let _ = to.set_modified(modified);
    }
    to.sync_all().map_err(|error| fail("write", error))?;
    let hash = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    Ok((size, hash))
}

fn hash_file(
    path: &Path,
    meter: &mut Meter<'_>,
    buffer: &mut [u8],
) -> Result<Option<String>, Stop> {
    let Ok(mut file) = fs::File::open(path) else {
        return Ok(None);
    };
    let mut hasher = Sha256::new();
    loop {
        let Ok(read) = file.read(buffer) else {
            return Ok(None);
        };
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        meter.add(read as u64)?;
    }
    Ok(Some(
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    ))
}

/// The Steam build in `game_dir` if the folder can be copied or started as it is now.
fn settled_build(game_dir: &Path) -> Result<Option<u64>, String> {
    match steam::read_steam_manifest_for_folder(game_dir) {
        Some(info) if info.busy => Err(
            "Steam is working on the game's files right now. Pause it or let it finish, then try again."
                .to_string(),
        ),
        Some(info) => Ok(Some(info.build_id)),
        None => Ok(None),
    }
}

/// Checks a place for a new copy, and says how much room there is.
pub fn check_place(game_dir: &Path, place: &Path) -> PickedPlace {
    let invalid = |reason: &str| PickedPlace::Invalid {
        reason: reason.to_string(),
    };
    let (Ok(place_real), Ok(game_real)) = (fs::canonicalize(place), fs::canonicalize(game_dir))
    else {
        return invalid("Redline can't open that folder.");
    };
    if place_real.starts_with(&game_real) {
        return invalid("Pick a folder outside the game's own folder.");
    }
    let needed_bytes = match list_files(game_dir) {
        Ok(files) => total(&files) + SPARE_BYTES,
        Err(reason) => return PickedPlace::Invalid { reason },
    };
    let free_bytes = available_disk_bytes(place);
    PickedPlace::Ready {
        folder_display: place.to_string_lossy().into_owned(),
        needed_bytes,
        free_bytes,
        enough: free_bytes.is_none_or(|free| free >= needed_bytes),
    }
}

/// `<place>\War of the Worlds 27696340`, or the same with ` (2)` and so on when it is taken.
fn free_folder(place: &Path, build: Option<u64>, kept_at: &str) -> PathBuf {
    let label = build.map_or_else(
        || kept_at.chars().take(10).collect::<String>(),
        |build| build.to_string(),
    );
    let taken = |path: &Path| {
        path.exists() || PathBuf::from(format!("{}{PARTIAL_SUFFIX}", path.display())).exists()
    };
    let base = place.join(format!("War of the Worlds {label}"));
    if !taken(&base) {
        return base;
    }
    (2..)
        .map(|n| place.join(format!("War of the Worlds {label} ({n})")))
        .find(|path| !taken(path))
        .expect("a free name")
}

/// Copies the game to a new folder in `place` and reads every file back.
///
/// The copy has an unfinished name until everything matched, so a crash or a full drive can
/// never leave something that looks playable. `state.json` names the unfinished folder while it
/// exists, so that [`clean_left_over`] can delete it after a crash.
pub fn keep(
    state_dir: &Path,
    game_dir: &Path,
    manual_build: Option<u64>,
    place: &Path,
    runtime: &VersionsRuntime,
    game_running: &dyn Fn() -> bool,
    report: &dyn Fn(&JobProgress),
) -> Result<KeptVersion, Stop> {
    if game_running() {
        return Err(Stop::Failed("Close the game first.".to_string()));
    }
    let steam_build = settled_build(game_dir)?;
    let build = steam_build.or(manual_build);
    match check_place(game_dir, place) {
        PickedPlace::Ready { enough: true, .. } => {}
        PickedPlace::Ready { .. } => {
            return Err(Stop::Failed(
                "There is not enough free space on that drive.".to_string(),
            ));
        }
        PickedPlace::Invalid { reason } => return Err(Stop::Failed(reason)),
        PickedPlace::Cancelled => return Err(Stop::Cancelled),
    }

    let kept_at = current_iso_timestamp();
    let target = free_folder(place, build, &kept_at);
    let partial = PathBuf::from(format!("{}{PARTIAL_SUFFIX}", target.display()));
    let cannot_write = |error: std::io::Error| format!("Could not write to that folder: {error}");
    // Fails when the folder is there, so everything in it below is ours to delete.
    fs::create_dir(&partial).map_err(cannot_write)?;
    let result = (|| {
        fs::write(
            partial.join(PARTIAL_MARK),
            "Redline was copying the game here and did not finish. This folder can be deleted.\n",
        )
        .map_err(cannot_write)?;
        remember_partial(state_dir, Some(&partial))?;
        let kept = fill_copy(
            game_dir, &partial, &target, build, &kept_at, runtime, report,
        )?;
        if game_running() || settled_build(game_dir)? != steam_build {
            return Err(Stop::Failed(
                "The game changed or was started while it was copied, so the copy was thrown away. Try again."
                    .to_string(),
            ));
        }
        fs::remove_file(partial.join(PARTIAL_MARK))
            .and_then(|()| fs::rename(&partial, &target))
            .map_err(|error| format!("Could not finish the copy: {error}"))?;
        Ok(kept)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&partial);
    }
    let _ = remember_partial(state_dir, None);
    let kept = result?;
    let record = kept.clone();
    change_state(state_dir, |saved| saved.kept_versions.push(record))?;
    Ok(kept)
}

fn fill_copy(
    game_dir: &Path,
    partial: &Path,
    target: &Path,
    build: Option<u64>,
    kept_at: &str,
    runtime: &VersionsRuntime,
    report: &dyn Fn(&JobProgress),
) -> Result<KeptVersion, Stop> {
    let files = list_files(game_dir)?;
    let size_bytes = total(&files);
    let mut buffer = vec![0u8; COPY_BUFFER];

    let mut meter = Meter::new(runtime, report, JobPhase::Copying, None, size_bytes);
    let mut listed = Vec::with_capacity(files.len());
    for (path, _) in &files {
        let (size, sha256) = copy_file(
            &join(game_dir, path),
            &join(partial, path),
            &mut meter,
            &mut buffer,
        )?;
        listed.push(ListedFile {
            path: path.clone(),
            size,
            sha256,
        });
    }

    let mut meter = Meter::new(runtime, report, JobPhase::Checking, None, size_bytes);
    for file in &listed {
        let hash = hash_file(&join(partial, &file.path), &mut meter, &mut buffer)?;
        if hash.as_deref() != Some(file.sha256.as_str()) {
            return Err(Stop::Failed(format!(
                "\"{}\" did not arrive in one piece. Check that drive, then try again.",
                file.path
            )));
        }
    }

    let id = new_id()?;
    let list = VersionList {
        schema_version: 1,
        id: id.clone(),
        build,
        kept_at: kept_at.to_string(),
        files: listed,
    };
    let json =
        serde_json::to_vec(&list).map_err(|error| format!("Could not write the list: {error}"))?;
    fs::write(partial.join(LIST_FILE), json)
        .map_err(|error| format!("Could not write the list: {error}"))?;
    Ok(KeptVersion {
        id,
        folder: target.to_string_lossy().into_owned(),
        build,
        name: None,
        size_bytes,
        kept_at: kept_at.to_string(),
        copied: true,
    })
}

fn change_state(state_dir: &Path, change: impl FnOnce(&mut LauncherState)) -> Result<(), String> {
    let _guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);
    change(&mut saved);
    state::save_state(state_dir, &saved)
}

fn remember_partial(state_dir: &Path, partial: Option<&Path>) -> Result<(), String> {
    let folder = partial.map(|path| path.to_string_lossy().into_owned());
    change_state(state_dir, |saved| saved.unfinished_version_copy = folder)
}

/// Deletes a copy that a crash or a power cut left unfinished. Only a folder with the unfinished
/// name and Redline's own mark in it.
pub fn clean_left_over(state_dir: &Path, runtime: &VersionsRuntime) {
    if runtime.is_busy() {
        return;
    }
    let Some(folder) = state::load_state(state_dir).unfinished_version_copy else {
        return;
    };
    let path = Path::new(&folder);
    if folder.ends_with(PARTIAL_SUFFIX)
        && !is_reparse_point(path)
        && path.join(PARTIAL_MARK).is_file()
    {
        let _ = fs::remove_dir_all(path);
    }
    // An unplugged drive keeps the note for another time.
    if !path.exists() && path.parent().is_some_and(Path::is_dir) {
        let _ = remember_partial(state_dir, None);
    }
}

fn read_list(folder: &Path) -> Option<VersionList> {
    let path = folder.join(LIST_FILE);
    if is_reparse_point(&path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    if file.metadata().ok()?.len() > MAX_LIST_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_LIST_BYTES).read_to_end(&mut bytes).ok()?;
    let list: VersionList = serde_json::from_slice(&bytes).ok()?;
    (list.schema_version == 1 && list.files.iter().all(|file| is_plain_rel_path(&file.path)))
        .then_some(list)
}

/// Adds a folder that holds the game already. Nothing in it is changed or copied.
pub fn add_existing(state_dir: &Path, folder: &Path) -> Result<KeptVersion, String> {
    if !folder.join(game::GAME_EXE_NAME).is_file() {
        return Err(game::INVALID_FOLDER_MESSAGE.to_string());
    }
    let real =
        fs::canonicalize(folder).map_err(|_| "Redline can't open that folder.".to_string())?;
    let same = |other: &str| fs::canonicalize(other).is_ok_and(|other| other == real);
    let saved = state::load_state(state_dir);
    if saved.game_folder.as_deref().is_some_and(same) {
        return Err("That is the game Redline already plays.".to_string());
    }
    if saved.kept_versions.iter().any(|kept| same(&kept.folder)) {
        return Err("That version is already on the list.".to_string());
    }
    let list =
        read_list(folder).filter(|list| !saved.kept_versions.iter().any(|kept| kept.id == list.id));
    let kept = KeptVersion {
        id: match &list {
            Some(list) => list.id.clone(),
            None => new_id()?,
        },
        folder: folder.to_string_lossy().into_owned(),
        build: list.as_ref().and_then(|list| list.build),
        name: None,
        size_bytes: match &list {
            Some(list) => list.files.iter().map(|file| file.size).sum(),
            None => total(&list_files(folder)?),
        },
        kept_at: list
            .as_ref()
            .map_or_else(current_iso_timestamp, |list| list.kept_at.clone()),
        copied: list.is_some(),
    };
    let record = kept.clone();
    change_state(state_dir, |saved| saved.kept_versions.push(record))?;
    Ok(kept)
}

/// Points a version at the folder it was moved to. A copy Redline made has to be that very copy,
/// because removing it deletes the folder.
pub fn relink(state_dir: &Path, id: &str, folder: &Path) -> Result<(), String> {
    let kept = find(state_dir, id)?;
    if !folder.join(game::GAME_EXE_NAME).is_file() {
        return Err(game::INVALID_FOLDER_MESSAGE.to_string());
    }
    if kept.copied && read_list(folder).is_none_or(|list| list.id != kept.id) {
        return Err("That is not the copy Redline made of this version.".to_string());
    }
    let real =
        fs::canonicalize(folder).map_err(|_| "Redline can't open that folder.".to_string())?;
    let same = |other: &str| fs::canonicalize(other).is_ok_and(|other| other == real);
    let saved = state::load_state(state_dir);
    if saved.game_folder.as_deref().is_some_and(same) {
        return Err("That is the game Redline already plays.".to_string());
    }
    if saved
        .kept_versions
        .iter()
        .any(|other| other.id != kept.id && same(&other.folder))
    {
        return Err("Another version on the list is in that folder.".to_string());
    }
    change_state(state_dir, |saved| {
        for kept in &mut saved.kept_versions {
            if kept.id == id {
                kept.folder = folder.to_string_lossy().into_owned();
            }
        }
    })
}

/// An id no other copy has, on this PC or another; it is written into the copy.
fn new_id() -> Result<String, String> {
    let bytes = crate::platform::random_bytes::<8>()?;
    Ok(bytes
        .iter()
        .fold("v-".to_string(), |id, byte| format!("{id}{byte:02x}")))
}

fn find(state_dir: &Path, id: &str) -> Result<KeptVersion, String> {
    state::load_state(state_dir)
        .kept_versions
        .into_iter()
        .find(|kept| kept.id == id)
        .ok_or_else(|| "That version is not on the list any more.".to_string())
}

/// Reads the game's own files of a copy and compares them with its list. Files of overlays are
/// left out: switching OpenRH or changing its settings is not damage.
pub fn check(
    state_dir: &Path,
    id: &str,
    runtime: &VersionsRuntime,
    report: &dyn Fn(&JobProgress),
) -> CheckResult {
    let outcome = (|| -> Result<CheckResult, Stop> {
        let kept = find(state_dir, id)?;
        let folder = Path::new(&kept.folder);
        let list = read_list(folder)
            .filter(|list| list.id == kept.id)
            .ok_or_else(|| "This version has no list to check against.".to_string())?;
        let own: Vec<&ListedFile> = list
            .files
            .iter()
            .filter(|file| is_protected_game_core_path(&file.path))
            .collect();
        let total = own.iter().map(|file| file.size).sum();
        let mut meter = Meter::new(runtime, report, JobPhase::Checking, Some(kept.id), total);
        let mut buffer = vec![0u8; COPY_BUFFER];
        let (mut missing, mut changed) = (0, 0);
        for file in &own {
            match hash_file(&join(folder, &file.path), &mut meter, &mut buffer)? {
                None => missing += 1,
                Some(hash) if hash != file.sha256 => changed += 1,
                Some(_) => {}
            }
        }
        Ok(if missing + changed == 0 {
            CheckResult::Fine { files: own.len() }
        } else {
            CheckResult::Damaged { missing, changed }
        })
    })();
    match outcome {
        Ok(result) => result,
        Err(Stop::Cancelled) => CheckResult::Cancelled,
        Err(Stop::Failed(reason)) => CheckResult::Failed { reason },
    }
}

/// Takes a version off the list. A copy Redline made is deleted; a folder the player added stays
/// where it is, and so does a copy whose drive is not there.
pub fn remove(state_dir: &Path, id: &str, game_running: bool) -> Result<(), String> {
    if game_running {
        return Err("Close the game first.".to_string());
    }
    let kept = find(state_dir, id)?;
    let folder = Path::new(&kept.folder);
    if kept.copied && folder.is_dir() {
        let is_game_folder = state::load_state(state_dir)
            .game_folder
            .is_some_and(
                |game| match (fs::canonicalize(game), fs::canonicalize(folder)) {
                    (Ok(game), Ok(folder)) => game.starts_with(folder),
                    _ => false,
                },
            );
        let is_ours = read_list(folder).is_some_and(|list| list.id == kept.id);
        if is_game_folder || !is_ours || is_reparse_point(folder) {
            return Err(
                "That folder is not the copy Redline made, so nothing was deleted. Delete it by hand if you are sure."
                    .to_string(),
            );
        }
        // The list goes last, so that a copy that could not be deleted whole can be tried again.
        let delete = || -> std::io::Result<()> {
            for entry in fs::read_dir(folder)? {
                let entry = entry?;
                let path = entry.path();
                if entry.file_name() == LIST_FILE {
                    continue;
                }
                // `file_type` does not follow a link, and `remove_dir_all` removes only the link.
                if entry.file_type()?.is_dir() {
                    fs::remove_dir_all(path)?;
                } else {
                    fs::remove_file(path)?;
                }
            }
            fs::remove_file(folder.join(LIST_FILE))?;
            fs::remove_dir(folder)
        };
        delete().map_err(|error| format!("Could not delete the whole copy: {error}"))?;
    }
    change_state(state_dir, |saved| {
        saved.kept_versions.retain(|kept| kept.id != id);
        if saved.play_target.as_deref() == Some(id) {
            saved.play_target = None;
        }
    })
}

pub fn rename(state_dir: &Path, id: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(format!(
            "A name can have up to {MAX_NAME_CHARS} characters."
        ));
    }
    find(state_dir, id)?;
    change_state(state_dir, |saved| {
        for kept in &mut saved.kept_versions {
            if kept.id == id {
                kept.name = (!name.is_empty()).then(|| name.to_string());
            }
        }
    })
}

/// Picks what Play starts from now on.
pub fn select(state_dir: &Path, target: &str) -> Result<(), String> {
    let target = match target {
        TARGET_STEAM => None,
        TARGET_INSTALLED => Some(TARGET_INSTALLED.to_string()),
        id => Some(find(state_dir, id)?.id),
    };
    change_state(state_dir, |saved| saved.play_target = target)
}

/// The kept version Play starts, if it is one.
pub fn selected_kept(saved: &LauncherState) -> Option<&KeptVersion> {
    let id = saved.play_target.as_deref()?;
    saved.kept_versions.iter().find(|kept| kept.id == id)
}

/// What a kept version is called: the player's name for it, else its build.
pub fn display_name(kept: &KeptVersion) -> String {
    match (&kept.name, kept.build) {
        (Some(name), _) => name.clone(),
        (None, Some(build)) => build.to_string(),
        (None, None) => Path::new(&kept.folder).file_name().map_or_else(
            || kept.folder.clone(),
            |name| name.to_string_lossy().into_owned(),
        ),
    }
}

fn is_available(kept: &KeptVersion) -> bool {
    Path::new(&kept.folder).join(game::GAME_EXE_NAME).is_file()
}

pub fn snapshot(state_dir: &Path, runtime: &VersionsRuntime) -> VersionsSnapshot {
    let saved = state::load_state(state_dir);
    let steam_info = saved
        .game_folder
        .as_deref()
        .and_then(|folder| steam::read_steam_manifest_for_folder(Path::new(folder)));
    let update_waiting = steam_info.as_ref().is_some_and(|info| info.update_waiting);
    // "Skip the update" means nothing without an update.
    let play_target = match saved.play_target.as_deref() {
        Some(TARGET_INSTALLED) if update_waiting => TARGET_INSTALLED.to_string(),
        _ => selected_kept(&saved).map_or_else(|| TARGET_STEAM.to_string(), |kept| kept.id.clone()),
    };
    VersionsSnapshot {
        supported: cfg!(windows),
        installed_build: steam_info.map(|info| info.build_id).or(saved.manual_build),
        update_waiting,
        kept: saved
            .kept_versions
            .iter()
            .map(|kept| KeptVersionInfo {
                id: kept.id.clone(),
                build: kept.build,
                name: kept.name.clone(),
                folder_display: kept.folder.clone(),
                available: is_available(kept),
                size_bytes: kept.size_bytes,
                kept_at: kept.kept_at.clone(),
                copied: kept.copied,
            })
            .collect(),
        play_target,
        job: runtime.progress(),
    }
}

/// How Play has to start the game.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Start {
    Steam,
    /// This folder's exe, directly.
    Direct(PathBuf),
}

/// What Play does with the saved pick. An error is a sentence for the player.
pub fn resolve_start(saved: &LauncherState) -> Result<Start, String> {
    if let Some(kept) = selected_kept(saved) {
        if !is_available(kept) {
            return Err("That game version is not there. Is its drive connected?".to_string());
        }
        return Ok(Start::Direct(PathBuf::from(&kept.folder)));
    }
    if saved.play_target.as_deref() == Some(TARGET_INSTALLED)
        && let Some(folder) = saved.game_folder.as_deref().map(PathBuf::from)
        && steam::read_steam_manifest_for_folder(&folder).is_some_and(|info| info.update_waiting)
    {
        settled_build(&folder)?;
        return Ok(Start::Direct(folder));
    }
    Ok(Start::Steam)
}

/// Where [`copy_saves`] puts its copies.
pub fn save_copies_dir() -> Result<PathBuf, String> {
    Ok(resolve_local_app_data_dir()?
        .join(crate::platform::APP_DIR_NAME)
        .join("SaveCopies"))
}

/// Copies the saves aside before a version that Steam did not start touches them. Every version
/// of the game uses the same saves, and an older one may not read or keep what a newer one wrote.
pub fn copy_saves(data_dir: &Path, copies_dir: &Path) -> Result<(), String> {
    let saves = data_dir.join("Saves");
    if !saves.is_dir() {
        return Ok(());
    }
    let fail = |error: String| {
        format!("Redline could not copy your saves first, so the game was not started. {error}")
    };
    let files = list_files(&saves).map_err(fail)?;
    if files.is_empty() {
        return Ok(());
    }
    if total(&files) > MAX_SAVES_BYTES {
        return Err(fail("They are too large.".to_string()));
    }
    let stamp: String = current_iso_timestamp()
        .chars()
        .map(|ch| if ch == ':' { '-' } else { ch })
        .collect();
    let target = copies_dir.join(&stamp);
    for (path, _) in &files {
        let to = join(&target, path);
        let copied = to
            .parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| fs::copy(join(&saves, path), &to).map(|_| ()));
        copied.map_err(|error| fail(error.to_string()))?;
    }

    // Only folders with a name made above are ever deleted.
    let mut old: Vec<String> = fs::read_dir(copies_dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.file_name().into_string().ok())
                .filter(|name| is_stamp(name))
                .collect()
        })
        .unwrap_or_default();
    old.sort_unstable();
    for name in old.iter().rev().skip(SAVE_COPIES) {
        let _ = fs::remove_dir_all(copies_dir.join(name));
    }
    Ok(())
}

/// `2026-12-26T21-18-15Z`.
fn is_stamp(name: &str) -> bool {
    name.len() == 20
        && name.char_indices().all(|(index, ch)| match index {
            4 | 7 | 13 | 16 => ch == '-',
            10 => ch == 'T',
            19 => ch == 'Z',
            _ => ch.is_ascii_digit(),
        })
}

/// Starts the game in `folder` without Steam starting it. Steam sets these two variables itself
/// when it starts a game; with them the game talks to the running Steam as usual.
#[cfg(windows)]
pub fn start_directly(folder: &Path) -> Result<(), String> {
    if !crate::mods::process::is_process_running("steam.exe") {
        return Err("Start Steam first. The game needs it, also for a kept version.".to_string());
    }
    std::process::Command::new(folder.join(game::GAME_EXE_NAME))
        .current_dir(folder)
        .env("SteamAppId", steam::STEAM_APP_ID)
        .env("SteamGameId", steam::STEAM_APP_ID)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Could not start the game: {error}"))
}

#[cfg(not(windows))]
pub fn start_directly(_folder: &Path) -> Result<(), String> {
    Err("Kept game versions can't be started on Linux yet.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mods::cache::sha256_file_lower;
    use crate::openrh::tests::TempDir;

    fn hash_of(path: &Path) -> String {
        sha256_file_lower(path).expect("hash")
    }

    struct Rig {
        dir: TempDir,
        runtime: VersionsRuntime,
    }

    impl Rig {
        /// A Steam library with the game in it, a settings folder and an empty place for copies.
        fn new(label: &str) -> Self {
            let rig = Self {
                dir: TempDir::new(label),
                runtime: VersionsRuntime::default(),
            };
            rig.put("steamapps/common/Game/War of the Worlds.exe", b"exe");
            rig.put(
                "steamapps/common/Game/GameAssembly.dll",
                &vec![7u8; 100_000],
            );
            rig.put(
                "steamapps/common/Game/War of the Worlds_Data/level0",
                b"level",
            );
            rig.put("steamapps/common/Game/War of the Worlds_Data/empty", b"");
            rig.put("steamapps/common/Game/winhttp.dll", b"MelonLoader");
            rig.manifest(100, 4, 100);
            fs::create_dir_all(rig.place()).unwrap();
            let saved = LauncherState {
                game_folder: Some(rig.game().to_string_lossy().into_owned()),
                ..LauncherState::default()
            };
            state::save_state(&rig.state(), &saved).unwrap();
            rig
        }

        fn put(&self, rel: &str, bytes: &[u8]) {
            let path = self.dir.path().join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, bytes).unwrap();
        }

        fn manifest(&self, build: u64, flags: u64, target: u64) {
            self.put(
                "steamapps/appmanifest_5266200.acf",
                format!(
                    "\"AppState\"\n{{\n\"appid\" \"5266200\"\n\"StateFlags\" \"{flags}\"\n\"installdir\" \"Game\"\n\"buildid\" \"{build}\"\n\"TargetBuildID\" \"{target}\"\n}}\n"
                )
                .as_bytes(),
            );
        }

        fn game(&self) -> PathBuf {
            self.dir
                .path()
                .join("steamapps")
                .join("common")
                .join("Game")
        }

        fn state(&self) -> PathBuf {
            self.dir.path().join("state")
        }

        fn place(&self) -> PathBuf {
            self.dir.path().join("copies")
        }

        fn saved(&self) -> LauncherState {
            state::load_state(&self.state())
        }

        fn keep_with(&self, report: &dyn Fn(&JobProgress)) -> Result<KeptVersion, Stop> {
            let _guard = self.runtime.begin().unwrap();
            keep(
                &self.state(),
                &self.game(),
                None,
                &self.place(),
                &self.runtime,
                &|| false,
                report,
            )
        }

        fn keep(&self) -> KeptVersion {
            self.keep_with(&|_| {}).expect("kept")
        }

        fn copies(&self) -> Vec<String> {
            let mut names: Vec<String> = fs::read_dir(self.place())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .collect();
            names.sort();
            names
        }

        fn check(&self, id: &str) -> CheckResult {
            check(&self.state(), id, &self.runtime, &|_| {})
        }
    }

    #[test]
    fn a_copy_has_every_file_and_is_remembered() {
        let rig = Rig::new("keep");
        let kept = rig.keep();
        assert_eq!(rig.copies(), vec!["War of the Worlds 100"]);
        let folder = PathBuf::from(&kept.folder);
        for (path, _) in list_files(&rig.game()).unwrap() {
            assert_eq!(
                hash_of(&join(&rig.game(), &path)),
                hash_of(&join(&folder, &path)),
                "{path}"
            );
        }
        assert!(!folder.join(PARTIAL_MARK).exists());
        assert_eq!(kept.build, Some(100));
        assert_eq!(rig.saved().kept_versions, vec![kept.clone()]);
        assert_eq!(rig.saved().unfinished_version_copy, None);
        assert_eq!(rig.check(&kept.id), CheckResult::Fine { files: 4 });

        assert!(rig.keep().folder.ends_with("War of the Worlds 100 (2)"));
    }

    #[test]
    fn a_cancelled_copy_leaves_nothing_behind() {
        let rig = Rig::new("cancel");
        for phase in [JobPhase::Copying, JobPhase::Checking] {
            let result = rig.keep_with(&|progress| {
                if progress.phase == phase {
                    rig.runtime.cancel();
                }
            });
            assert_eq!(result, Err(Stop::Cancelled));
            assert!(rig.copies().is_empty());
            assert!(rig.saved().kept_versions.is_empty());
        }
    }

    #[test]
    fn a_copy_is_refused_while_the_game_runs_or_steam_works_on_it() {
        let rig = Rig::new("busy");
        let running = keep(
            &rig.state(),
            &rig.game(),
            None,
            &rig.place(),
            &rig.runtime,
            &|| true,
            &|_| {},
        );
        assert!(matches!(running, Err(Stop::Failed(_))));
        // Update required, started, and being written to the game folder.
        rig.manifest(100, 2 + 256 + 1024 + 4_194_304, 101);
        assert!(matches!(rig.keep_with(&|_| {}), Err(Stop::Failed(_))));
        assert!(rig.copies().is_empty());
        // Only waiting: this is the moment to keep the old one.
        rig.manifest(100, 6, 101);
        assert_eq!(rig.keep().build, Some(100));
    }

    #[test]
    fn a_copy_is_thrown_away_when_steam_updated_the_game_meanwhile() {
        let rig = Rig::new("changed");
        let result = rig.keep_with(&|progress| {
            if progress.phase == JobPhase::Checking {
                rig.manifest(101, 4, 101);
            }
        });
        assert!(matches!(result, Err(Stop::Failed(_))));
        assert!(rig.copies().is_empty());
        assert!(rig.saved().kept_versions.is_empty());
    }

    #[test]
    fn a_place_inside_the_game_folder_is_refused() {
        let rig = Rig::new("place");
        for place in [rig.game(), rig.game().join("War of the Worlds_Data")] {
            assert!(matches!(
                check_place(&rig.game(), &place),
                PickedPlace::Invalid { .. }
            ));
        }
        assert!(matches!(
            check_place(&rig.game(), &rig.place()),
            PickedPlace::Ready { enough: true, .. }
        ));
    }

    #[test]
    fn a_left_over_copy_is_deleted_only_when_it_is_ours() {
        let rig = Rig::new("left-over");
        rig.put("copies/A.unfinished/redline-unfinished.txt", b"x");
        rig.put("copies/A.unfinished/big", b"x");
        rig.put("copies/B.unfinished/mine", b"x");
        rig.put("copies/C/redline-unfinished.txt", b"x");
        for name in ["A.unfinished", "B.unfinished", "C"] {
            remember_partial(&rig.state(), Some(&rig.place().join(name))).unwrap();
            clean_left_over(&rig.state(), &rig.runtime);
        }
        assert_eq!(rig.copies(), vec!["B.unfinished", "C"]);

        remember_partial(&rig.state(), Some(&rig.place().join("A.unfinished"))).unwrap();
        clean_left_over(&rig.state(), &rig.runtime);
        assert_eq!(rig.saved().unfinished_version_copy, None);
    }

    #[test]
    fn checking_finds_damage_but_not_overlay_changes() {
        let rig = Rig::new("check");
        let kept = rig.keep();
        let folder = PathBuf::from(&kept.folder);
        fs::rename(
            folder.join("winhttp.dll"),
            folder.join("winhttp.dll.disabled"),
        )
        .unwrap();
        assert_eq!(rig.check(&kept.id), CheckResult::Fine { files: 4 });
        fs::write(folder.join("GameAssembly.dll"), b"short").unwrap();
        fs::remove_file(folder.join("War of the Worlds_Data").join("level0")).unwrap();
        assert_eq!(
            rig.check(&kept.id),
            CheckResult::Damaged {
                missing: 1,
                changed: 1
            }
        );
    }

    #[test]
    fn removing_deletes_our_copy_and_nothing_else() {
        let rig = Rig::new("remove");
        let kept = rig.keep();
        select(&rig.state(), &kept.id).unwrap();
        // The game writes logs into its folder.
        fs::write(Path::new(&kept.folder).join("ReShade.log"), b"x").unwrap();
        assert!(remove(&rig.state(), &kept.id, true).is_err());
        remove(&rig.state(), &kept.id, false).unwrap();
        assert!(rig.copies().is_empty());
        assert!(rig.saved().kept_versions.is_empty());
        assert_eq!(rig.saved().play_target, None);
        assert!(rig.game().join(game::GAME_EXE_NAME).is_file());
    }

    #[test]
    fn a_folder_without_our_list_is_never_deleted() {
        let rig = Rig::new("remove-strange");
        let kept = rig.keep();
        fs::remove_file(Path::new(&kept.folder).join(LIST_FILE)).unwrap();
        assert!(remove(&rig.state(), &kept.id, false).is_err());
        assert!(Path::new(&kept.folder).join(game::GAME_EXE_NAME).is_file());

        // Not even when the saved state names the game's own folder.
        change_state(&rig.state(), |saved| {
            saved.kept_versions[0].folder = rig.game().to_string_lossy().into_owned();
        })
        .unwrap();
        assert!(remove(&rig.state(), &kept.id, false).is_err());
        assert!(rig.game().join(game::GAME_EXE_NAME).is_file());
    }

    #[test]
    fn an_added_folder_is_only_forgotten() {
        let rig = Rig::new("add");
        assert!(
            add_existing(&rig.state(), &rig.place()).is_err(),
            "no game in it"
        );
        assert!(
            add_existing(&rig.state(), &rig.game()).is_err(),
            "the installed game"
        );
        rig.put("old/War of the Worlds.exe", b"old");
        let old = rig.dir.path().join("old");
        let added = add_existing(&rig.state(), &old).unwrap();
        assert!(!added.copied && added.build.is_none());
        assert!(add_existing(&rig.state(), &old).is_err(), "twice");
        rename(&rig.state(), &added.id, "  2005 build ").unwrap();
        assert_eq!(
            rig.saved().kept_versions[0].name.as_deref(),
            Some("2005 build")
        );
        assert!(rename(&rig.state(), &added.id, &"x".repeat(41)).is_err());
        remove(&rig.state(), &added.id, false).unwrap();
        assert!(old.join(game::GAME_EXE_NAME).is_file());
    }

    #[test]
    fn a_moved_version_is_found_again_only_when_it_is_the_same_one() {
        let rig = Rig::new("relink");
        let kept = rig.keep();
        rename(&rig.state(), &kept.id, "Before the update").unwrap();
        let moved = rig.dir.path().join("moved");
        fs::rename(&kept.folder, &moved).unwrap();
        rig.put("old/War of the Worlds.exe", b"old");
        let old = rig.dir.path().join("old");

        for wrong in [&old, &rig.game(), &rig.place()] {
            assert!(relink(&rig.state(), &kept.id, wrong).is_err());
        }
        assert_eq!(rig.saved().kept_versions[0].folder, kept.folder);
        relink(&rig.state(), &kept.id, &moved).unwrap();
        let now = rig.saved().kept_versions[0].clone();
        assert_eq!(Path::new(&now.folder), moved);
        assert_eq!(now.name.as_deref(), Some("Before the update"));
        assert!(matches!(rig.check(&kept.id), CheckResult::Fine { .. }));

        let added = add_existing(&rig.state(), &old).unwrap();
        assert!(relink(&rig.state(), &added.id, &moved).is_err(), "taken");
        assert!(relink(&rig.state(), &added.id, &rig.game()).is_err());
        let old_moved = rig.dir.path().join("old-moved");
        fs::rename(&old, &old_moved).unwrap();
        relink(&rig.state(), &added.id, &old_moved).unwrap();
        remove(&rig.state(), &added.id, false).unwrap();
        assert!(old_moved.join(game::GAME_EXE_NAME).is_file());
    }

    #[test]
    fn a_copy_made_by_redline_is_known_again_after_a_reinstall() {
        let rig = Rig::new("again");
        let kept = rig.keep();
        change_state(&rig.state(), |saved| saved.kept_versions.clear()).unwrap();
        let again = add_existing(&rig.state(), Path::new(&kept.folder)).unwrap();
        assert_eq!(again, kept);
    }

    #[test]
    fn play_starts_what_was_picked() {
        let rig = Rig::new("start");
        let kept = rig.keep();
        assert_eq!(resolve_start(&rig.saved()), Ok(Start::Steam));

        select(&rig.state(), &kept.id).unwrap();
        assert_eq!(
            resolve_start(&rig.saved()),
            Ok(Start::Direct(PathBuf::from(&kept.folder)))
        );
        assert_eq!(snapshot(&rig.state(), &rig.runtime).play_target, kept.id);

        // Skipping the update only means something while there is one, and never mid-update.
        select(&rig.state(), TARGET_INSTALLED).unwrap();
        assert_eq!(resolve_start(&rig.saved()), Ok(Start::Steam));
        assert_eq!(
            snapshot(&rig.state(), &rig.runtime).play_target,
            TARGET_STEAM
        );
        rig.manifest(100, 6, 101);
        assert_eq!(resolve_start(&rig.saved()), Ok(Start::Direct(rig.game())));
        assert_eq!(
            snapshot(&rig.state(), &rig.runtime).play_target,
            TARGET_INSTALLED
        );
        rig.manifest(100, 6 + 256 + 4_194_304, 101);
        assert!(resolve_start(&rig.saved()).is_err());

        select(&rig.state(), &kept.id).unwrap();
        fs::rename(rig.place(), rig.dir.path().join("unplugged")).unwrap();
        assert!(resolve_start(&rig.saved()).is_err());
        assert!(!snapshot(&rig.state(), &rig.runtime).kept[0].available);
        select(&rig.state(), TARGET_STEAM).unwrap();
        assert_eq!(resolve_start(&rig.saved()), Ok(Start::Steam));
        assert!(select(&rig.state(), "v-nope").is_err());
    }

    #[test]
    fn saves_are_copied_and_only_the_last_ten_stay() {
        let rig = Rig::new("saves");
        let copies = rig.dir.path().join("save-copies");
        copy_saves(rig.dir.path(), &copies).unwrap();
        assert!(!copies.exists(), "no saves, no copy");
        rig.put("Saves/autosave.wotw", b"save");
        rig.put("Saves/Multiplayer/a.wotw", b"other");
        for day in 10..22 {
            rig.put(&format!("save-copies/2025-01-{day}T00-00-00Z/x"), b"x");
        }
        rig.put("save-copies/my own folder/x", b"x");
        copy_saves(rig.dir.path(), &copies).unwrap();
        let mut names: Vec<String> = fs::read_dir(&copies)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names.len(), SAVE_COPIES + 1);
        assert!(names.contains(&"my own folder".to_string()));
        let newest = names.iter().rfind(|name| is_stamp(name)).unwrap();
        assert_eq!(
            fs::read(copies.join(newest).join("Multiplayer").join("a.wotw")).unwrap(),
            b"other"
        );
    }

    #[test]
    fn a_list_cannot_point_outside_its_folder() {
        for bad in ["../x", "a/../../x", "C:/x", "a\\b", "/x", "", "a//b"] {
            assert!(!is_plain_rel_path(bad), "{bad}");
        }
        assert!(is_plain_rel_path("War of the Worlds_Data/level0"));
    }

    #[test]
    fn one_job_at_a_time() {
        let runtime = VersionsRuntime::default();
        let guard = runtime.begin().unwrap();
        assert!(runtime.begin().is_err());
        drop(guard);
        assert!(runtime.begin().is_ok());
    }
}
