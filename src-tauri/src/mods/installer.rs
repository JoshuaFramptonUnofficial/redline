//! Approved-host HTTPS downloader, integrity verification, Windows Defender
//! scan, and atomic swap-in for `.wotwmod` files (FIRST-BUILD-SPEC F3 & F7).

use std::fs;
use std::io::BufWriter;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::Catalogue;
use crate::catalogue::Listing;
use crate::catalogue::ListingKind;
use crate::catalogue::Version;
use crate::catalogue::is_valid_mod_id;
use crate::state;
use crate::state::ScannedModRecord;

use super::InstallProgressEvent;
use super::InstallStage;
use super::InstallStopControl;
use super::PausedDownloadInfo;
use super::StopReason;
use super::cache::check_free_space_for_download;
use super::cache::clean_package_cache;
use super::cache::is_lower_sha256_hex;
use super::cache::sha256_file_lower;
use super::defender::DEFENDER_THREAT_MESSAGE;
use super::defender::DEFENDER_UNAVAILABLE_NOTICE;
use super::defender::DefenderAction;
use super::defender::DefenderExclusionResult;
use super::defender::DefenderOutcome;
use super::hashing;
use super::is_scanned_clean;
use super::overlays::OverlayKeptFile;
use super::overlays::install_overlay_update;
use super::profile::apply_set_enabled;
use super::profile::read_profile;
use super::profile::write_profile;
use super::scanner::DiskMod;
use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::scanner::mods_dir_for;
use super::scanner::profile_path_for;
use super::scanner::read_manifest_from_archive;
use super::scanner::scan_mods_dir;
use super::tools::install_tool_from_verified_zip;

/// Hard upper limit on any single `.wotwmod` download (5 GiB). The download is streamed to
/// disk and hashed as it arrives, so the size never has to fit in memory; every size here is
/// a `u64`.
pub const MAX_DOWNLOAD_BYTES: u64 = 5 * 1024 * 1024 * 1024;

/// Maximum age of a catalogue accepted for starting a new download (30 days).
pub const MAX_CATALOGUE_AGE_SECS: u64 = 30 * 24 * 60 * 60;

/// Primary approved HTTPS download host.
pub const PRIMARY_HOST: &str = "files.wotwmods.download";

/// Fallback GitHub Releases host and owner prefix.
pub const GITHUB_HOST: &str = "github.com";
pub const GITHUB_PATH_PREFIX: &str = "/JoshuaFramptonUnofficial/";

/// Approved GitHub Release asset redirect hosts.
pub const GITHUB_ASSET_HOSTS: &[&str] = &[
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

/// The listing says that it needs a newer Redline than this one.
pub const NEEDS_NEWER_REDLINE_MESSAGE: &str = "This needs a newer Redline. Update Redline first.";

pub const RECORD_MISMATCH_MESSAGE: &str =
    "This download didn't match its record. It hasn't been installed.";
pub const LISTING_MISMATCH_MESSAGE: &str =
    "This mod file didn't match its listing. It hasn't been installed.";
pub const NEWER_BUILD_MESSAGE: &str = "Made for a newer game build than yours.";
pub const STALE_CATALOGUE_MESSAGE: &str =
    "The mods list is out of date. Refresh it before installing.";
pub const PULLED_VERSION_MESSAGE: &str = "This version has been pulled and can't be installed.";
pub const BLOCKED_HASH_MESSAGE: &str = "This file is blocked and can't be installed.";
pub const PACK_ONLY_MESSAGE: &str = "This is part of a pack. Install the pack to get it.";
pub const NO_GAME_BUILD_MESSAGE: &str = "Set up your game folder before installing mods.";
/// Shown when the player declines Windows's UAC prompt for "Add exception" (PLAN-11 Q2).
pub const UAC_CANCELLED_MESSAGE: &str =
    "Administrator permission was cancelled — no exception was added.";

const MAX_REDIRECTS: usize = 5;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(120);

static TEMP_NONCE: AtomicU64 = AtomicU64::new(1);

/// Policy controlling which download URLs are accepted.
///
/// Production code always uses [`HostPolicy::Strict`]. Tests may use
/// `HostPolicy::LoopbackOnly` to exercise the full download pipeline against an
/// isolated local `127.0.0.1` test server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPolicy {
    Strict,
    #[cfg(test)]
    LoopbackOnly,
}

/// Outcome of the core install pipeline before snapshot assembly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallPipelineOutcome {
    Installed {
        scanned: bool,
        defender_notice: Option<String>,
    },
    GameRunning,
    Paused {
        downloaded_bytes: u64,
        total_bytes: u64,
        percent: u8,
    },
    Cancelled,
    LowDiskSpace {
        available_bytes: u64,
        required_bytes: u64,
    },
    /// The player's "Add exception" step did not complete, so nothing was downloaded.
    /// `uac_cancelled` is `true` when the player declined Windows's UAC prompt.
    DefenderCancelled {
        reason: String,
        uac_cancelled: bool,
    },
    Failed(String),
}

/// What an overlay install or update adds to [`InstallPipelineOutcome`].
#[derive(Debug, Default)]
pub struct OverlayInstallExtras {
    /// Files the player had changed and what happened to each.
    pub kept_files: Vec<OverlayKeptFile>,
    /// An automatic update was left for the player: a changed file would have been moved aside.
    /// Nothing was changed.
    pub waiting_for_player: bool,
}

/// Type alias for an injectable Defender scanner function.
pub type DefenderScannerFn = Arc<dyn Fn(&Path) -> DefenderOutcome + Send + Sync>;

/// Type alias for an injectable elevated Defender exclusion helper.
pub type DefenderExcluderFn = Arc<dyn Fn(&Path) -> DefenderExclusionResult + Send + Sync>;

/// Maximum size of a `.part.json` sidecar file (8 KiB).
const MAX_SIDECAR_BYTES: u64 = 8 * 1024;
const PART_HASH_PREFIX_LEN: usize = 16;

/// Returns `<data_dir>\WotWMods\Downloads`, where resumable `.part` files for mods live.
/// Lives on the same volume as `<data_dir>\Mods` so final installs remain atomic renames.
pub fn partial_downloads_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("WotWMods").join("Downloads")
}

/// Sidecar JSON stored beside a resumable `.part` file (`<id>-<sha16>.part.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartSidecar {
    listing_id: String,
    version: String,
    expected_sha256: String,
    total_bytes: u64,
    downloaded_bytes: u64,
    kind: String,
}

fn listing_kind_str(kind: ListingKind) -> &'static str {
    match kind {
        ListingKind::Mod => "mod",
        ListingKind::Pack => "pack",
        ListingKind::Tool => "tool",
        ListingKind::Overlay => "overlay",
    }
}

fn compute_percent(downloaded: u64, total: u64) -> u8 {
    if total == 0 {
        100
    } else {
        ((u128::from(downloaded) * 100) / u128::from(total)).min(100) as u8
    }
}

fn is_lower_hex_prefix(s: &str) -> bool {
    s.len() == PART_HASH_PREFIX_LEN
        && s.bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn part_file_stem(listing_id: &str, expected_sha256_lower: &str) -> Result<String, String> {
    if !is_valid_mod_id(listing_id) {
        return Err("Invalid mod id.".to_string());
    }
    if !is_lower_sha256_hex(expected_sha256_lower) {
        return Err(RECORD_MISMATCH_MESSAGE.to_string());
    }
    Ok(format!(
        "{listing_id}-{}",
        &expected_sha256_lower[..PART_HASH_PREFIX_LEN]
    ))
}

fn part_paths(
    partials_dir: &Path,
    listing_id: &str,
    expected_sha256_lower: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let stem = part_file_stem(listing_id, expected_sha256_lower)?;
    Ok((
        partials_dir.join(format!("{stem}.part")),
        partials_dir.join(format!("{stem}.part.json")),
    ))
}

fn matches_part_filename_for_mod<'a>(file_name: &'a str, mod_id: &str) -> Option<&'a str> {
    let rest = file_name.strip_prefix(mod_id)?.strip_prefix('-')?;
    let hash_prefix = rest
        .strip_suffix(".part")
        .or_else(|| rest.strip_suffix(".part.json"))
        .or_else(|| rest.strip_suffix(".part.json.tmp"))?;
    if is_lower_hex_prefix(hash_prefix) {
        Some(hash_prefix)
    } else {
        None
    }
}

fn write_part_sidecar(sidecar_path: &Path, meta: &PartSidecar) -> Result<(), String> {
    ensure_not_reparse_point(sidecar_path)?;
    let tmp_path = PathBuf::from(format!("{}.tmp", sidecar_path.to_string_lossy()));
    ensure_not_reparse_point(&tmp_path)?;
    let mut json = serde_json::to_string(meta)
        .map_err(|error| format!("Could not serialize partial download metadata: {error}"))?;
    json.push('\n');
    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(json.as_bytes())?;
        file.flush()?;
        Ok(())
    })();
    if let Err(error) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!(
            "Could not write partial download metadata: {error}"
        ));
    }
    if let Err(error) = fs::rename(&tmp_path, sidecar_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Could not save partial download metadata: {error}"));
    }
    Ok(())
}

fn read_part_sidecar(sidecar_path: &Path) -> Option<PartSidecar> {
    if is_reparse_point(sidecar_path) {
        return None;
    }
    let meta = fs::symlink_metadata(sidecar_path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SIDECAR_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    let file = fs::File::open(sidecar_path).ok()?;
    file.take(MAX_SIDECAR_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_SIDECAR_BYTES {
        return None;
    }
    let parsed: PartSidecar = serde_json::from_slice(&bytes).ok()?;
    if !is_valid_mod_id(&parsed.listing_id) || !is_lower_sha256_hex(&parsed.expected_sha256) {
        return None;
    }
    if parsed.total_bytes == 0 || parsed.total_bytes > MAX_DOWNLOAD_BYTES {
        return None;
    }
    Some(parsed)
}

/// Removes partial files for `mod_id` in `partials_dir`, optionally keeping one `keep_hash_prefix`.
fn remove_part_files_for_mod(
    partials_dir: &Path,
    mod_id: &str,
    keep_hash_prefix: Option<&str>,
) -> Result<bool, String> {
    if !is_valid_mod_id(mod_id) {
        return Err("Invalid mod id.".to_string());
    }
    if !partials_dir.exists() {
        return Ok(false);
    }
    ensure_not_reparse_point(partials_dir)?;
    let Ok(entries) = fs::read_dir(partials_dir) else {
        return Ok(false);
    };
    let mut removed_any = false;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(hash_prefix) = matches_part_filename_for_mod(&name, mod_id) else {
            continue;
        };
        if keep_hash_prefix.is_some_and(|keep| keep == hash_prefix) {
            continue;
        }
        let path = entry.path();
        if is_reparse_point(&path) {
            continue;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file())
            && fs::remove_file(&path).is_ok()
        {
            removed_any = true;
        }
    }
    Ok(removed_any)
}

/// Removes any paused `.part` + `.part.json` files belonging to `mod_id` inside `partials_dir`.
pub fn remove_paused_downloads_for_mod(partials_dir: &Path, mod_id: &str) -> Result<bool, String> {
    remove_part_files_for_mod(partials_dir, mod_id, None)
}

/// Lists all valid resumable `.part` downloads found inside `partials_dir`.
pub fn list_paused_downloads_in_dir(partials_dir: &Path) -> Vec<PausedDownloadInfo> {
    if !partials_dir.exists() || is_reparse_point(partials_dir) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(partials_dir) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".part.json") else {
            continue;
        };
        let sidecar_path = entry.path();
        let Some(meta) = read_part_sidecar(&sidecar_path) else {
            continue;
        };
        let Ok(expected_stem) = part_file_stem(&meta.listing_id, &meta.expected_sha256) else {
            continue;
        };
        if stem != expected_stem {
            continue;
        }
        let part_path = partials_dir.join(format!("{expected_stem}.part"));
        if is_reparse_point(&part_path) {
            continue;
        }
        let Ok(part_meta) = fs::symlink_metadata(&part_path) else {
            continue;
        };
        if !part_meta.is_file() {
            continue;
        }
        let actual_len = part_meta.len();
        if actual_len == 0 || actual_len > meta.total_bytes {
            continue;
        }
        let percent = compute_percent(actual_len, meta.total_bytes);
        found.push(PausedDownloadInfo {
            listing_id: meta.listing_id,
            version: meta.version,
            expected_sha256: meta.expected_sha256,
            total_bytes: meta.total_bytes,
            downloaded_bytes: actual_len,
            percent,
            kind: meta.kind,
        });
    }
    found.sort_by(|a, b| a.listing_id.cmp(&b.listing_id));
    found
}

