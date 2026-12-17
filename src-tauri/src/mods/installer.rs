//! Approved-host HTTPS downloader, integrity verification, Windows Defender
//! scan, and atomic swap-in for `.wotwmod` files (FIRST-BUILD-SPEC F3 & F7).

use std::fs;
use std::io::BufWriter;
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

use sha2::Digest as _;
use sha2::Sha256;

use crate::catalogue::Catalogue;
use crate::catalogue::Listing;
use crate::catalogue::ListingKind;
use crate::catalogue::Version;
use crate::catalogue::is_valid_mod_id;
use crate::state;
use crate::state::ScannedModRecord;

use super::InstallProgressEvent;
use super::InstallStage;
use super::cache::check_free_space_for_download;
use super::cache::clean_package_cache;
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

/// RAII guard that removes a temporary download file on drop unless disarmed.
struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_deref().expect("temp file guard still armed")
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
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
                && !entry.not_working_on.contains(&current_build)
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
    Transport(String),
    /// Hard check failure (e.g. exceeded size limit) that should report directly.
    SizeMismatch,
    /// Player cancelled the download before completion.
    Cancelled,
}

fn is_cancelled(flag: Option<&AtomicBool>) -> bool {
    flag.is_some_and(|atom| atom.load(Ordering::Relaxed))
}

