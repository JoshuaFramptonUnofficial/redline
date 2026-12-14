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
use super::defender::DEFENDER_THREAT_MESSAGE;
use super::defender::DEFENDER_UNAVAILABLE_NOTICE;
use super::defender::DefenderOutcome;
use super::scanner::ensure_not_reparse_point;
use super::scanner::mods_dir_for;
use super::scanner::read_manifest_from_archive;
use super::scanner::scan_mods_dir;

/// Hard upper limit on any single `.wotwmod` download (2 GiB).
pub const MAX_DOWNLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;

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
pub const NO_GAME_BUILD_MESSAGE: &str = "Set up your game folder before installing mods.";

const MAX_REDIRECTS: usize = 5;
const PROGRESS_MIN_INTERVAL: Duration = Duration::from_millis(120);
const FUTURE_CLOCK_SKEW_SECS: i64 = 24 * 60 * 60;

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
    Failed(String),
}

/// Type alias for an injectable Defender scanner function.
pub type DefenderScannerFn = Arc<dyn Fn(&Path) -> DefenderOutcome + Send + Sync>;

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

fn validate_url_with_policy(
    raw: &str,
    allow_github_fallback: bool,
    policy: HostPolicy,
) -> Result<url::Url, String> {
    match policy {
        HostPolicy::Strict => validate_download_url(raw, allow_github_fallback),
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
    let Some(generated_secs) = parse_rfc3339_unix_secs(generated_at) else {
        return false;
    };
    let Ok(now_i64) = i64::try_from(now_unix_secs) else {
        return false;
    };
    if generated_secs < 0 {
        return false;
    }
    let delta = now_i64.saturating_sub(generated_secs);
    if delta < -FUTURE_CLOCK_SKEW_SECS {
        return false;
    }
    if delta < 0 {
        return true;
    }
    (delta as u64) <= MAX_CATALOGUE_AGE_SECS
}

/// Current wall-clock time in whole seconds since Unix epoch.
pub fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn parse_rfc3339_unix_secs(input: &str) -> Option<i64> {
    let bytes = input.trim().as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }

    let year = parse_digits(&bytes[0..4])? as i64;
    let month = parse_digits(&bytes[5..7])?;
    let day = parse_digits(&bytes[8..10])?;
    let hour = parse_digits(&bytes[11..13])? as i64;
    let minute = parse_digits(&bytes[14..16])? as i64;
    let second = parse_digits(&bytes[17..19])? as i64;

    if !(1..=12).contains(&month) {
        return None;
    }
    if day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None;
    }
    let clamped_second = second.min(59);

    let mut pos = 19;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }

    if pos >= bytes.len() {
        return None;
    }

    let offset_secs: i64 = match bytes[pos] {
        b'Z' | b'z' => {
            if pos + 1 != bytes.len() {
                return None;
            }
            0
        }
        b'+' | b'-' => {
            if pos + 6 != bytes.len() || bytes[pos + 3] != b':' {
                return None;
            }
            let sign: i64 = if bytes[pos] == b'+' { 1 } else { -1 };
            let off_h = parse_digits(&bytes[pos + 1..pos + 3])? as i64;
            let off_m = parse_digits(&bytes[pos + 4..pos + 6])? as i64;
            if off_h > 23 || off_m > 59 {
                return None;
            }
            sign * (off_h * 3600 + off_m * 60)
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + clamped_second - offset_secs)
}

fn parse_digits(slice: &[u8]) -> Option<u32> {
    let mut value = 0u32;
    for &byte in slice {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(u32::from(byte - b'0'))?;
    }
    Some(value)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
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
    mut on_progress: F,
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

    // Step 5: atomic swap-in (never unzip, never switch on).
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

    let mut updated_state = state::load_state(state_dir);
    if scanned {
        updated_state.scanned_mods.insert(
            listing.id.clone(),
            ScannedModRecord {
                sha256: actual_sha256,
                size_bytes: final_size,
                modified_secs: final_modified_secs,
            },
        );
    } else {
        updated_state.scanned_mods.remove(&listing.id);
    }
    let _ = state::save_state(state_dir, &updated_state);

    InstallPipelineOutcome::Installed {
        scanned,
        defender_notice,
    }
}

fn restore_moved_aside(moved: &[(PathBuf, PathBuf, bool)]) {
    for (original, aside, _) in moved.iter().rev() {
        let _ = fs::rename(aside, original);
    }
}