/// Parses an HTTP `Content-Range: bytes <start>-<end>/<total|*>` header.
fn parse_content_range(header_value: &str) -> Option<(u64, u64, Option<u64>)> {
    let trimmed = header_value.trim();
    let rest = trimmed
        .strip_prefix("bytes ")
        .or_else(|| trimmed.strip_prefix("BYTES "))?;
    let (range_part, total_part) = rest.split_once('/')?;
    let (start_str, end_str) = range_part.split_once('-')?;
    let start: u64 = start_str.trim().parse().ok()?;
    let end: u64 = end_str.trim().parse().ok()?;
    if start > end {
        return None;
    }
    let total = if total_part.trim() == "*" {
        None
    } else {
        let parsed: u64 = total_part.trim().parse().ok()?;
        if end >= parsed {
            return None;
        }
        Some(parsed)
    };
    Some((start, end, total))
}

/// RAII guard for a resumable `.part` file and its `.part.json` sidecar.
/// Deletes both on drop unless `keep()` (paused/resumable) or `disarm_part_only()`
/// (renamed `.part` into final destination) is called.
struct PartFileGuard {
    part_path: PathBuf,
    sidecar_path: PathBuf,
    delete_part_on_drop: bool,
    delete_sidecar_on_drop: bool,
}

impl PartFileGuard {
    fn new(part_path: PathBuf, sidecar_path: PathBuf) -> Self {
        Self {
            part_path,
            sidecar_path,
            delete_part_on_drop: true,
            delete_sidecar_on_drop: true,
        }
    }

    fn part_path(&self) -> &Path {
        &self.part_path
    }

    fn sidecar_path(&self) -> &Path {
        &self.sidecar_path
    }

    /// Keeps both `.part` and `.part.json` on disk (used when paused).
    fn keep(&mut self) {
        self.delete_part_on_drop = false;
        self.delete_sidecar_on_drop = false;
    }

    /// The `.part` file was renamed into its final destination; only remove the sidecar.
    fn disarm_part_only(&mut self) {
        self.delete_part_on_drop = false;
    }
}

impl Drop for PartFileGuard {
    fn drop(&mut self) {
        if self.delete_part_on_drop {
            let _ = fs::remove_file(&self.part_path);
        }
        if self.delete_sidecar_on_drop {
            let _ = fs::remove_file(&self.sidecar_path);
        }
    }
}

/// Validates a download URL against Redline's strict HTTPS host allowlist.
///
/// Always requires `https://`, forbids embedded usernames/passwords and
/// non-default ports, and accepts `files.wotwmods.download` (plus approved
/// GitHub Releases hosts when `allow_github_fallback` is `true`).
pub fn validate_download_url(raw: &str, allow_github_fallback: bool) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "Download address is not valid.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Download address must use HTTPS.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Download address must not include credentials.".to_string());
    }
    if parsed.port().is_some() {
        return Err("Download address must not use a custom port.".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("Download address is missing a host.".to_string());
    };

    if host.eq_ignore_ascii_case(PRIMARY_HOST) {
        return Ok(parsed);
    }

    if allow_github_fallback {
        if host.eq_ignore_ascii_case(GITHUB_HOST) && parsed.path().starts_with(GITHUB_PATH_PREFIX) {
            return Ok(parsed);
        }
        if GITHUB_ASSET_HOSTS
            .iter()
            .any(|allowed| host.eq_ignore_ascii_case(allowed))
        {
            return Ok(parsed);
        }
    }

    Err("Download host is not approved.".to_string())
}

/// Developer builds only: archives that the catalogue places on `files.wotwmods.download` are
/// fetched from the local backend's `/dev-downloads/` instead, because the real file host does
/// not exist yet. Release builds return the address unchanged.
#[cfg(dev)]
fn dev_download_address(parsed: url::Url) -> url::Url {
    if parsed.host_str() == Some(PRIMARY_HOST) && parsed.path().starts_with("/mods/") {
        let (base, _) = crate::catalogue::fetch::resolve_runtime_api();
        let local = format!(
            "{}/dev-downloads{}",
            base.trim_end_matches('/'),
            parsed.path()
        );
        if let Ok(rewritten) = url::Url::parse(&local) {
            return rewritten;
        }
    }
    parsed
}

#[cfg(not(dev))]
fn dev_download_address(parsed: url::Url) -> url::Url {
    parsed
}

fn validate_url_with_policy(
    raw: &str,
    allow_github_fallback: bool,
    policy: HostPolicy,
) -> Result<url::Url, String> {
    match policy {
        HostPolicy::Strict => {
            validate_download_url(raw, allow_github_fallback).map(dev_download_address)
        }
        #[cfg(test)]
        HostPolicy::LoopbackOnly => {
            let parsed =
                url::Url::parse(raw).map_err(|_| "Download address is not valid.".to_string())?;
            if parsed.scheme() != "http" {
                return Err("Test loopback URL must use HTTP.".to_string());
            }
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err("Download address must not include credentials.".to_string());
            }
            if parsed.host_str() != Some("127.0.0.1") {
                return Err("Download host is not approved.".to_string());
            }
            Ok(parsed)
        }
    }
}

/// Returns `true` when `generated_at` (RFC 3339 timestamp) is at most 30 days
/// older than `now_unix_secs` (allowing up to 24 hours of future clock skew).
pub fn is_catalogue_within_30_days(generated_at: &str, now_unix_secs: u64) -> bool {
    !crate::catalogue::cache::catalogue_age_flags(generated_at, now_unix_secs).1
}

/// Current wall-clock time in whole seconds since Unix epoch.
pub fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn is_hash_blocked(sha256: &str, never_install_hashes: &[String]) -> bool {
    never_install_hashes
        .iter()
        .any(|blocked| blocked.eq_ignore_ascii_case(sha256))
}

fn select_version<'a>(
    listing: &'a Listing,
    requested_version: Option<&str>,
    current_build: u64,
    never_install_hashes: &[String],
) -> Result<&'a Version, String> {
    if let Some(requested) = requested_version {
        let Some(version) = listing
            .versions
            .iter()
            .find(|entry| entry.version == requested)
        else {
            return Err("That version isn't in the mods list.".to_string());
        };
        if version.pulled.is_some() {
            return Err(PULLED_VERSION_MESSAGE.to_string());
        }
        if is_hash_blocked(&version.bundle_sha256, never_install_hashes) {
            return Err(BLOCKED_HASH_MESSAGE.to_string());
        }
        if version.game_build > current_build {
            return Err(NEWER_BUILD_MESSAGE.to_string());
        }
        if version.size_bytes == 0 || version.size_bytes > MAX_DOWNLOAD_BYTES {
            return Err(RECORD_MISMATCH_MESSAGE.to_string());
        }
        return Ok(version);
    }

    let best = listing
        .versions
        .iter()
        .enumerate()
        .filter(|(_, entry)| {
            entry.pulled.is_none()
                && !is_hash_blocked(&entry.bundle_sha256, never_install_hashes)
                && entry.game_build <= current_build
                && !entry.is_broken_on(current_build)
                && entry.size_bytes > 0
                && entry.size_bytes <= MAX_DOWNLOAD_BYTES
        })
        .max_by(|(idx_a, a), (idx_b, b)| a.date.cmp(&b.date).then_with(|| idx_a.cmp(idx_b)))
        .map(|(_, entry)| entry);

    if let Some(version) = best {
        return Ok(version);
    }

    if listing.versions.iter().any(|entry| {
        entry.pulled.is_none()
            && !is_hash_blocked(&entry.bundle_sha256, never_install_hashes)
            && entry.game_build > current_build
    }) {
        return Err(NEWER_BUILD_MESSAGE.to_string());
    }
    if listing
        .versions
        .iter()
        .any(|entry| is_hash_blocked(&entry.bundle_sha256, never_install_hashes))
    {
        return Err(BLOCKED_HASH_MESSAGE.to_string());
    }
    if !listing.versions.is_empty() && listing.versions.iter().all(|entry| entry.pulled.is_some()) {
        return Err(PULLED_VERSION_MESSAGE.to_string());
    }
    Err("No compatible version is available for your game build.".to_string())
}

fn next_nonce() -> String {
    let seq = TEMP_NONCE.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{pid}-{seq}-{nanos}")
}

fn build_http_client(
    allow_github_fallback: bool,
    policy: HostPolicy,
) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects.");
        }
        match validate_url_with_policy(attempt.url().as_str(), allow_github_fallback, policy) {
            Ok(_) => attempt.follow(),
            Err(reason) => attempt.error(reason),
        }
    });

    reqwest::Client::builder()
        .redirect(redirect_policy)
        .connect_timeout(Duration::from_secs(20))
        .user_agent("Redline/0.1")
        .build()
        .map_err(|error| format!("Could not start the downloader: {error}"))
}