#[allow(clippy::too_many_arguments)]
async fn stream_url_to_temp<F>(
    url: &url::Url,
    allow_github_fallback: bool,
    policy: HostPolicy,
    temp_path: &Path,
    expected_size_bytes: u64,
    mod_id: &str,
    cancel_flag: Option<&AtomicBool>,
    on_progress: &mut F,
) -> Result<(u64, String), DownloadAttemptError>
where
    F: FnMut(InstallProgressEvent),
{
    if is_cancelled(cancel_flag) {
        return Err(DownloadAttemptError::Cancelled);
    }

    let client = build_http_client(allow_github_fallback, policy)
        .map_err(DownloadAttemptError::Transport)?;

    let mut response =
        client.get(url.as_str()).send().await.map_err(|error| {
            DownloadAttemptError::Transport(format!("Download failed: {error}"))
        })?;

    if is_cancelled(cancel_flag) {
        return Err(DownloadAttemptError::Cancelled);
    }

    if !response.status().is_success() {
        return Err(DownloadAttemptError::Transport(format!(
            "Download server returned HTTP {}.",
            response.status().as_u16()
        )));
    }

    if let Some(content_length) = response.content_length()
        && (content_length > MAX_DOWNLOAD_BYTES || content_length != expected_size_bytes)
    {
        return Err(DownloadAttemptError::SizeMismatch);
    }

    let file = fs::File::create(temp_path).map_err(|error| {
        DownloadAttemptError::Transport(format!("Could not create temp file: {error}"))
    })?;
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();

    on_progress(InstallProgressEvent {
        mod_id: mod_id.to_string(),
        stage: InstallStage::Downloading,
        percent: 0,
    });
    let mut last_percent: u8 = 0;

    while let Some(chunk) = response.chunk().await.map_err(|error| {
        DownloadAttemptError::Transport(format!("Download interrupted: {error}"))
    })? {
        if is_cancelled(cancel_flag) {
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
        hasher.update(&chunk);

        let percent = if expected_size_bytes == 0 {
            100
        } else {
            ((u128::from(downloaded) * 100) / u128::from(expected_size_bytes)).min(100) as u8
        };
        let should_emit = last_percent != percent
            && (percent == 100 || last_emit.elapsed() >= PROGRESS_MIN_INTERVAL);
        if should_emit {
            on_progress(InstallProgressEvent {
                mod_id: mod_id.to_string(),
                stage: InstallStage::Downloading,
                percent,
            });
            last_percent = percent;
            last_emit = Instant::now();
        }
    }

    if is_cancelled(cancel_flag) {
        return Err(DownloadAttemptError::Cancelled);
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
            mod_id: mod_id.to_string(),
            stage: InstallStage::Downloading,
            percent: 100,
        });
    }

    let digest = hasher.finalize();
    let hex = encode_hex_lower(&digest);
    Ok((downloaded, hex))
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
        cancel_flag,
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
    cancel_flag: Option<&AtomicBool>,
    is_game_running: G,
    defender_scanner: DefenderScannerFn,
    mut on_progress: F,
    via_pack: bool,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    if is_cancelled(cancel_flag) {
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
    if let Err(reason) =
        ensure_not_reparse_point(data_dir).and_then(|()| ensure_not_reparse_point(&mods_dir))
    {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(&mods_dir) {
        return InstallPipelineOutcome::Failed(format!("Could not create Mods folder: {error}"));
    }
    if let Err(reason) = ensure_not_reparse_point(&mods_dir) {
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

    let nonce = next_nonce();
    let temp_path = mods_dir.join(format!(".{mod_id}.redline-{nonce}.tmp"));
    let mut temp_guard = TempFileGuard::new(temp_path);

    let download_result = match stream_url_to_temp(
        &primary_url,
        false,
        host_policy,
        temp_guard.path(),
        version.size_bytes,
        mod_id,
        cancel_flag,
        &mut on_progress,
    )
    .await
    {
        Ok(pair) => Ok(pair),
        Err(DownloadAttemptError::Cancelled) => return InstallPipelineOutcome::Cancelled,
        Err(DownloadAttemptError::SizeMismatch) => Err(RECORD_MISMATCH_MESSAGE.to_string()),
        Err(DownloadAttemptError::Transport(primary_err)) => {
            let _ = fs::remove_file(temp_guard.path());
            if is_cancelled(cancel_flag) {
                return InstallPipelineOutcome::Cancelled;
            }
            if let Some(fb_url) = fallback_url {
                match stream_url_to_temp(
                    &fb_url,
                    true,
                    host_policy,
                    temp_guard.path(),
                    version.size_bytes,
                    mod_id,
                    cancel_flag,
                    &mut on_progress,
                )
                .await
                {
                    Ok(pair) => Ok(pair),
                    Err(DownloadAttemptError::Cancelled) => {
                        return InstallPipelineOutcome::Cancelled;
                    }
                    Err(DownloadAttemptError::SizeMismatch) => {
                        Err(RECORD_MISMATCH_MESSAGE.to_string())
                    }
                    Err(DownloadAttemptError::Transport(_)) => {
                        Err("Could not download this mod right now. Check your connection and try again.".to_string())
                    }
                }
            } else {
                let _ = primary_err;
                Err(
                    "Could not download this mod right now. Check your connection and try again."
                        .to_string(),
                )
            }
        }
    };

    let (downloaded_bytes, actual_sha256) = match download_result {
        Ok(pair) => pair,
        Err(reason) => return InstallPipelineOutcome::Failed(reason),
    };

    if is_cancelled(cancel_flag) {
        return InstallPipelineOutcome::Cancelled;
    }

    // Check 1: exact size match.
    if downloaded_bytes != version.size_bytes {
        return InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string());
    }

    // Check 2: exact SHA-256 match and never-install hash blocklist.
    if !actual_sha256.eq_ignore_ascii_case(&version.bundle_sha256) {
        return InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string());
    }
    if is_hash_blocked(&actual_sha256, &saved.never_install_hashes) {
        return InstallPipelineOutcome::Failed(BLOCKED_HASH_MESSAGE.to_string());
    }

    // Check 3: inspect mod.json inside archive without extracting (<= 64 KiB).
    on_progress(InstallProgressEvent {
        mod_id: mod_id.to_string(),
        stage: InstallStage::Verifying,
        percent: 100,
    });
    let manifest = match read_manifest_from_archive(temp_guard.path()) {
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
        });
        let scan_path = temp_guard.path().to_path_buf();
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

    if is_cancelled(cancel_flag) {
        return InstallPipelineOutcome::Cancelled;
    }

    // Step 5: atomic swap-in (never unzip; keep updated mods on if they were already on).
    on_progress(InstallProgressEvent {
        mod_id: mod_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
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

    if let Err(error) = fs::rename(temp_guard.path(), &target_path) {
        restore_moved_aside(&moved_aside);
        return InstallPipelineOutcome::Failed(format!("Could not install the mod file: {error}"));
    }
    temp_guard.disarm();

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
    mut on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
    G: Fn() -> bool,
{
    if is_cancelled(cancel_flag) {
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
        if is_cancelled(cancel_flag) {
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
            cancel_flag,
            &is_game_running,
            Arc::clone(&defender_scanner),
            |event| {
                let stage = event.stage;
                let part_progress: usize = match stage {
                    InstallStage::Downloading => (usize::from(event.percent) * 85) / 100,
                    InstallStage::Verifying => 90,
                    InstallStage::Scanning => 95,
                    InstallStage::Installing => 100,
                };
                let pack_percent = ((idx * 100 + part_progress) / total_parts).min(100) as u8;
                on_progress(event);
                on_progress(InstallProgressEvent {
                    mod_id: pack_id.to_string(),
                    stage,
                    percent: pack_percent,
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
                || current_build
                    .is_none_or(|b| entry.game_build <= b && !entry.not_working_on.contains(&b));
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

#[allow(clippy::too_many_arguments)]
async fn download_and_verify_zip<F>(
    primary_url: &url::Url,
    fallback_url: Option<&url::Url>,
    host_policy: HostPolicy,
    temp_path: &Path,
    version: &Version,
    listing_id: &str,
    never_install_hashes: &[String],
    cancel_flag: Option<&AtomicBool>,
    on_progress: &mut F,
) -> Result<(u64, String), InstallPipelineOutcome>
where
    F: FnMut(InstallProgressEvent),
{
    let download_result = match stream_url_to_temp(
        primary_url,
        false,
        host_policy,
        temp_path,
        version.size_bytes,
        listing_id,
        cancel_flag,
        on_progress,
    )
    .await
    {
        Ok(pair) => Ok(pair),
        Err(DownloadAttemptError::Cancelled) => return Err(InstallPipelineOutcome::Cancelled),
        Err(DownloadAttemptError::SizeMismatch) => Err(RECORD_MISMATCH_MESSAGE.to_string()),
        Err(DownloadAttemptError::Transport(_)) => {
            let _ = fs::remove_file(temp_path);
            if is_cancelled(cancel_flag) {
                return Err(InstallPipelineOutcome::Cancelled);
            }
            if let Some(fb_url) = fallback_url {
                match stream_url_to_temp(
                    fb_url,
                    true,
                    host_policy,
                    temp_path,
                    version.size_bytes,
                    listing_id,
                    cancel_flag,
                    on_progress,
                )
                .await
                {
                    Ok(pair) => Ok(pair),
                    Err(DownloadAttemptError::Cancelled) => {
                        return Err(InstallPipelineOutcome::Cancelled);
                    }
                    Err(DownloadAttemptError::SizeMismatch) => {
                        Err(RECORD_MISMATCH_MESSAGE.to_string())
                    }
                    Err(DownloadAttemptError::Transport(_)) => Err(
                        "Could not download this file right now. Check your connection and try again."
                            .to_string(),
                    ),
                }
            } else {
                Err(
                    "Could not download this file right now. Check your connection and try again."
                        .to_string(),
                )
            }
        }
    };

    let (downloaded_bytes, actual_sha256) = match download_result {
        Ok(pair) => pair,
        Err(reason) => return Err(InstallPipelineOutcome::Failed(reason)),
    };

    if is_cancelled(cancel_flag) {
        return Err(InstallPipelineOutcome::Cancelled);
    }

    on_progress(InstallProgressEvent {
        mod_id: listing_id.to_string(),
        stage: InstallStage::Verifying,
        percent: 100,
    });

    if downloaded_bytes != version.size_bytes {
        return Err(InstallPipelineOutcome::Failed(
            RECORD_MISMATCH_MESSAGE.to_string(),
        ));
    }
    if !actual_sha256.eq_ignore_ascii_case(&version.bundle_sha256) {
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
    cancel_flag: Option<&AtomicBool>,
    defender_scanner: DefenderScannerFn,
    defender_excluder: DefenderExcluderFn,
    mut on_progress: F,
) -> InstallPipelineOutcome
where
    F: FnMut(InstallProgressEvent),
{
    if is_cancelled(cancel_flag) {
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

    if let Err(reason) = ensure_not_reparse_point(tools_root) {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(tools_root) {
        return InstallPipelineOutcome::Failed(format!("Could not create Tools folder: {error}"));
    }
    if let Err(reason) = ensure_not_reparse_point(tools_root) {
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
            let excluder = Arc::clone(&defender_excluder);
            let res = match tokio::task::spawn_blocking(move || excluder(&target_dir)).await {
                Ok(outcome) => outcome,
                Err(_) => DefenderExclusionResult::Failed {
                    reason: "Could not start the Windows Defender exclusion step.".to_string(),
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
                DefenderExclusionResult::Failed { reason } => {
                    return InstallPipelineOutcome::DefenderCancelled {
                        reason,
                        uac_cancelled: false,
                    };
                }
            }
        }
        DefenderAction::ScanAnyway => false,
    };

    let nonce = next_nonce();
    let temp_path = tools_root.join(format!(".{tool_id}.download-{nonce}.tmp"));
    let temp_guard = TempFileGuard::new(temp_path);

    let (downloaded_bytes, actual_sha256) = match download_and_verify_zip(
        &primary_url,
        fallback_url.as_ref(),
        host_policy,
        temp_guard.path(),
        version,
        tool_id,
        &saved.never_install_hashes,
        cancel_flag,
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
            });
            let scan_path = temp_guard.path().to_path_buf();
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

    if is_cancelled(cancel_flag) {
        return InstallPipelineOutcome::Cancelled;
    }

    on_progress(InstallProgressEvent {
        mod_id: tool_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
    });

    let tools_root_owned = tools_root.to_path_buf();
    let state_dir_owned = state_dir.to_path_buf();
    let tool_id_owned = tool_id.to_string();
    let version_str = version.version.clone();
    let start_file_owned = version.start_file.clone();
    let zip_path_owned = temp_guard.path().to_path_buf();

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
    cancel_flag: Option<&AtomicBool>,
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
    if is_cancelled(cancel_flag) {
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

    if let Err(reason) = ensure_not_reparse_point(overlays_root) {
        return InstallPipelineOutcome::Failed(reason);
    }
    if let Err(error) = fs::create_dir_all(overlays_root) {
        return InstallPipelineOutcome::Failed(format!(
            "Could not create Overlays folder: {error}"
        ));
    }
    if let Err(reason) = ensure_not_reparse_point(overlays_root) {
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
                let excluder = Arc::clone(&defender_excluder);
                let res = match tokio::task::spawn_blocking(move || excluder(&target_dir)).await {
                    Ok(outcome) => outcome,
                    Err(_) => DefenderExclusionResult::Failed {
                        reason: "Could not start the Windows Defender exclusion step.".to_string(),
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
                    DefenderExclusionResult::Failed { reason } => {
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

    let nonce = next_nonce();
    let temp_path = overlays_root.join(format!(".{overlay_id}.download-{nonce}.tmp"));
    let temp_guard = TempFileGuard::new(temp_path);

    let (downloaded_bytes, actual_sha256) = match download_and_verify_zip(
        &primary_url,
        fallback_url.as_ref(),
        host_policy,
        temp_guard.path(),
        version,
        overlay_id,
        &saved.never_install_hashes,
        cancel_flag,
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
            });
            let scan_path = temp_guard.path().to_path_buf();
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

    if is_cancelled(cancel_flag) {
        return InstallPipelineOutcome::Cancelled;
    }
    if (was_enabled || enable_after) && is_game_running() {
        return InstallPipelineOutcome::GameRunning;
    }

    on_progress(InstallProgressEvent {
        mod_id: overlay_id.to_string(),
        stage: InstallStage::Installing,
        percent: 100,
    });

    let overlays_root_owned = overlays_root.to_path_buf();
    let game_folder_owned = game_folder.to_path_buf();
    let state_dir_owned = state_dir.to_path_buf();
    let overlay_id_owned = overlay_id.to_string();
    let version_str = version.version.clone();
    let start_file_owned = version.start_file.clone();
    let zip_path_owned = temp_guard.path().to_path_buf();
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