enum DownloadAttemptError {
    /// Connection, HTTP status, or stream failure eligible for fallback URL retry.
    Transport(#[allow(dead_code)] String),
    /// Hard check failure (e.g. exceeded size limit) that should report directly.
    SizeMismatch,
    /// Player paused the download before completion; `.part` + sidecar remain on disk.
    Paused {
        downloaded_bytes: u64,
        total_bytes: u64,
        percent: u8,
    },
    /// Player cancelled the download before completion; `.part` + sidecar deleted.
    Cancelled,
}

#[derive(Clone, Copy)]
enum StopCheck<'a> {
    None,
    CancelFlag(&'a AtomicBool),
    Control(&'a InstallStopControl),
}

impl<'a> StopCheck<'a> {
    fn from_cancel_flag(flag: Option<&'a AtomicBool>) -> Self {
        match flag {
            Some(atom) => Self::CancelFlag(atom),
            None => Self::None,
        }
    }

    fn from_control(control: Option<&'a InstallStopControl>) -> Self {
        match control {
            Some(ctrl) => Self::Control(ctrl),
            None => Self::None,
        }
    }

    fn reason(self) -> StopReason {
        match self {
            Self::None => StopReason::None,
            Self::CancelFlag(atom) => {
                if atom.load(Ordering::Relaxed) {
                    StopReason::Cancel
                } else {
                    StopReason::None
                }
            }
            Self::Control(ctrl) => ctrl.reason(),
        }
    }

    fn is_cancelled(self) -> bool {
        self.reason() == StopReason::Cancel
    }
}

fn existing_part_length(
    part_path: &Path,
    sidecar_path: &Path,
    listing_id: &str,
    expected_sha256_lower: &str,
    expected_size_bytes: u64,
) -> u64 {
    if is_reparse_point(part_path) || is_reparse_point(sidecar_path) {
        return 0;
    }
    let Ok(meta) = fs::symlink_metadata(part_path) else {
        return 0;
    };
    if !meta.is_file() {
        return 0;
    }
    let len = meta.len();
    if len == 0 || len > expected_size_bytes {
        let _ = fs::remove_file(part_path);
        let _ = fs::remove_file(sidecar_path);
        return 0;
    }
    // If a sidecar is present, verify it matches this exact listing + sha256 + total size.
    if sidecar_path.exists() {
        let valid_sidecar = read_part_sidecar(sidecar_path).is_some_and(|sidecar| {
            sidecar.listing_id == listing_id
                && sidecar.expected_sha256 == expected_sha256_lower
                && sidecar.total_bytes == expected_size_bytes
        });
        if !valid_sidecar {
            let _ = fs::remove_file(part_path);
            let _ = fs::remove_file(sidecar_path);
            return 0;
        }
    }
    len
}

#[allow(clippy::too_many_arguments)]
async fn stream_url_to_part<F>(
    url: &url::Url,
    allow_github_fallback: bool,
    policy: HostPolicy,
    part_path: &Path,
    sidecar_path: &Path,
    listing_id: &str,
    version_str: &str,
    expected_sha256_lower: &str,
    expected_size_bytes: u64,
    kind: ListingKind,
    stop_check: StopCheck<'_>,
    on_progress: &mut F,
) -> Result<u64, DownloadAttemptError>
where
    F: FnMut(InstallProgressEvent),
{
    if stop_check.is_cancelled() {
        return Err(DownloadAttemptError::Cancelled);
    }

    let mut existing_len = existing_part_length(
        part_path,
        sidecar_path,
        listing_id,
        expected_sha256_lower,
        expected_size_bytes,
    );

    if stop_check.reason() == StopReason::Pause {
        if existing_len > 0 {
            let percent = compute_percent(existing_len, expected_size_bytes);
            let _ = write_part_sidecar(
                sidecar_path,
                &PartSidecar {
                    listing_id: listing_id.to_string(),
                    version: version_str.to_string(),
                    expected_sha256: expected_sha256_lower.to_string(),
                    total_bytes: expected_size_bytes,
                    downloaded_bytes: existing_len,
                    kind: listing_kind_str(kind).to_string(),
                },
            );
            on_progress(InstallProgressEvent {
                mod_id: listing_id.to_string(),
                stage: InstallStage::Paused,
                percent,
                bytes_done: Some(existing_len),
                bytes_total: Some(expected_size_bytes),
            });
            return Err(DownloadAttemptError::Paused {
                downloaded_bytes: existing_len,
                total_bytes: expected_size_bytes,
                percent,
            });
        }
        return Err(DownloadAttemptError::Cancelled);
    }

    // Already have all expected bytes on disk from a prior session: go straight to full SHA-256 check.
    if existing_len == expected_size_bytes && expected_size_bytes > 0 {
        on_progress(InstallProgressEvent {
            mod_id: listing_id.to_string(),
            stage: InstallStage::Downloading,
            percent: 100,
            bytes_done: Some(existing_len),
            bytes_total: Some(expected_size_bytes),
        });
        return Ok(existing_len);
    }

    let client = build_http_client(allow_github_fallback, policy)
        .map_err(DownloadAttemptError::Transport)?;

    // Up to 2 attempts: attempt 0 may send `Range` if a partial file exists; on `416` or
    // invalid `206 Content-Range`, remove the stale `.part` and retry once from byte 0.
    let (mut response, resume_offset) = {
        let mut chosen: Option<(reqwest::Response, u64)> = None;
        for attempt in 0..2 {
            if stop_check.is_cancelled() {
                return Err(DownloadAttemptError::Cancelled);
            }
            let mut request = client.get(url.as_str());
            let requested_range = existing_len > 0 && existing_len < expected_size_bytes;
            if requested_range {
                request = request.header(reqwest::header::RANGE, format!("bytes={existing_len}-"));
            }

            let resp = request.send().await.map_err(|error| {
                DownloadAttemptError::Transport(format!("Download failed: {error}"))
            })?;

            if stop_check.is_cancelled() {
                return Err(DownloadAttemptError::Cancelled);
            }

            let status = resp.status();
            if requested_range && status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
                if existing_len == expected_size_bytes && expected_size_bytes > 0 {
                    return Ok(existing_len);
                }
                let _ = fs::remove_file(part_path);
                let _ = fs::remove_file(sidecar_path);
                existing_len = 0;
                if attempt == 0 {
                    continue;
                }
                return Err(DownloadAttemptError::Transport(
                    "Download server returned HTTP 416.".to_string(),
                ));
            }

            if requested_range && status == reqwest::StatusCode::PARTIAL_CONTENT {
                let range_valid = resp
                    .headers()
                    .get(reqwest::header::CONTENT_RANGE)
                    .and_then(|val| val.to_str().ok())
                    .and_then(parse_content_range)
                    .is_some_and(|(start, end, total)| {
                        start == existing_len
                            && total.is_none_or(|t| t == expected_size_bytes)
                            && end.saturating_add(1) == expected_size_bytes
                    });
                let length_valid = resp
                    .content_length()
                    .is_none_or(|len| existing_len.checked_add(len) == Some(expected_size_bytes));
                if !range_valid || !length_valid {
                    let _ = fs::remove_file(part_path);
                    let _ = fs::remove_file(sidecar_path);
                    existing_len = 0;
                    if attempt == 0 {
                        continue;
                    }
                    return Err(DownloadAttemptError::SizeMismatch);
                }
                chosen = Some((resp, existing_len));
                break;
            }

            if status == reqwest::StatusCode::OK {
                if let Some(content_length) = resp.content_length()
                    && (content_length > MAX_DOWNLOAD_BYTES
                        || content_length != expected_size_bytes)
                {
                    return Err(DownloadAttemptError::SizeMismatch);
                }
                chosen = Some((resp, 0));
                break;
            }

            return Err(DownloadAttemptError::Transport(format!(
                "Download server returned HTTP {}.",
                status.as_u16()
            )));
        }

        chosen.ok_or_else(|| {
            DownloadAttemptError::Transport("Download could not start.".to_string())
        })?
    };

    ensure_not_reparse_point(part_path).map_err(DownloadAttemptError::Transport)?;
    let file = if resume_offset > 0 {
        fs::OpenOptions::new()
            .append(true)
            .open(part_path)
            .map_err(|error| {
                DownloadAttemptError::Transport(format!("Could not reopen partial file: {error}"))
            })?
    } else {
        fs::File::create(part_path).map_err(|error| {
            DownloadAttemptError::Transport(format!("Could not create partial file: {error}"))
        })?
    };

    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    let mut downloaded: u64 = resume_offset;
    let mut last_emit = Instant::now();

    let make_sidecar = |bytes_now: u64| PartSidecar {
        listing_id: listing_id.to_string(),
        version: version_str.to_string(),
        expected_sha256: expected_sha256_lower.to_string(),
        total_bytes: expected_size_bytes,
        downloaded_bytes: bytes_now,
        kind: listing_kind_str(kind).to_string(),
    };
    let _ = write_part_sidecar(sidecar_path, &make_sidecar(downloaded));

    let mut last_percent = compute_percent(downloaded, expected_size_bytes);
    on_progress(InstallProgressEvent {
        mod_id: listing_id.to_string(),
        stage: InstallStage::Downloading,
        percent: last_percent,
        bytes_done: Some(downloaded),
        bytes_total: Some(expected_size_bytes),
    });

    loop {
        match stop_check.reason() {
            StopReason::Cancel => return Err(DownloadAttemptError::Cancelled),
            StopReason::Pause => {
                let _ = writer.flush();
                if let Ok(inner) = writer.into_inner() {
                    let _ = inner.sync_all();
                }
                if downloaded > 0 {
                    let percent = compute_percent(downloaded, expected_size_bytes);
                    let _ = write_part_sidecar(sidecar_path, &make_sidecar(downloaded));
                    on_progress(InstallProgressEvent {
                        mod_id: listing_id.to_string(),
                        stage: InstallStage::Paused,
                        percent,
                        bytes_done: Some(downloaded),
                        bytes_total: Some(expected_size_bytes),
                    });
                    return Err(DownloadAttemptError::Paused {
                        downloaded_bytes: downloaded,
                        total_bytes: expected_size_bytes,
                        percent,
                    });
                }
                return Err(DownloadAttemptError::Cancelled);
            }
            StopReason::None => {}
        }

        let next_chunk = response.chunk().await.map_err(|error| {
            let _ = writer.flush();
            if downloaded > 0 {
                let _ = write_part_sidecar(sidecar_path, &make_sidecar(downloaded));
            }
            DownloadAttemptError::Transport(format!("Download interrupted: {error}"))
        })?;

        let Some(chunk) = next_chunk else {
            break;
        };

        if stop_check.is_cancelled() {
            return Err(DownloadAttemptError::Cancelled);
        }

        downloaded = downloaded
            .checked_add(chunk.len() as u64)
            .ok_or(DownloadAttemptError::SizeMismatch)?;
        if downloaded > MAX_DOWNLOAD_BYTES || downloaded > expected_size_bytes {
            return Err(DownloadAttemptError::SizeMismatch);
        }

        writer.write_all(&chunk).map_err(|error| {
            DownloadAttemptError::Transport(format!("Could not write download to disk: {error}"))
        })?;

        let percent = compute_percent(downloaded, expected_size_bytes);
        let should_emit = last_percent != percent
            && (percent == 100 || last_emit.elapsed() >= PROGRESS_MIN_INTERVAL);
        if should_emit {
            on_progress(InstallProgressEvent {
                mod_id: listing_id.to_string(),
                stage: InstallStage::Downloading,
                percent,
                bytes_done: Some(downloaded),
                bytes_total: Some(expected_size_bytes),
            });
            last_percent = percent;
            last_emit = Instant::now();
        }
    }

    match stop_check.reason() {
        StopReason::Cancel => return Err(DownloadAttemptError::Cancelled),
        StopReason::Pause => {
            let _ = writer.flush();
            if let Ok(inner) = writer.into_inner() {
                let _ = inner.sync_all();
            }
            if downloaded > 0 {
                let percent = compute_percent(downloaded, expected_size_bytes);
                let _ = write_part_sidecar(sidecar_path, &make_sidecar(downloaded));
                on_progress(InstallProgressEvent {
                    mod_id: listing_id.to_string(),
                    stage: InstallStage::Paused,
                    percent,
                    bytes_done: Some(downloaded),
                    bytes_total: Some(expected_size_bytes),
                });
                return Err(DownloadAttemptError::Paused {
                    downloaded_bytes: downloaded,
                    total_bytes: expected_size_bytes,
                    percent,
                });
            }
            return Err(DownloadAttemptError::Cancelled);
        }
        StopReason::None => {}
    }

    writer.flush().map_err(|error| {
        DownloadAttemptError::Transport(format!("Could not flush download: {error}"))
    })?;
    let inner = writer.into_inner().map_err(|error| {
        DownloadAttemptError::Transport(format!("Could not finish download: {error}"))
    })?;
    inner.sync_all().map_err(|error| {
        DownloadAttemptError::Transport(format!("Could not sync download: {error}"))
    })?;
    drop(inner);

    if last_percent != 100 {
        on_progress(InstallProgressEvent {
            mod_id: listing_id.to_string(),
            stage: InstallStage::Downloading,
            percent: 100,
            bytes_done: Some(downloaded),
            bytes_total: Some(expected_size_bytes),
        });
    }

    Ok(downloaded)
}

/// Downloads into a deterministic resumable `.part` file (with primary -> fallback retry)
/// and always verifies the full SHA-256 of the completed file from byte 0.
#[allow(clippy::too_many_arguments)]
async fn download_and_verify_part<F>(
    primary_url: &url::Url,
    fallback_url: Option<&url::Url>,
    host_policy: HostPolicy,
    part_guard: &mut PartFileGuard,
    version: &Version,
    expected_sha256_lower: &str,
    listing_id: &str,
    kind: ListingKind,
    never_install_hashes: &[String],
    stop_check: StopCheck<'_>,
    transport_err_message: &str,
    on_progress: &mut F,
) -> Result<(u64, String), InstallPipelineOutcome>
where
    F: FnMut(InstallProgressEvent),
{
    let downloaded_bytes = match stream_url_to_part(
        primary_url,
        false,
        host_policy,
        part_guard.part_path(),
        part_guard.sidecar_path(),
        listing_id,
        &version.version,
        expected_sha256_lower,
        version.size_bytes,
        kind,
        stop_check,
        on_progress,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(DownloadAttemptError::Cancelled) => return Err(InstallPipelineOutcome::Cancelled),
        Err(DownloadAttemptError::Paused {
            downloaded_bytes,
            total_bytes,
            percent,
        }) => {
            part_guard.keep();
            return Err(InstallPipelineOutcome::Paused {
                downloaded_bytes,
                total_bytes,
                percent,
            });
        }
        Err(DownloadAttemptError::SizeMismatch) => {
            return Err(InstallPipelineOutcome::Failed(
                RECORD_MISMATCH_MESSAGE.to_string(),
            ));
        }
        Err(DownloadAttemptError::Transport(_)) => {
            if stop_check.is_cancelled() {
                return Err(InstallPipelineOutcome::Cancelled);
            }
            if let Some(fb_url) = fallback_url {
                match stream_url_to_part(
                    fb_url,
                    true,
                    host_policy,
                    part_guard.part_path(),
                    part_guard.sidecar_path(),
                    listing_id,
                    &version.version,
                    expected_sha256_lower,
                    version.size_bytes,
                    kind,
                    stop_check,
                    on_progress,
                )
                .await
                {
                    Ok(bytes) => bytes,
                    Err(DownloadAttemptError::Cancelled) => {
                        return Err(InstallPipelineOutcome::Cancelled);
                    }
                    Err(DownloadAttemptError::Paused {
                        downloaded_bytes,
                        total_bytes,
                        percent,
                    }) => {
                        part_guard.keep();
                        return Err(InstallPipelineOutcome::Paused {
                            downloaded_bytes,
                            total_bytes,
                            percent,
                        });
                    }
                    Err(DownloadAttemptError::SizeMismatch) => {
                        return Err(InstallPipelineOutcome::Failed(
                            RECORD_MISMATCH_MESSAGE.to_string(),
                        ));
                    }
                    Err(DownloadAttemptError::Transport(_)) => {
                        return Err(InstallPipelineOutcome::Failed(
                            transport_err_message.to_string(),
                        ));
                    }
                }
            } else {
                return Err(InstallPipelineOutcome::Failed(
                    transport_err_message.to_string(),
                ));
            }
        }
    };

    if stop_check.is_cancelled() {
        return Err(InstallPipelineOutcome::Cancelled);
    }

    // Check 1: exact size match.
    if downloaded_bytes != version.size_bytes {
        return Err(InstallPipelineOutcome::Failed(
            RECORD_MISMATCH_MESSAGE.to_string(),
        ));
    }

    // Check 2: full SHA-256 verification from byte 0 across the entire completed `.part` file.
    on_progress(InstallProgressEvent {
        mod_id: listing_id.to_string(),
        stage: InstallStage::Verifying,
        percent: 100,
        bytes_done: Some(downloaded_bytes),
        bytes_total: Some(version.size_bytes),
    });
    let part_path_owned = part_guard.part_path().to_path_buf();
    let actual_sha256 =
        match tokio::task::spawn_blocking(move || sha256_file_lower(&part_path_owned)).await {
            Ok(Ok(hex)) => hex,
            _ => {
                return Err(InstallPipelineOutcome::Failed(
                    RECORD_MISMATCH_MESSAGE.to_string(),
                ));
            }
        };

    if !actual_sha256.eq_ignore_ascii_case(expected_sha256_lower) {
        return Err(InstallPipelineOutcome::Failed(
            RECORD_MISMATCH_MESSAGE.to_string(),
        ));
    }
    if is_hash_blocked(&actual_sha256, never_install_hashes) {
        return Err(InstallPipelineOutcome::Failed(
            BLOCKED_HASH_MESSAGE.to_string(),
        ));
    }

    Ok((downloaded_bytes, actual_sha256))
}

/// Runs the complete Plan 5 mod install pipeline against explicit directories
/// and injectable game-running / Defender / progress hooks.
#[cfg_attr(not(test), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub async fn install_mod_into_dirs<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    mod_id: &str,
    requested_version: Option<&str>,
    scan_enabled: bool,
    host_policy: HostPolicy,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_mod_into_dirs_cancellable(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        mod_id,
        requested_version,
        scan_enabled,
        host_policy,
        None,
        is_game_running,
        defender_scanner,
        on_progress,
    )
    .await
}

/// Runs the complete Plan 5 mod install pipeline with an optional cancellation flag.
#[allow(clippy::too_many_arguments)]
pub async fn install_mod_into_dirs_cancellable<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    mod_id: &str,
    requested_version: Option<&str>,
    scan_enabled: bool,
    host_policy: HostPolicy,
    cancel_flag: Option<&AtomicBool>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_mod_into_dirs_with_options(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        mod_id,
        requested_version,
        scan_enabled,
        false,
        host_policy,
        cancel_flag,
        is_game_running,
        defender_scanner,
        on_progress,
    )
    .await
}

/// Runs the complete mod install pipeline with cancellation and low-disk-space control (F10).
/// A mod that belongs to a pack (`packOnly`) is refused here: it is installed only through its
/// pack ([`install_pack_into_dirs_with_options`]).
#[allow(clippy::too_many_arguments)]
pub async fn install_mod_into_dirs_with_options<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    mod_id: &str,
    requested_version: Option<&str>,
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    cancel_flag: Option<&AtomicBool>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_mod_core(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        mod_id,
        requested_version,
        scan_enabled,
        ignore_low_space,
        host_policy,
        StopCheck::from_cancel_flag(cancel_flag),
        is_game_running,
        defender_scanner,
        on_progress,
        false,
    )
    .await
}

/// Runs the complete mod install pipeline with pause/cancel control and low-disk-space control.
#[allow(clippy::too_many_arguments)]
pub async fn install_mod_into_dirs_with_control<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    mod_id: &str,
    requested_version: Option<&str>,
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_control: Option<&InstallStopControl>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_mod_core(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        mod_id,
        requested_version,
        scan_enabled,
        ignore_low_space,
        host_policy,
        StopCheck::from_control(stop_control),
        is_game_running,
        defender_scanner,
        on_progress,
        false,
    )
    .await
}

/// The mod install pipeline. `via_pack` is true only when a pack install asks for one of its
/// own parts; without it a `packOnly` listing is refused.
#[allow(clippy::too_many_arguments)]
async fn install_mod_core<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    mod_id: &str,
    requested_version: Option<&str>,
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_check: StopCheck<'_>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    mut on_progress: F,
    via_pack: bool,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }
    if !is_valid_mod_id(mod_id) {
        return InstallPipelineOutcome::Failed("Invalid mod id.".to_string());
    }

    let Some(build) = current_build else {
        return InstallPipelineOutcome::Failed(NO_GAME_BUILD_MESSAGE.to_string());
    };

    if !is_catalogue_within_30_days(&catalogue.generated_at, now_unix_secs) {
        return InstallPipelineOutcome::Failed(STALE_CATALOGUE_MESSAGE.to_string());
    }

    let Some(listing) = catalogue.listings.iter().find(|entry| entry.id == mod_id) else {
        return InstallPipelineOutcome::Failed("That mod isn't in the mods list.".to_string());
    };
    if listing.kind != ListingKind::Mod {
        return InstallPipelineOutcome::Failed(
            "Only single mod packages can be installed here.".to_string(),
        );
    }
    if listing.needs_newer_redline(env!("CARGO_PKG_VERSION")) {
        return InstallPipelineOutcome::Failed(NEEDS_NEWER_REDLINE_MESSAGE.to_string());
    }
    if listing.pack_only && !via_pack {
        return InstallPipelineOutcome::Failed(PACK_ONLY_MESSAGE.to_string());
    }

    let saved = state::load_state(state_dir);
    let version = match select_version(
        listing,
        requested_version,
        build,
        &saved.never_install_hashes,
    ) {
        Ok(version) => version,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };

    if is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }

    let primary_url = match validate_url_with_policy(&version.file_url, false, host_policy) {
        Ok(url) => url,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let fallback_url = match version.fallback_url.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            match validate_url_with_policy(raw, true, host_policy) {
                Ok(url) => Some(url),
                Err(reason) => return InstallPipelineOutcome::Failed(reason),
            }
        }
        _ => None,
    };

    let mods_dir = mods_dir_for(data_dir);
    let partials_dir = partial_downloads_dir(data_dir);
    let wotw_mods_dir = data_dir.join("WotWMods");
    if let Err(reason) = ensure_not_reparse_point(data_dir)
        .and_then(|()| ensure_not_reparse_point(&mods_dir))
        .and_then(|()| ensure_not_reparse_point(&wotw_mods_dir))
        .and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(&mods_dir) {
        return InstallPipelineOutcome::Failed(format!("Could not create Mods folder: {error}"));
    }
    if let Err(error) = fs::create_dir_all(&partials_dir) {
        return InstallPipelineOutcome::Failed(format!(
            "Could not create Downloads folder: {error}"
        ));
    }
    if let Err(reason) =
        ensure_not_reparse_point(&mods_dir).and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }

    if !ignore_low_space
        && let Some(low) = check_free_space_for_download(&mods_dir, version.size_bytes)
    {
        return InstallPipelineOutcome::LowDiskSpace {
            available_bytes: low.available_bytes,
            required_bytes: low.required_bytes,
        };
    }

    let expected_sha256_lower = version.bundle_sha256.to_ascii_lowercase();
    let (part_path, sidecar_path) = match part_paths(&partials_dir, mod_id, &expected_sha256_lower)
    {
        Ok(paths) => paths,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let _ = remove_part_files_for_mod(
        &partials_dir,
        mod_id,
        Some(&expected_sha256_lower[..PART_HASH_PREFIX_LEN]),
    );
    let mut part_guard = PartFileGuard::new(part_path, sidecar_path);
    let nonce = next_nonce();

    let (downloaded_bytes, actual_sha256) = match download_and_verify_part(
        &primary_url,
        fallback_url.as_ref(),
        host_policy,
        &mut part_guard,
        version,
        &expected_sha256_lower,
        mod_id,
        ListingKind::Mod,
        &saved.never_install_hashes,
        stop_check,
        "Could not download this mod right now. Check your connection and try again.",
        &mut on_progress,
    )
    .await
    {
        Ok(pair) => pair,
        Err(outcome) => return outcome,
    };

    // Check 3: inspect mod.json inside archive without extracting (<= 64 KiB).
    let manifest = match read_manifest_from_archive(part_guard.part_path()) {
        Ok(manifest) => manifest,
        Err(_) => return InstallPipelineOutcome::Failed(LISTING_MISMATCH_MESSAGE.to_string()),
    };
    if manifest.id != listing.id || !is_valid_mod_id(&manifest.id) {
        return InstallPipelineOutcome::Failed(LISTING_MISMATCH_MESSAGE.to_string());
    }

    // Check 4: Windows Defender scan on a blocking thread when enabled.
    let (scanned, defender_notice) = if scan_enabled {
        on_progress(InstallProgressEvent {
            mod_id: mod_id.to_string(),
            stage: InstallStage::Scanning,
            percent: 100,
            bytes_done: Some(downloaded_bytes),
            bytes_total: Some(version.size_bytes),
        });
        let scan_path = part_guard.part_path().to_path_buf();
        let scanner = Arc::clone(&defender_scanner);
        let outcome = match tokio::task::spawn_blocking(move || scanner(&scan_path)).await {
            Ok(outcome) => outcome,
            Err(_) => DefenderOutcome::Unavailable(
                "Windows Defender scan task did not complete.".to_string(),
            ),
        };
        match outcome {
            DefenderOutcome::Clean => (true, None),
            DefenderOutcome::ThreatDetected => {
                return InstallPipelineOutcome::Failed(DEFENDER_THREAT_MESSAGE.to_string());
            }
            DefenderOutcome::Unavailable(_) => {
                (false, Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()))
            }
        }
    } else {
        (false, None)
    };

    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }

    // Step 5: atomic swap-in (never unzip; keep updated mods on if they were already on).
    on_progress(InstallProgressEvent {
        mod_id: mod_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
        bytes_done: Some(downloaded_bytes),
        bytes_total: Some(version.size_bytes),
    });

    if is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }

    if let Err(reason) = ensure_not_reparse_point(&mods_dir) {
        return InstallPipelineOutcome::Failed(reason);
    }

    let target_path = mods_dir.join(format!("{}.wotwmod", listing.id));
    if let Err(reason) = ensure_not_reparse_point(&target_path) {
        return InstallPipelineOutcome::Failed(reason);
    }

    let existing = match scan_mods_dir(&mods_dir) {
        Ok(list) => list,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let same_id_entries: Vec<_> = existing
        .into_iter()
        .filter(|entry| entry.manifest.id == listing.id)
        .collect();

    if target_path.exists()
        && !same_id_entries
            .iter()
            .any(|entry| entry.path == target_path)
    {
        return InstallPipelineOutcome::Failed(
            "Another mod already uses this file name. It hasn't been installed.".to_string(),
        );
    }

    // Fresh installs never switch a mod on (F3). Updates/reinstalls remember
    // whether this mod was already switched on in profile.json (F6).
    let profile_path = profile_path_for(data_dir);
    let is_update = !same_id_entries.is_empty();
    let was_enabled = is_update
        && read_profile(&profile_path)
            .map(|profile| profile.is_enabled(&listing.id))
            .unwrap_or(false);

    // Record previous archive SHA-256 on update so PackageCache auto-clean can keep it for rollback (F10).
    let mut previous_archive_sha: Option<String> = None;
    if is_update {
        for old_entry in &same_id_entries {
            if old_entry.is_folder {
                continue;
            }
            if let Some(rec) = saved.scanned_mods.get(&listing.id)
                && rec.size_bytes == old_entry.size_bytes
                && rec.modified_secs == old_entry.modified_secs
            {
                previous_archive_sha = Some(rec.sha256.to_ascii_lowercase());
                break;
            }
            if let Ok(hash) = sha256_file_lower(&old_entry.path) {
                previous_archive_sha = Some(hash);
                break;
            }
        }
    }

    // Move existing copies of the same mod aside first so we can roll back if the final rename fails.
    let mut moved_aside: Vec<(PathBuf, PathBuf, bool)> = Vec::new();
    for (idx, old_entry) in same_id_entries.iter().enumerate() {
        if old_entry.path.parent() != Some(mods_dir.as_path()) {
            restore_moved_aside(&moved_aside);
            return InstallPipelineOutcome::Failed(
                "An existing copy of this mod is outside the Mods folder.".to_string(),
            );
        }
        if let Err(reason) = ensure_not_reparse_point(&old_entry.path) {
            restore_moved_aside(&moved_aside);
            return InstallPipelineOutcome::Failed(reason);
        }
        let aside_path = mods_dir.join(format!(".{mod_id}.old-{idx}-{nonce}.bak"));
        if let Err(error) = fs::rename(&old_entry.path, &aside_path) {
            restore_moved_aside(&moved_aside);
            return InstallPipelineOutcome::Failed(format!(
                "Could not replace the previous copy of this mod: {error}"
            ));
        }
        moved_aside.push((old_entry.path.clone(), aside_path, old_entry.is_folder));
    }

    if let Err(error) = fs::rename(part_guard.part_path(), &target_path) {
        restore_moved_aside(&moved_aside);
        return InstallPipelineOutcome::Failed(format!("Could not install the mod file: {error}"));
    }
    part_guard.disarm_part_only();

    for (_, aside_path, is_folder) in &moved_aside {
        if *is_folder {
            let _ = fs::remove_dir_all(aside_path);
        } else {
            let _ = fs::remove_file(aside_path);
        }
    }

    if was_enabled
        && let Ok(mut profile) = read_profile(&profile_path)
        && let Ok(updated_disk_mods) = scan_mods_dir(&mods_dir)
    {
        let manifests: Vec<_> = updated_disk_mods
            .into_iter()
            .map(|entry| entry.manifest)
            .collect();
        apply_set_enabled(&mut profile, &manifest, true, &manifests);
        let _ = write_profile(&profile_path, &profile);
    }

    let (final_size, final_modified_secs) = fs::symlink_metadata(&target_path)
        .map(|meta| {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (meta.len(), mtime)
        })
        .unwrap_or((downloaded_bytes, 0));

    let state_guard = state::lock_state_writes();
    let mut updated_state = state::load_state(state_dir);
    // The hash verified during the download is the file's hash: remember it, so the interface
    // knows this file at once and it is never read again.
    hashing::remember_file_hash(
        &mut updated_state,
        &target_path,
        &actual_sha256,
        final_size,
        final_modified_secs,
    );
    if is_update
        && let Some(prev_sha) = previous_archive_sha
        && !prev_sha.eq_ignore_ascii_case(&actual_sha256)
    {
        updated_state
            .previous_mod_hashes
            .insert(listing.id.clone(), prev_sha);
    }
    if scanned {
        updated_state.scanned_mods.insert(
            listing.id.clone(),
            ScannedModRecord {
                sha256: actual_sha256.clone(),
                size_bytes: final_size,
                modified_secs: final_modified_secs,
            },
        );
    } else {
        updated_state.scanned_mods.remove(&listing.id);
    }
    if was_enabled {
        updated_state
            .keep_enabled_after_update
            .insert(listing.id.clone(), manifest.version.clone());
    } else {
        updated_state.keep_enabled_after_update.remove(&listing.id);
    }
    let _ = state::save_state(state_dir, &updated_state);
    drop(state_guard);

    if is_update && updated_state.cache_auto_clean {
        let _ = clean_package_cache(data_dir, &updated_state, true, is_game_running());
    }

    InstallPipelineOutcome::Installed {
        scanned,
        defender_notice,
    }
}

/// Downloads, verifies, optionally Defender-scans, and installs the selected
/// parts of a multi-part pack sequentially through the F3 install pipeline.
#[allow(clippy::too_many_arguments)]
pub async fn install_pack_into_dirs_cancellable<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    pack_id: &str,
    requested_part_ids: &[String],
    scan_enabled: bool,
    host_policy: HostPolicy,
    cancel_flag: Option<&AtomicBool>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_pack_into_dirs_with_options(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        pack_id,
        requested_part_ids,
        scan_enabled,
        false,
        host_policy,
        cancel_flag,
        is_game_running,
        defender_scanner,
        on_progress,
    )
    .await
}

/// Same as [`install_pack_into_dirs_cancellable`] with low-disk-space override (F10).
#[allow(clippy::too_many_arguments)]
pub async fn install_pack_into_dirs_with_options<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    pack_id: &str,
    requested_part_ids: &[String],
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    cancel_flag: Option<&AtomicBool>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_pack_core(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        pack_id,
        requested_part_ids,
        scan_enabled,
        ignore_low_space,
        host_policy,
        StopCheck::from_cancel_flag(cancel_flag),
        is_game_running,
        defender_scanner,
        on_progress,
    )
    .await
}

/// Pack install pipeline with pause/cancel control and low-disk-space override.
#[allow(clippy::too_many_arguments)]
pub async fn install_pack_into_dirs_with_control<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    pack_id: &str,
    requested_part_ids: &[String],
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_control: Option<&InstallStopControl>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    install_pack_core(
        data_dir,
        state_dir,
        catalogue,
        now_unix_secs,
        current_build,
        pack_id,
        requested_part_ids,
        scan_enabled,
        ignore_low_space,
        host_policy,
        StopCheck::from_control(stop_control),
        is_game_running,
        defender_scanner,
        on_progress,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn install_pack_core<F, G>(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    pack_id: &str,
    requested_part_ids: &[String],
    scan_enabled: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_check: StopCheck<'_>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    mut on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }
    if !is_valid_mod_id(pack_id) {
        return InstallPipelineOutcome::Failed("Invalid mod id.".to_string());
    }
    if requested_part_ids.is_empty() {
        return InstallPipelineOutcome::Failed(
            "Choose at least one mod in this pack to install.".to_string(),
        );
    }

    let mut unique_part_ids: Vec<&str> = Vec::with_capacity(requested_part_ids.len());
    for part_id in requested_part_ids {
        if !is_valid_mod_id(part_id) {
            return InstallPipelineOutcome::Failed("Invalid mod id.".to_string());
        }
        if !unique_part_ids.contains(&part_id.as_str()) {
            unique_part_ids.push(part_id.as_str());
        }
    }

    let Some(build) = current_build else {
        return InstallPipelineOutcome::Failed(NO_GAME_BUILD_MESSAGE.to_string());
    };

    if !is_catalogue_within_30_days(&catalogue.generated_at, now_unix_secs) {
        return InstallPipelineOutcome::Failed(STALE_CATALOGUE_MESSAGE.to_string());
    }

    let Some(pack) = catalogue.listings.iter().find(|entry| entry.id == pack_id) else {
        return InstallPipelineOutcome::Failed("That pack isn't in the mods list.".to_string());
    };
    if pack.kind != ListingKind::Pack || pack.parts.is_empty() {
        return InstallPipelineOutcome::Failed(
            "Only multi-part packs can be installed here.".to_string(),
        );
    }

    for part_id in &unique_part_ids {
        if !pack.parts.iter().any(|part| part.mod_id == *part_id) {
            return InstallPipelineOutcome::Failed(
                "One of the requested mods is not part of this pack.".to_string(),
            );
        }
    }

    if is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }

    let mods_dir = mods_dir_for(data_dir);
    if let Err(reason) =
        ensure_not_reparse_point(data_dir).and_then(|()| ensure_not_reparse_point(&mods_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }
    let disk_mods = match scan_mods_dir(&mods_dir) {
        Ok(list) => list,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };

    for required_part in pack.parts.iter().filter(|part| part.required) {
        let in_request = unique_part_ids.contains(&required_part.mod_id.as_str());
        if in_request {
            continue;
        }
        // A required part left out of the request must already be on disk: the file with that
        // id, recognised by its hash (an id alone proves nothing).
        let part_listing = catalogue
            .listings
            .iter()
            .find(|entry| entry.id == required_part.mod_id);
        let mut already_installed = false;
        if let Some(part_listing) = part_listing {
            for entry in disk_mods
                .iter()
                .filter(|entry| entry.manifest.id == required_part.mod_id)
            {
                if disk_version_by_hash(state_dir, entry, part_listing)
                    .await
                    .is_some()
                {
                    already_installed = true;
                    break;
                }
            }
        }
        if !already_installed {
            return InstallPipelineOutcome::Failed(
                "Every required part of this pack must be included.".to_string(),
            );
        }
    }

    let saved = state::load_state(state_dir);
    let mut all_scanned = true;
    let mut needed_parts: Vec<(&str, String)> = Vec::new();

    for part_id in &unique_part_ids {
        let Some(part_listing) = catalogue
            .listings
            .iter()
            .find(|entry| entry.id == *part_id && entry.kind == ListingKind::Mod)
        else {
            return InstallPipelineOutcome::Failed(
                "One of the mods in this pack isn't in the mods list.".to_string(),
            );
        };
        let target_version =
            match select_version(part_listing, None, build, &saved.never_install_hashes) {
                Ok(version) => version,
                Err(reason) => return InstallPipelineOutcome::Failed(reason),
            };

        // A part is up to date only when the file on disk IS the version about to be
        // installed: its hash equals the catalogue's. Anything else with that id (an older
        // version, an edited or faked file) is replaced.
        let mut up_to_date: Option<&DiskMod> = None;
        for entry in disk_mods
            .iter()
            .filter(|entry| entry.manifest.id == *part_id)
        {
            if disk_version_by_hash(state_dir, entry, part_listing)
                .await
                .is_some_and(|found| found.version == target_version.version)
            {
                up_to_date = Some(entry);
                break;
            }
        }
        if let Some(installed) = up_to_date {
            all_scanned &= is_scanned_clean(installed, &saved);
        } else {
            needed_parts.push((*part_id, target_version.version.clone()));
        }
    }

    if needed_parts.is_empty() {
        on_progress(InstallProgressEvent {
            mod_id: pack_id.to_string(),
            stage: InstallStage::Installing,
            percent: 100,
            bytes_done: None,
            bytes_total: None,
        });
        remember_installed_pack(state_dir, pack_id);
        return InstallPipelineOutcome::Installed {
            scanned: all_scanned,
            defender_notice: None,
        };
    }

    let total_parts = needed_parts.len();
    let mut first_defender_notice: Option<String> = None;

    for (idx, (part_id, target_version)) in needed_parts.iter().enumerate() {
        if stop_check.is_cancelled() {
            return InstallPipelineOutcome::Cancelled;
        }

        let outcome = install_mod_core(
            data_dir,
            state_dir,
            catalogue,
            now_unix_secs,
            Some(build),
            part_id,
            Some(target_version.as_str()),
            scan_enabled,
            ignore_low_space,
            host_policy,
            stop_check,
            &is_game_running,
            Arc::clone(&defender_scanner),
            |event| {
                let stage = event.stage;
                let part_progress: usize = match stage {
                    InstallStage::Downloading | InstallStage::Paused => {
                        (usize::from(event.percent) * 85) / 100
                    }
                    InstallStage::Verifying => 90,
                    InstallStage::Scanning => 95,
                    InstallStage::Installing => 100,
                };
                let pack_percent = ((idx * 100 + part_progress) / total_parts).min(100) as u8;
                let bytes_done = event.bytes_done;
                let bytes_total = event.bytes_total;
                on_progress(event);
                on_progress(InstallProgressEvent {
                    mod_id: pack_id.to_string(),
                    stage,
                    percent: pack_percent,
                    bytes_done,
                    bytes_total,
                });
            },
            true,
        )
        .await;

        match outcome {
            InstallPipelineOutcome::Installed {
                scanned,
                defender_notice,
            } => {
                all_scanned &= scanned;
                if first_defender_notice.is_none() {
                    first_defender_notice = defender_notice;
                }
            }
            InstallPipelineOutcome::GameRunning => return InstallPipelineOutcome::GameRunning,
            InstallPipelineOutcome::Paused {
                downloaded_bytes,
                total_bytes,
                percent,
            } => {
                return InstallPipelineOutcome::Paused {
                    downloaded_bytes,
                    total_bytes,
                    percent,
                };
            }
            InstallPipelineOutcome::Cancelled => return InstallPipelineOutcome::Cancelled,
            InstallPipelineOutcome::LowDiskSpace {
                available_bytes,
                required_bytes,
            } => {
                return InstallPipelineOutcome::LowDiskSpace {
                    available_bytes,
                    required_bytes,
                };
            }
            InstallPipelineOutcome::DefenderCancelled {
                reason,
                uac_cancelled,
            } => {
                return InstallPipelineOutcome::DefenderCancelled {
                    reason,
                    uac_cancelled,
                };
            }
            InstallPipelineOutcome::Failed(reason) => {
                return InstallPipelineOutcome::Failed(reason);
            }
        }
    }

    remember_installed_pack(state_dir, pack_id);
    InstallPipelineOutcome::Installed {
        scanned: all_scanned,
        defender_notice: first_defender_notice,
    }
}

/// Remembers that `pack_id` was installed through Redline, so its tile stays in My Mods.
fn remember_installed_pack(state_dir: &Path, pack_id: &str) {
    let _guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);
    if saved.installed_packs.iter().any(|id| id == pack_id) {
        return;
    }
    saved.remember_pack(pack_id);
    let _ = state::save_state(state_dir, &saved);
}

/// The catalogue version of `listing` whose file hash equals the file on disk, or `None` when
/// the file matches none of them. The hash is the remembered one when its size and modified
/// time still match, and is otherwise worked out (off the async threads) and remembered.
async fn disk_version_by_hash<'a>(
    state_dir: &Path,
    entry: &DiskMod,
    listing: &'a Listing,
) -> Option<&'a Version> {
    if entry.is_folder {
        return None;
    }
    let saved = state::load_state(state_dir);
    let hash = match hashing::recorded_hash(entry, &saved) {
        Some(hash) => hash,
        None => {
            let path = entry.path.clone();
            let hash = tokio::task::spawn_blocking(move || sha256_file_lower(&path))
                .await
                .ok()?
                .ok()?;
            let _guard = state::lock_state_writes();
            let mut latest = state::load_state(state_dir);
            hashing::remember_file_hash(
                &mut latest,
                &entry.path,
                &hash,
                entry.size_bytes,
                entry.modified_secs,
            );
            let _ = state::save_state(state_dir, &latest);
            hash
        }
    };
    listing
        .versions
        .iter()
        .find(|version| version.bundle_sha256.eq_ignore_ascii_case(&hash))
}

fn restore_moved_aside(moved: &[(PathBuf, PathBuf, bool)]) {
    for (original, aside, _) in moved.iter().rev() {
        let _ = fs::rename(aside, original);
    }
}

fn select_version_for_tool_or_overlay<'a>(
    listing: &'a Listing,
    requested_version: Option<&str>,
    current_build: Option<u64>,
    never_install_hashes: &[String],
) -> Result<&'a Version, String> {
    if let Some(requested) = requested_version {
        let Some(version) = listing
            .versions
            .iter()
            .find(|entry| entry.version == requested)
        else {
            return Err("That version isn't in the mods list.".to_string());
        };
        if version.pulled.is_some() {
            return Err(PULLED_VERSION_MESSAGE.to_string());
        }
        if is_hash_blocked(&version.bundle_sha256, never_install_hashes) {
            return Err(BLOCKED_HASH_MESSAGE.to_string());
        }
        if version.game_build > 0
            && let Some(build) = current_build
            && version.game_build > build
        {
            return Err(NEWER_BUILD_MESSAGE.to_string());
        }
        if version.size_bytes == 0 || version.size_bytes > MAX_DOWNLOAD_BYTES {
            return Err(RECORD_MISMATCH_MESSAGE.to_string());
        }
        return Ok(version);
    }

    let best = listing
        .versions
        .iter()
        .enumerate()
        .filter(|(_, entry)| {
            let build_ok = entry.game_build == 0
                || current_build.is_none_or(|b| entry.game_build <= b && !entry.is_broken_on(b));
            entry.pulled.is_none()
                && !is_hash_blocked(&entry.bundle_sha256, never_install_hashes)
                && build_ok
                && entry.size_bytes > 0
                && entry.size_bytes <= MAX_DOWNLOAD_BYTES
        })
        .max_by(|(idx_a, a), (idx_b, b)| a.date.cmp(&b.date).then_with(|| idx_a.cmp(idx_b)))
        .map(|(_, entry)| entry);

    if let Some(version) = best {
        return Ok(version);
    }

    if let Some(build) = current_build
        && listing.versions.iter().any(|entry| {
            entry.pulled.is_none()
                && !is_hash_blocked(&entry.bundle_sha256, never_install_hashes)
                && entry.game_build > build
        })
    {
        return Err(NEWER_BUILD_MESSAGE.to_string());
    }
    if listing
        .versions
        .iter()
        .any(|entry| is_hash_blocked(&entry.bundle_sha256, never_install_hashes))
    {
        return Err(BLOCKED_HASH_MESSAGE.to_string());
    }
    if !listing.versions.is_empty() && listing.versions.iter().all(|entry| entry.pulled.is_some()) {
        return Err(PULLED_VERSION_MESSAGE.to_string());
    }
    Err("No compatible version is available right now.".to_string())
}

/// Downloads, verifies, applies the player's Defender choice (Scan anyway or
/// elevated Add exception), and safely unpacks a standalone Tool into
/// `%LOCALAPPDATA%\Redline\Tools\<tool_id>\` (F14).
#[allow(clippy::too_many_arguments)]
pub async fn install_tool_into_dirs<F>(
    tools_root: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    tool_id: &str,
    requested_version: Option<&str>,
    defender_action: DefenderAction,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_control: Option<&InstallStopControl>,
    defender_scanner: DefenderScannerFn,
    defender_excluder: DefenderExcluderFn,
    mut on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
{
    let stop_check = StopCheck::from_control(stop_control);
    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }
    if !is_valid_mod_id(tool_id) {
        return InstallPipelineOutcome::Failed("Invalid tool id.".to_string());
    }
    if !is_catalogue_within_30_days(&catalogue.generated_at, now_unix_secs) {
        return InstallPipelineOutcome::Failed(STALE_CATALOGUE_MESSAGE.to_string());
    }

    let Some(listing) = catalogue.listings.iter().find(|entry| entry.id == tool_id) else {
        return InstallPipelineOutcome::Failed("That tool isn't in the mods list.".to_string());
    };
    if listing.kind != ListingKind::Tool {
        return InstallPipelineOutcome::Failed(
            "Only standalone tools can be installed here.".to_string(),
        );
    }
    if listing.needs_newer_redline(env!("CARGO_PKG_VERSION")) {
        return InstallPipelineOutcome::Failed(NEEDS_NEWER_REDLINE_MESSAGE.to_string());
    }
    if listing.pack_only {
        return InstallPipelineOutcome::Failed(PACK_ONLY_MESSAGE.to_string());
    }

    let saved = state::load_state(state_dir);
    let version = match select_version_for_tool_or_overlay(
        listing,
        requested_version,
        current_build,
        &saved.never_install_hashes,
    ) {
        Ok(version) => version,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };

    let primary_url = match validate_url_with_policy(&version.file_url, false, host_policy) {
        Ok(url) => url,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let fallback_url = match version.fallback_url.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            match validate_url_with_policy(raw, true, host_policy) {
                Ok(url) => Some(url),
                Err(reason) => return InstallPipelineOutcome::Failed(reason),
            }
        }
        _ => None,
    };

    let partials_dir = tools_root.join(".downloads");
    if let Err(reason) =
        ensure_not_reparse_point(tools_root).and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(&partials_dir) {
        return InstallPipelineOutcome::Failed(format!("Could not create Tools folder: {error}"));
    }
    if let Err(reason) =
        ensure_not_reparse_point(tools_root).and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }

    if !ignore_low_space
        && let Some(low) = check_free_space_for_download(tools_root, version.size_bytes)
    {
        return InstallPipelineOutcome::LowDiskSpace {
            available_bytes: low.available_bytes,
            required_bytes: low.required_bytes,
        };
    }

    let excluded_defender = match defender_action {
        DefenderAction::AddException => {
            let target_dir = tools_root.join(tool_id);
            let shown_folder = target_dir.display().to_string();
            let excluder = Arc::clone(&defender_excluder);
            let res = match tokio::task::spawn_blocking(move || excluder(&target_dir)).await {
                Ok(outcome) => outcome,
                Err(_) => DefenderExclusionResult::Failed {
                    reason: "Could not start the Windows Defender exclusion step.".to_string(),
                    folder: shown_folder,
                },
            };
            match res {
                DefenderExclusionResult::Added => true,
                DefenderExclusionResult::Cancelled => {
                    return InstallPipelineOutcome::DefenderCancelled {
                        reason: UAC_CANCELLED_MESSAGE.to_string(),
                        uac_cancelled: true,
                    };
                }
                DefenderExclusionResult::Failed { reason, .. } => {
                    return InstallPipelineOutcome::DefenderCancelled {
                        reason,
                        uac_cancelled: false,
                    };
                }
            }
        }
        DefenderAction::ScanAnyway => false,
    };

    let expected_sha256_lower = version.bundle_sha256.to_ascii_lowercase();
    let (part_path, sidecar_path) = match part_paths(&partials_dir, tool_id, &expected_sha256_lower)
    {
        Ok(paths) => paths,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let _ = remove_part_files_for_mod(
        &partials_dir,
        tool_id,
        Some(&expected_sha256_lower[..PART_HASH_PREFIX_LEN]),
    );
    let mut part_guard = PartFileGuard::new(part_path, sidecar_path);

    let (downloaded_bytes, actual_sha256) = match download_and_verify_part(
        &primary_url,
        fallback_url.as_ref(),
        host_policy,
        &mut part_guard,
        version,
        &expected_sha256_lower,
        tool_id,
        ListingKind::Tool,
        &saved.never_install_hashes,
        stop_check,
        "Could not download this file right now. Check your connection and try again.",
        &mut on_progress,
    )
    .await
    {
        Ok(pair) => pair,
        Err(outcome) => return outcome,
    };

    let (scanned, defender_notice) = match defender_action {
        DefenderAction::ScanAnyway => {
            on_progress(InstallProgressEvent {
                mod_id: tool_id.to_string(),
                stage: InstallStage::Scanning,
                percent: 100,
                bytes_done: Some(downloaded_bytes),
                bytes_total: Some(version.size_bytes),
            });
            let scan_path = part_guard.part_path().to_path_buf();
            let scanner = Arc::clone(&defender_scanner);
            let outcome = match tokio::task::spawn_blocking(move || scanner(&scan_path)).await {
                Ok(outcome) => outcome,
                Err(_) => DefenderOutcome::Unavailable(
                    "Windows Defender scan task did not complete.".to_string(),
                ),
            };
            match outcome {
                DefenderOutcome::Clean => (true, None),
                DefenderOutcome::ThreatDetected => {
                    return InstallPipelineOutcome::Failed(DEFENDER_THREAT_MESSAGE.to_string());
                }
                DefenderOutcome::Unavailable(_) => {
                    (false, Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()))
                }
            }
        }
        DefenderAction::AddException => (false, None),
    };

    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }

    on_progress(InstallProgressEvent {
        mod_id: tool_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
        bytes_done: Some(downloaded_bytes),
        bytes_total: Some(version.size_bytes),
    });

    let tools_root_owned = tools_root.to_path_buf();
    let state_dir_owned = state_dir.to_path_buf();
    let tool_id_owned = tool_id.to_string();
    let version_str = version.version.clone();
    let start_file_owned = version.start_file.clone();
    let zip_path_owned = part_guard.part_path().to_path_buf();

    let extract_result = tokio::task::spawn_blocking(move || {
        install_tool_from_verified_zip(
            &tools_root_owned,
            &state_dir_owned,
            &tool_id_owned,
            &version_str,
            &actual_sha256,
            downloaded_bytes,
            &zip_path_owned,
            start_file_owned.as_deref(),
            scanned,
            excluded_defender,
        )
    })
    .await;

    match extract_result {
        Ok(Ok(_record)) => InstallPipelineOutcome::Installed {
            scanned,
            defender_notice,
        },
        Ok(Err(reason)) => InstallPipelineOutcome::Failed(reason),
        Err(_) => InstallPipelineOutcome::Failed("Could not unpack tool archive.".to_string()),
    }
}

/// Downloads, verifies, applies the player's Defender choice (Scan anyway or
/// elevated Add exception on `<GameFolder>`), and unpacks a manifest-tracked
/// game-folder overlay into `%LOCALAPPDATA%\Redline\Overlays\<id>\` (PLAN-11 D6).
///
/// `automatic` is the background update: it never asks (a scan, or no scan when the overlay
/// was installed with an exception, and never the administrator prompt), never runs while the
/// game runs, and leaves the update for the player when a file they changed would be moved
/// aside (`extras.waiting_for_player`). `extras` also carries the player's files that were kept.
#[allow(clippy::too_many_arguments)]
pub async fn install_overlay_into_dirs<F, G>(
    overlays_root: &Path,
    game_dir: Option<&Path>,
    state_dir: &Path,
    catalogue: &Catalogue,
    now_unix_secs: u64,
    current_build: Option<u64>,
    overlay_id: &str,
    requested_version: Option<&str>,
    defender_action: DefenderAction,
    enable_after: bool,
    ignore_low_space: bool,
    host_policy: HostPolicy,
    stop_control: Option<&InstallStopControl>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    defender_excluder: DefenderExcluderFn,
    automatic: bool,
    extras: &mut OverlayInstallExtras,
    mut on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    let stop_check = StopCheck::from_control(stop_control);
    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }
    if !is_valid_mod_id(overlay_id) {
        return InstallPipelineOutcome::Failed("Invalid overlay id.".to_string());
    }
    if automatic && is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }
    if !is_catalogue_within_30_days(&catalogue.generated_at, now_unix_secs) {
        return InstallPipelineOutcome::Failed(STALE_CATALOGUE_MESSAGE.to_string());
    }

    let Some(game_folder) = game_dir else {
        return InstallPipelineOutcome::Failed(NO_GAME_BUILD_MESSAGE.to_string());
    };
    if let Err(reason) = crate::game::inspect_game_folder(game_folder) {
        return InstallPipelineOutcome::Failed(reason);
    }

    let Some(listing) = catalogue
        .listings
        .iter()
        .find(|entry| entry.id == overlay_id)
    else {
        return InstallPipelineOutcome::Failed("That overlay isn't in the mods list.".to_string());
    };
    if listing.kind != ListingKind::Overlay {
        return InstallPipelineOutcome::Failed(
            "Only game-folder overlays can be installed here.".to_string(),
        );
    }
    if listing.needs_newer_redline(env!("CARGO_PKG_VERSION")) {
        return InstallPipelineOutcome::Failed(NEEDS_NEWER_REDLINE_MESSAGE.to_string());
    }
    if listing.pack_only {
        return InstallPipelineOutcome::Failed(PACK_ONLY_MESSAGE.to_string());
    }

    let saved = state::load_state(state_dir);
    let was_enabled = saved
        .installed_overlays
        .get(overlay_id)
        .is_some_and(|rec| rec.enabled);
    if (was_enabled || enable_after) && is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }
    // A background update asks nothing: it scans, unless the overlay was installed with an
    // exception on the game folder, which is still there.
    let already_excluded = automatic
        && saved
            .installed_overlays
            .get(overlay_id)
            .is_some_and(|rec| rec.excluded_defender);
    let defender_action = if automatic {
        DefenderAction::ScanAnyway
    } else {
        defender_action
    };

    let version = match select_version_for_tool_or_overlay(
        listing,
        requested_version,
        current_build,
        &saved.never_install_hashes,
    ) {
        Ok(version) => version,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };

    let primary_url = match validate_url_with_policy(&version.file_url, false, host_policy) {
        Ok(url) => url,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };
    let fallback_url = match version.fallback_url.as_deref() {
        Some(raw) if !raw.trim().is_empty() => {
            match validate_url_with_policy(raw, true, host_policy) {
                Ok(url) => Some(url),
                Err(reason) => return InstallPipelineOutcome::Failed(reason),
            }
        }
        _ => None,
    };

    let partials_dir = overlays_root.join(".downloads");
    if let Err(reason) = ensure_not_reparse_point(overlays_root)
        .and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(&partials_dir) {
        return InstallPipelineOutcome::Failed(format!(
            "Could not create Overlays folder: {error}"
        ));
    }
    if let Err(reason) = ensure_not_reparse_point(overlays_root)
        .and_then(|()| ensure_not_reparse_point(&partials_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }

    if !ignore_low_space {
        if let Some(low) = check_free_space_for_download(overlays_root, version.size_bytes) {
            return InstallPipelineOutcome::LowDiskSpace {
                available_bytes: low.available_bytes,
                required_bytes: low.required_bytes,
            };
        }
        if let Some(low) = check_free_space_for_download(game_folder, version.size_bytes) {
            return InstallPipelineOutcome::LowDiskSpace {
                available_bytes: low.available_bytes,
                required_bytes: low.required_bytes,
            };
        }
    }

    let excluded_defender = if already_excluded {
        true
    } else {
        match defender_action {
            DefenderAction::AddException => {
                let target_dir = game_folder.to_path_buf();
                let shown_folder = target_dir.display().to_string();
                let excluder = Arc::clone(&defender_excluder);
                let res = match tokio::task::spawn_blocking(move || excluder(&target_dir)).await {
                    Ok(outcome) => outcome,
                    Err(_) => DefenderExclusionResult::Failed {
                        reason: "Could not start the Windows Defender exclusion step.".to_string(),
                        folder: shown_folder,
                    },
                };
                match res {
                    DefenderExclusionResult::Added => true,
                    DefenderExclusionResult::Cancelled => {
                        return InstallPipelineOutcome::DefenderCancelled {
                            reason: UAC_CANCELLED_MESSAGE.to_string(),
                            uac_cancelled: true,
                        };
                    }
                    DefenderExclusionResult::Failed { reason, .. } => {
                        return InstallPipelineOutcome::DefenderCancelled {
                            reason,
                            uac_cancelled: false,
                        };
                    }
                }
            }
            DefenderAction::ScanAnyway => false,
        }
    };

    let expected_sha256_lower = version.bundle_sha256.to_ascii_lowercase();
    let (part_path, sidecar_path) =
        match part_paths(&partials_dir, overlay_id, &expected_sha256_lower) {
            Ok(paths) => paths,
            Err(reason) => return InstallPipelineOutcome::Failed(reason),
        };
    let _ = remove_part_files_for_mod(
        &partials_dir,
        overlay_id,
        Some(&expected_sha256_lower[..PART_HASH_PREFIX_LEN]),
    );
    let mut part_guard = PartFileGuard::new(part_path, sidecar_path);

    let (downloaded_bytes, actual_sha256) = match download_and_verify_part(
        &primary_url,
        fallback_url.as_ref(),
        host_policy,
        &mut part_guard,
        version,
        &expected_sha256_lower,
        overlay_id,
        ListingKind::Overlay,
        &saved.never_install_hashes,
        stop_check,
        "Could not download this file right now. Check your connection and try again.",
        &mut on_progress,
    )
    .await
    {
        Ok(pair) => pair,
        Err(outcome) => return outcome,
    };

    let (scanned, defender_notice) = match defender_action {
        _ if already_excluded => (false, None),
        DefenderAction::ScanAnyway => {
            on_progress(InstallProgressEvent {
                mod_id: overlay_id.to_string(),
                stage: InstallStage::Scanning,
                percent: 100,
                bytes_done: Some(downloaded_bytes),
                bytes_total: Some(version.size_bytes),
            });
            let scan_path = part_guard.part_path().to_path_buf();
            let scanner = Arc::clone(&defender_scanner);
            let outcome = match tokio::task::spawn_blocking(move || scanner(&scan_path)).await {
                Ok(outcome) => outcome,
                Err(_) => DefenderOutcome::Unavailable(
                    "Windows Defender scan task did not complete.".to_string(),
                ),
            };
            match outcome {
                DefenderOutcome::Clean => (true, None),
                DefenderOutcome::ThreatDetected => {
                    return InstallPipelineOutcome::Failed(DEFENDER_THREAT_MESSAGE.to_string());
                }
                DefenderOutcome::Unavailable(_) => {
                    (false, Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()))
                }
            }
        }
        DefenderAction::AddException => (false, None),
    };

    if stop_check.is_cancelled() {
        return InstallPipelineOutcome::Cancelled;
    }
    if (was_enabled || enable_after) && is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }

    on_progress(InstallProgressEvent {
        mod_id: overlay_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
        bytes_done: Some(downloaded_bytes),
        bytes_total: Some(version.size_bytes),
    });

    let overlays_root_owned = overlays_root.to_path_buf();
    let game_folder_owned = game_folder.to_path_buf();
    let state_dir_owned = state_dir.to_path_buf();
    let overlay_id_owned = overlay_id.to_string();
    let version_str = version.version.clone();
    let start_file_owned = version.start_file.clone();
    let zip_path_owned = part_guard.part_path().to_path_buf();
    let running_now = is_game_running();

    let extract_result = tokio::task::spawn_blocking(move || {
        install_overlay_update(
            &overlays_root_owned,
            Some(&game_folder_owned),
            &state_dir_owned,
            &overlay_id_owned,
            &version_str,
            &actual_sha256,
            downloaded_bytes,
            &zip_path_owned,
            start_file_owned.as_deref(),
            scanned,
            excluded_defender,
            enable_after,
            running_now,
            automatic,
        )
    })
    .await;

    match extract_result {
        Ok(Ok(report)) => {
            extras.kept_files = report.kept;
            if report.waiting_for_player {
                extras.waiting_for_player = true;
            }
            InstallPipelineOutcome::Installed {
                scanned,
                defender_notice,
            }
        }
        Ok(Err(reason)) => InstallPipelineOutcome::Failed(reason),
        Err(_) => InstallPipelineOutcome::Failed("Could not unpack overlay archive.".to_string()),
    }
}

#[cfg(test)]
mod resume_tests {
    use super::*;
    use crate::catalogue::GameBuild;
    use sha2::Digest as _;
    use sha2::Sha256;
    use std::net::TcpListener;
    use std::sync::Mutex;
    use std::thread;
    use zip::CompressionMethod;
    use zip::write::SimpleFileOptions;

    static RESUME_TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = RESUME_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path =
                std::env::temp_dir().join(format!("redline-resume-test-{label}-{pid}-{seq}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create isolated temp dir");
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

    fn build_archive(mod_id: &str, payload_size: usize) -> Vec<u8> {
        let cursor = std::io::Cursor::new(Vec::new());
        let mut writer = zip::ZipWriter::new(cursor);
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        writer.start_file("mod.json", options).unwrap();
        let manifest = format!(
            r#"{{"formatVersion":1,"id":"{mod_id}","displayName":"Resume Test","version":"1.0.0","slot":"tripod"}}"#
        );
        writer.write_all(manifest.as_bytes()).unwrap();
        writer.start_file("payload.bin", options).unwrap();
        let payload: Vec<u8> = (0..payload_size).map(|i| (i % 251) as u8).collect();
        writer.write_all(&payload).unwrap();
        writer.finish().unwrap().into_inner()
    }

    fn sha256_lower(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut out = String::with_capacity(64);
        for b in digest {
            out.push_str(&format!("{b:02x}"));
        }
        out
    }

    fn catalogue_for(mod_id: &str, archive: &[u8], file_url: String) -> Catalogue {
        Catalogue {
            schema_version: 1,
            generated_at: "2026-12-23T12:00:00Z".to_string(),
            number: 1,
            status: Vec::new(),
            news: Vec::new(),
            builds: vec![GameBuild {
                build: 27_174_492,
                date: "2026-11-30".to_string(),
                label: Some("current".to_string()),
            }],
            listings: vec![Listing {
                id: mod_id.to_string(),
                kind: ListingKind::Mod,
                category: "tripod".to_string(),
                title: "Resume Test".to_string(),
                creator: "Tester".to_string(),
                co_owners: Vec::new(),
                description: "Test".to_string(),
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
                versions: vec![Version {
                    version: "1.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-23".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_lower(archive),
                    size_bytes: archive.len() as u64,
                    file_url,
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                }],
            }],
        }
    }

    fn run_rt<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(f)
    }

    #[test]
    fn pause_keeps_part_and_resume_uses_range_206_and_passes_full_sha256() {
        let dir = TempDir::new("pause-resume-206");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let mod_id = "resume.big-mod";
        let archive = build_archive(mod_id, 128 * 1024);
        let expected_sha = sha256_lower(&archive);
        let total = archive.len();

        let range_headers = Arc::new(Mutex::new(Vec::<Option<String>>::new()));
        let range_headers_srv = Arc::clone(&range_headers);
        let archive_srv = archive.clone();

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let range = req
                    .lines()
                    .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                    .and_then(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()));
                range_headers_srv.lock().unwrap().push(range.clone());

                if let Some(r) = range
                    && let Some(start_str) =
                        r.strip_prefix("bytes=").and_then(|s| s.strip_suffix('-'))
                    && let Ok(start) = start_str.parse::<usize>()
                    && start < archive_srv.len()
                {
                    let slice = &archive_srv[start..];
                    let end = archive_srv.len() - 1;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        archive_srv.len(),
                        slice.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    let _ = stream.write_all(slice);
                    let _ = stream.flush();
                } else {
                    let header = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        archive_srv.len()
                    );
                    let _ = stream.write_all(header.as_bytes());
                    // Send the first quarter immediately, pause past PROGRESS_MIN_INTERVAL so the
                    // client is guaranteed to emit a mid-download progress event and pause cleanly,
                    // then stream the remainder if the client did not pause.
                    let split = 32 * 1024;
                    if stream.write_all(&archive_srv[..split]).is_ok() {
                        let _ = stream.flush();
                        thread::sleep(Duration::from_millis(200));
                        for chunk in archive_srv[split..].chunks(8192) {
                            if stream.write_all(chunk).is_err() {
                                break;
                            }
                            let _ = stream.flush();
                            thread::sleep(Duration::from_millis(25));
                        }
                    }
                }
            }
        });

        let catalogue = catalogue_for(mod_id, &archive, format!("http://{addr}/mod.wotwmod"));
        let scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);

        // 1. Start download and request pause after first bytes arrive.
        let control = Arc::new(InstallStopControl::new());
        let control_cb = Arc::clone(&control);
        let mut saw_paused_event = false;
        let paused_outcome = run_rt(install_mod_into_dirs_with_control(
            &data_dir,
            &state_dir,
            &catalogue,
            1_798_070_400,
            Some(27_174_492),
            mod_id,
            None,
            false,
            true,
            HostPolicy::LoopbackOnly,
            Some(control.as_ref()),
            || false,
            Arc::clone(&scanner),
            |ev| {
                if ev.stage == InstallStage::Downloading && ev.bytes_done.unwrap_or(0) > 0 {
                    control_cb.request_pause();
                }
                if ev.stage == InstallStage::Paused {
                    saw_paused_event = true;
                }
            },
        ));

        let paused_bytes = match paused_outcome {
            InstallPipelineOutcome::Paused {
                downloaded_bytes,
                total_bytes,
                ..
            } => {
                assert!(downloaded_bytes > 0 && downloaded_bytes < total as u64);
                assert_eq!(total_bytes, total as u64);
                downloaded_bytes
            }
            other => panic!("expected Paused, got {other:?}"),
        };
        assert!(saw_paused_event);

        // Sidecar and `.part` exist on disk and are reported by list_paused_downloads_in_dir.
        let partials = partial_downloads_dir(&data_dir);
        let listed = list_paused_downloads_in_dir(&partials);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].listing_id, mod_id);
        assert_eq!(listed[0].expected_sha256, expected_sha);
        assert_eq!(listed[0].downloaded_bytes, paused_bytes);
        assert_eq!(listed[0].total_bytes, total as u64);

        // 2. Resume with a fresh control -> sends Range header, gets 206, passes full SHA-256!
        let resume_control = InstallStopControl::new();
        let resumed_outcome = run_rt(install_mod_into_dirs_with_control(
            &data_dir,
            &state_dir,
            &catalogue,
            1_798_070_400,
            Some(27_174_492),
            mod_id,
            None,
            false,
            true,
            HostPolicy::LoopbackOnly,
            Some(&resume_control),
            || false,
            scanner,
            |_| {},
        ));
        server.join().unwrap();

        assert_eq!(
            resumed_outcome,
            InstallPipelineOutcome::Installed {
                scanned: false,
                defender_notice: None,
            }
        );

        let captured = range_headers.lock().unwrap();
        assert_eq!(captured.len(), 2);
        assert_eq!(captured[0], None);
        assert_eq!(
            captured[1].as_deref(),
            Some(format!("bytes={paused_bytes}-").as_str())
        );

        // Installed file matches exact archive bytes and no partial files remain.
        let installed =
            fs::read(mods_dir_for(&data_dir).join(format!("{mod_id}.wotwmod"))).unwrap();
        assert_eq!(installed, archive);
        assert!(list_paused_downloads_in_dir(&partials).is_empty());
    }

    #[test]
    fn server_returning_200_despite_range_overwrites_cleanly_from_byte_zero() {
        let dir = TempDir::new("range-200-fallback");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let mod_id = "fallback200.mod";
        let archive = build_archive(mod_id, 32 * 1024);
        let expected_sha = sha256_lower(&archive);

        // Seed a partial file at 4096 bytes.
        let partials = partial_downloads_dir(&data_dir);
        fs::create_dir_all(&partials).unwrap();
        let (part_path, sidecar_path) = part_paths(&partials, mod_id, &expected_sha).unwrap();
        fs::write(&part_path, &archive[..4096]).unwrap();
        write_part_sidecar(
            &sidecar_path,
            &PartSidecar {
                listing_id: mod_id.to_string(),
                version: "1.0.0".to_string(),
                expected_sha256: expected_sha.clone(),
                total_bytes: archive.len() as u64,
                downloaded_bytes: 4096,
                kind: "mod".to_string(),
            },
        )
        .unwrap();

        let saw_range = Arc::new(Mutex::new(None::<String>));
        let saw_range_srv = Arc::clone(&saw_range);
        let archive_srv = archive.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            *saw_range_srv.lock().unwrap() = req
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("range:"))
                .and_then(|l| l.split_once(':').map(|(_, v)| v.trim().to_string()));
            // Ignore Range header and respond 200 OK with full body.
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                archive_srv.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&archive_srv);
            let _ = stream.flush();
        });

        let catalogue = catalogue_for(mod_id, &archive, format!("http://{addr}/mod.wotwmod"));
        let scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);
        let outcome = run_rt(install_mod_into_dirs_with_control(
            &data_dir,
            &state_dir,
            &catalogue,
            1_798_070_400,
            Some(27_174_492),
            mod_id,
            None,
            false,
            true,
            HostPolicy::LoopbackOnly,
            None,
            || false,
            scanner,
            |_| {},
        ));
        server.join().unwrap();

        assert_eq!(saw_range.lock().unwrap().as_deref(), Some("bytes=4096-"));
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Installed {
                scanned: false,
                defender_notice: None,
            }
        );
        let installed =
            fs::read(mods_dir_for(&data_dir).join(format!("{mod_id}.wotwmod"))).unwrap();
        assert_eq!(installed, archive);
    }

    #[test]
    fn cancel_removes_paused_part_and_sidecar_without_touching_sibling_mod() {
        let dir = TempDir::new("cancel-paused");
        let partials = partial_downloads_dir(dir.path());
        fs::create_dir_all(&partials).unwrap();

        let sha_a = "a".repeat(64);
        let sha_b = "b".repeat(64);
        let (part_a, sidecar_a) = part_paths(&partials, "alpha", &sha_a).unwrap();
        let (part_b, sidecar_b) = part_paths(&partials, "alpha-extra", &sha_b).unwrap();
        fs::write(&part_a, b"partial-a").unwrap();
        write_part_sidecar(
            &sidecar_a,
            &PartSidecar {
                listing_id: "alpha".to_string(),
                version: "1.0.0".to_string(),
                expected_sha256: sha_a,
                total_bytes: 100,
                downloaded_bytes: 9,
                kind: "mod".to_string(),
            },
        )
        .unwrap();
        fs::write(&part_b, b"partial-b").unwrap();
        write_part_sidecar(
            &sidecar_b,
            &PartSidecar {
                listing_id: "alpha-extra".to_string(),
                version: "1.0.0".to_string(),
                expected_sha256: sha_b,
                total_bytes: 100,
                downloaded_bytes: 9,
                kind: "mod".to_string(),
            },
        )
        .unwrap();

        assert_eq!(list_paused_downloads_in_dir(&partials).len(), 2);
        assert!(remove_paused_downloads_for_mod(&partials, "alpha").unwrap());
        assert!(!part_a.exists());
        assert!(!sidecar_a.exists());
        assert!(part_b.exists());
        assert!(sidecar_b.exists());
        let remaining = list_paused_downloads_in_dir(&partials);
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].listing_id, "alpha-extra");
    }

    #[test]
    fn corrupt_part_fails_full_sha256_and_is_deleted() {
        let dir = TempDir::new("corrupt-part");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let mod_id = "corrupt.mod";
        let archive = build_archive(mod_id, 24 * 1024);
        let expected_sha = sha256_lower(&archive);

        // Seed a corrupted prefix of 4096 bytes.
        let partials = partial_downloads_dir(&data_dir);
        fs::create_dir_all(&partials).unwrap();
        let (part_path, sidecar_path) = part_paths(&partials, mod_id, &expected_sha).unwrap();
        let mut corrupt_prefix = archive[..4096].to_vec();
        corrupt_prefix[0] ^= 0xff;
        fs::write(&part_path, &corrupt_prefix).unwrap();
        write_part_sidecar(
            &sidecar_path,
            &PartSidecar {
                listing_id: mod_id.to_string(),
                version: "1.0.0".to_string(),
                expected_sha256: expected_sha.clone(),
                total_bytes: archive.len() as u64,
                downloaded_bytes: 4096,
                kind: "mod".to_string(),
            },
        )
        .unwrap();

        let archive_srv = archive.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf);
            let slice = &archive_srv[4096..];
            let end = archive_srv.len() - 1;
            let header = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 4096-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                archive_srv.len(),
                slice.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(slice);
            let _ = stream.flush();
        });

        let catalogue = catalogue_for(mod_id, &archive, format!("http://{addr}/mod.wotwmod"));
        let scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);
        let outcome = run_rt(install_mod_into_dirs_with_control(
            &data_dir,
            &state_dir,
            &catalogue,
            1_798_070_400,
            Some(27_174_492),
            mod_id,
            None,
            false,
            true,
            HostPolicy::LoopbackOnly,
            None,
            || false,
            scanner,
            |_| {},
        ));
        server.join().unwrap();

        assert_eq!(
            outcome,
            InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string())
        );
        assert!(!part_path.exists(), "corrupt .part must be deleted");
        assert!(!sidecar_path.exists(), "corrupt .part.json must be deleted");
        assert!(
            !mods_dir_for(&data_dir)
                .join(format!("{mod_id}.wotwmod"))
                .exists()
        );
    }
}
