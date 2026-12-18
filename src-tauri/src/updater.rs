//! Signed self-update check, verified installer download, and restart handoff
//! (FIRST-BUILD-SPEC F11 & F13).
//!
//! All network access, Ed25519 signature verification, SHA-256 verification, and
//! installer execution stay strictly inside Rust. The interface never passes a
//! URL or local path and never holds any updater plugin permission.

use std::fs;
use std::io::BufWriter;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::alphabet;
use base64::engine::DecodePaddingMode;
use base64::engine::GeneralPurpose;
use base64::engine::GeneralPurposeConfig;
use ed25519_dalek::Signature;
use ed25519_dalek::VerifyingKey;
use serde::Deserialize;
use serde::Serialize;
use serde_json::value::RawValue;
use sha2::Digest as _;
use sha2::Sha256;

use crate::logging::LAUNCHER_VERSION;
use crate::mods::cache::is_lower_sha256_hex;
use crate::mods::cache::sha256_file_lower;
use crate::mods::installer::GITHUB_ASSET_HOSTS;
use crate::mods::installer::GITHUB_HOST;
use crate::mods::installer::GITHUB_PATH_PREFIX;
use crate::mods::installer::PRIMARY_HOST;
use crate::mods::scanner::ensure_not_reparse_point;
use crate::mods::tools::resolve_local_app_data_dir;

/// Default HTTPS endpoint for the signed Redline launcher update manifest.
pub const DEFAULT_UPDATER_MANIFEST_URL: &str =
    "https://files.wotwmods.download/updater/latest.json";

/// Optional environment override for the base64-encoded 32-byte Ed25519 updater key
/// (developer builds only).
pub const UPDATER_PUBLIC_KEY_ENV: &str = "REDLINE_UPDATER_PUBLIC_KEY";

/// Optional environment override for the updater manifest URL (dev/test only).
pub const UPDATER_MANIFEST_URL_ENV: &str = "REDLINE_UPDATER_URL";

/// The closed-beta offline Ed25519 updater verifying key (key id `updater-beta-1`), base64 of
/// the 32 raw bytes. It is public: it can only verify. A release build trusts this key and
/// nothing else (the environment override above exists in developer builds only).
///
/// Replacing it means shipping a new launcher build with the new key. A launcher that carries
/// the old key will not accept an update signed with the new one, so players on the old build
/// must reinstall.
///
/// Unit tests see `None` here (see [`embedded_updater_key_b64`]) so no test reaches the real
/// update server.
const EMBEDDED_UPDATER_PUBLIC_KEY_B64: Option<&str> =
    Some("OXK6ZO4TTsqy090C+UNKTcFQZU6iKt8iEhdF7QKoMY8=");

/// The embedded key as the running code sees it: [`EMBEDDED_UPDATER_PUBLIC_KEY_B64`], except in
/// unit tests, where it is `None` so the "no key configured" path can be tested offline.
fn embedded_updater_key_b64() -> Option<&'static str> {
    #[cfg(test)]
    {
        None
    }
    #[cfg(not(test))]
    {
        EMBEDDED_UPDATER_PUBLIC_KEY_B64
    }
}

/// Event emitted while the launcher installer downloads: `{ percent }` (0 to 100).
pub const UPDATE_PROGRESS_EVENT: &str = "redline://update-progress";

/// Event emitted once a verified installer is on disk and waits for a restart. The payload
/// is the `available` form of [`LauncherUpdateStatus`] with `downloaded: true`.
pub const UPDATE_READY_EVENT: &str = "redline://update-ready";

/// Maximum manifest download size (256 KiB).
pub const MAX_UPDATE_MANIFEST_BYTES: u64 = 256 * 1024;

/// Maximum installer binary download size (512 MiB).
pub const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;

const MAX_REDIRECTS: usize = 5;

const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::RequireCanonical),
);

/// Policy controlling which hosts updater requests may reach.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdaterHostPolicy {
    Strict,
    #[cfg(test)]
    LoopbackOnly,
}

/// Signed manifest payload describing the latest Redline release.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    pub version: String,
    pub notes: String,
    pub pub_date: String,
    pub url: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub required: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignedUpdateManifest<'a> {
    #[serde(borrow)]
    payload: &'a RawValue,
    signature: String,
}

/// Safe metadata returned to the interface (never exposes raw URLs or paths, F13).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
    pub pub_date: String,
    pub size_bytes: u64,
    pub required: bool,
}

impl From<&UpdateManifest> for UpdateInfo {
    fn from(manifest: &UpdateManifest) -> Self {
        Self {
            version: manifest.version.clone(),
            notes: manifest.notes.clone(),
            pub_date: manifest.pub_date.clone(),
            size_bytes: manifest.size_bytes,
            required: manifest.required,
        }
    }
}

/// Result of checking for a Redline launcher update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum UpdateCheckResult {
    UpToDate {
        current_version: String,
    },
    Available {
        current_version: String,
        update: UpdateInfo,
    },
    Unavailable {
        reason: String,
    },
}

/// Result of downloading and verifying a Redline launcher installer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DownloadUpdateResult {
    Ready {
        version: String,
        required: bool,
    },
    /// No update has been found by a check, so there is nothing to download.
    #[serde(rename = "unavailable")]
    NoUpdateAvailable,
    Failed {
        reason: String,
    },
}

/// Payload of [`UPDATE_PROGRESS_EVENT`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct UpdateProgressEvent {
    pub percent: u8,
}

/// What the interface is told after a check: only plain facts about the release, never
/// a URL or a path (F13).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "state",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LauncherUpdateStatus {
    UpToDate,
    Unavailable {
        reason: String,
    },
    Available {
        version: String,
        notes: String,
        required: bool,
        /// `true` once the verified installer for this version is already on disk.
        downloaded: bool,
    },
}

impl LauncherUpdateStatus {
    /// Maps a check result to the interface's shape. `downloaded_version` is the version
    /// of the installer already downloaded and verified in this session, if any.
    pub fn from_check(result: &UpdateCheckResult, downloaded_version: Option<&str>) -> Self {
        match result {
            UpdateCheckResult::UpToDate { .. } => Self::UpToDate,
            UpdateCheckResult::Unavailable { reason } => Self::Unavailable {
                reason: reason.clone(),
            },
            UpdateCheckResult::Available { update, .. } => Self::Available {
                version: update.version.clone(),
                notes: update.notes.clone(),
                required: update.required,
                downloaded: downloaded_version == Some(update.version.as_str()),
            },
        }
    }
}

#[derive(Debug, Clone)]
struct DownloadedInstaller {
    version: String,
    path: PathBuf,
    sha256: String,
    required: bool,
}

#[derive(Default)]
struct UpdaterState {
    latest_manifest: Option<UpdateManifest>,
    downloaded: Option<DownloadedInstaller>,
}

/// Managed Tauri state holding verified update metadata and the verified
/// downloaded installer path strictly in Rust memory (F13).
#[derive(Default)]
pub struct UpdaterRuntime {
    inner: Mutex<UpdaterState>,
}

impl UpdaterRuntime {
    fn set_latest_manifest(&self, manifest: Option<UpdateManifest>) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Updater state lock failed.".to_string())?;
        guard.latest_manifest = manifest;
        Ok(())
    }

    fn get_latest_manifest(&self) -> Result<Option<UpdateManifest>, String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "Updater state lock failed.".to_string())?;
        Ok(guard.latest_manifest.clone())
    }

    fn set_downloaded(&self, installer: DownloadedInstaller) -> Result<(), String> {
        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "Updater state lock failed.".to_string())?;
        guard.downloaded = Some(installer);
        Ok(())
    }

    fn get_downloaded(&self) -> Result<Option<DownloadedInstaller>, String> {
        let guard = self
            .inner
            .lock()
            .map_err(|_| "Updater state lock failed.".to_string())?;
        Ok(guard.downloaded.clone())
    }

    /// Version and `required` flag of the verified installer already downloaded, if any.
    pub fn downloaded_info(&self) -> Result<Option<(String, bool)>, String> {
        Ok(self
            .get_downloaded()?
            .map(|installer| (installer.version, installer.required)))
    }
}

/// Parsed semver key for deterministic version ordering.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemverKey {
    major: u64,
    minor: u64,
    patch: u64,
    is_stable: bool,
    prerelease: String,
}

/// Parses `MAJOR.MINOR.PATCH` (with optional leading `v`, optional `-prerelease`,
/// and optional `+build` metadata).
pub fn parse_semver(raw: &str) -> Option<SemverKey> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = stripped.split('+').next().unwrap_or(stripped);
    let (core, pre) = match without_build.split_once('-') {
        Some((core, pre)) => {
            if pre.is_empty() {
                return None;
            }
            (core, Some(pre))
        }
        None => (without_build, None),
    };

    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }

    Some(SemverKey {
        major,
        minor,
        patch,
        is_stable: pre.is_none(),
        prerelease: pre.unwrap_or_default().to_string(),
    })
}

/// Returns `true` iff `candidate` is strictly newer than `current` by semver.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    let Some(cur) = parse_semver(current) else {
        return false;
    };
    let Some(cand) = parse_semver(candidate) else {
        return false;
    };
    cand > cur
}

fn is_safe_version_filename_token(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && !version.contains("..")
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Validates that an updater manifest or installer URL uses HTTPS with no
/// credentials or custom port, hosted on `files.wotwmods.download` or
/// `github.com/JoshuaFramptonUnofficial/` (plus approved GitHub Release asset hosts).
pub fn validate_updater_url(raw: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw).map_err(|_| "Update address is not valid.".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Update address must use HTTPS.".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Update address must not include credentials.".to_string());
    }
    if parsed.port().is_some() {
        return Err("Update address must not use a custom port.".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("Update address is missing a host.".to_string());
    };

    if host.eq_ignore_ascii_case(PRIMARY_HOST) {
        return Ok(parsed);
    }
    if host.eq_ignore_ascii_case(GITHUB_HOST) && parsed.path().starts_with(GITHUB_PATH_PREFIX) {
        return Ok(parsed);
    }
    if GITHUB_ASSET_HOSTS
        .iter()
        .any(|allowed| host.eq_ignore_ascii_case(allowed))
    {
        return Ok(parsed);
    }

    Err("Update host is not approved.".to_string())
}

fn validate_updater_url_with_policy(
    raw: &str,
    policy: UpdaterHostPolicy,
) -> Result<url::Url, String> {
    match policy {
        UpdaterHostPolicy::Strict => validate_updater_url(raw),
        #[cfg(test)]
        UpdaterHostPolicy::LoopbackOnly => {
            let parsed =
                url::Url::parse(raw).map_err(|_| "Update address is not valid.".to_string())?;
            if parsed.scheme() != "http" || parsed.host_str() != Some("127.0.0.1") {
                return Err("Test updater URL must use http://127.0.0.1.".to_string());
            }
            Ok(parsed)
        }
    }
}

/// Verifies the Ed25519 signature over the raw manifest payload and validates
/// every field of the resulting [`UpdateManifest`].
pub fn verify_signed_update_manifest(
    bytes: &[u8],
    public_key: &[u8; 32],
    policy: UpdaterHostPolicy,
) -> Result<UpdateManifest, String> {
    if bytes.len() as u64 > MAX_UPDATE_MANIFEST_BYTES {
        return Err("Update manifest exceeds size limit.".to_string());
    }
    let envelope: SignedUpdateManifest<'_> = serde_json::from_slice(bytes)
        .map_err(|error| format!("Update manifest could not be parsed: {error}"))?;

    let sig_bytes = BASE64
        .decode(&envelope.signature)
        .map_err(|_| "Update manifest signature is not valid base64.".to_string())?;
    if sig_bytes.len() != 64 {
        return Err("Update manifest signature has an invalid length.".to_string());
    }
    let verifying_key = VerifyingKey::from_bytes(public_key)
        .map_err(|_| "Updater public key is invalid.".to_string())?;
    let signature = Signature::from_slice(&sig_bytes)
        .map_err(|_| "Update manifest signature could not be decoded.".to_string())?;

    if verifying_key
        .verify_strict(envelope.payload.get().as_bytes(), &signature)
        .is_err()
    {
        return Err("Update manifest signature verification failed.".to_string());
    }

    let mut manifest: UpdateManifest = serde_json::from_str(envelope.payload.get())
        .map_err(|error| format!("Update manifest payload is malformed: {error}"))?;

    if parse_semver(&manifest.version).is_none()
        || !is_safe_version_filename_token(&manifest.version)
    {
        return Err("Update manifest contains an invalid version.".to_string());
    }
    manifest.sha256 = manifest.sha256.to_ascii_lowercase();
    if !is_lower_sha256_hex(&manifest.sha256) {
        return Err("Update manifest contains an invalid SHA-256 digest.".to_string());
    }
    if manifest.size_bytes == 0 || manifest.size_bytes > MAX_INSTALLER_BYTES {
        return Err("Update manifest contains an out-of-range installer size.".to_string());
    }
    let _ = validate_updater_url_with_policy(&manifest.url, policy)?;

    // Support both explicit `required: true` and `[REQUIRED]` prefix in release notes (PLAN-11 D3).
    if manifest
        .notes
        .trim_start()
        .to_ascii_uppercase()
        .starts_with("[REQUIRED]")
    {
        manifest.required = true;
    }

    Ok(manifest)
}

fn resolve_updater_public_key() -> Option<[u8; 32]> {
    // The environment override is for developer builds only, so a release build trusts
    // nothing but the key compiled into it.
    #[cfg(dev)]
    let from_env = std::env::var(UPDATER_PUBLIC_KEY_ENV)
        .ok()
        .filter(|value| !value.trim().is_empty());
    #[cfg(not(dev))]
    let from_env: Option<String> = None;
    pick_updater_public_key(from_env, embedded_updater_key_b64())
}

/// Chooses the override when there is one (developer builds), otherwise the embedded key, and
/// decodes it. A release build always calls this with `from_env == None`.
fn pick_updater_public_key(from_env: Option<String>, embedded: Option<&str>) -> Option<[u8; 32]> {
    let raw = from_env.or_else(|| embedded.map(str::to_string))?;
    let decoded = BASE64.decode(raw.trim()).ok()?;
    let key: [u8; 32] = decoded.try_into().ok()?;
    // Reject all-zero placeholder keys.
    if key.iter().all(|&b| b == 0) {
        return None;
    }
    Some(key)
}

fn resolve_updater_manifest_url() -> String {
    #[cfg(dev)]
    if let Ok(custom) = std::env::var(UPDATER_MANIFEST_URL_ENV)
        && !custom.trim().is_empty()
    {
        return custom.trim().to_string();
    }
    DEFAULT_UPDATER_MANIFEST_URL.to_string()
}

fn resolve_updates_dir() -> Result<PathBuf, String> {
    Ok(resolve_local_app_data_dir()?
        .join("Redline")
        .join("Updates"))
}

fn build_updater_http_client(policy: UpdaterHostPolicy) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("Too many redirects.");
        }
        match validate_updater_url_with_policy(attempt.url().as_str(), policy) {
            Ok(_) => attempt.follow(),
            Err(reason) => attempt.error(reason),
        }
    });

    reqwest::Client::builder()
        .redirect(redirect_policy)
        .connect_timeout(Duration::from_secs(15))
        // A stalled connection fails after 60 s without data, but a slow download that keeps progressing is allowed to finish.
        .read_timeout(Duration::from_secs(60))
        .user_agent(format!("Redline/{LAUNCHER_VERSION}"))
        .build()
        .map_err(|error| format!("Could not start update checker: {error}"))
}

/// Checks for a newer signed Redline launcher update using the configured
/// endpoint and Ed25519 key. Gracefully returns [`UpdateCheckResult::Unavailable`]
/// when offline or when no updater key is configured in this build.
pub async fn check_launcher_update(runtime: &UpdaterRuntime) -> UpdateCheckResult {
    let Some(public_key) = resolve_updater_public_key() else {
        return UpdateCheckResult::Unavailable {
            reason: "Automatic launcher updates are not configured in this build.".to_string(),
        };
    };
    let manifest_url = resolve_updater_manifest_url();
    check_launcher_update_with_config(
        runtime,
        &manifest_url,
        &public_key,
        LAUNCHER_VERSION,
        UpdaterHostPolicy::Strict,
    )
    .await
}

/// Testable update check accepting explicit URL, verifying key, current version, and host policy.
pub async fn check_launcher_update_with_config(
    runtime: &UpdaterRuntime,
    manifest_url: &str,
    public_key: &[u8; 32],
    current_version: &str,
    policy: UpdaterHostPolicy,
) -> UpdateCheckResult {
    let validated_url = match validate_updater_url_with_policy(manifest_url, policy) {
        Ok(url) => url,
        Err(reason) => return UpdateCheckResult::Unavailable { reason },
    };

    let client = match build_updater_http_client(policy) {
        Ok(client) => client,
        Err(reason) => return UpdateCheckResult::Unavailable { reason },
    };

    let response = match client.get(validated_url.as_str()).send().await {
        Ok(resp) => resp,
        Err(_) => {
            return UpdateCheckResult::Unavailable {
                reason: "Could not reach the update server right now.".to_string(),
            };
        }
    };

    if !response.status().is_success() {
        return UpdateCheckResult::Unavailable {
            reason: format!(
                "Update server returned HTTP {}.",
                response.status().as_u16()
            ),
        };
    }

    if let Some(len) = response.content_length()
        && len > MAX_UPDATE_MANIFEST_BYTES
    {
        return UpdateCheckResult::Unavailable {
            reason: "Update manifest was larger than expected.".to_string(),
        };
    }

    let bytes = match response.bytes().await {
        Ok(b) => b,
        Err(_) => {
            return UpdateCheckResult::Unavailable {
                reason: "Could not read update manifest.".to_string(),
            };
        }
    };

    let manifest = match verify_signed_update_manifest(&bytes, public_key, policy) {
        Ok(manifest) => manifest,
        Err(reason) => return UpdateCheckResult::Unavailable { reason },
    };

    if is_newer_version(current_version, &manifest.version) {
        let info = UpdateInfo::from(&manifest);
        let _ = runtime.set_latest_manifest(Some(manifest));
        UpdateCheckResult::Available {
            current_version: current_version.to_string(),
            update: info,
        }
    } else {
        let _ = runtime.set_latest_manifest(None);
        UpdateCheckResult::UpToDate {
            current_version: current_version.to_string(),
        }
    }
}

/// Checks for an update and maps the result to what the interface is told (see
/// [`LauncherUpdateStatus`]). Never fails: any problem is `Unavailable`.
pub async fn check_launcher_update_status(runtime: &UpdaterRuntime) -> LauncherUpdateStatus {
    let result = check_launcher_update(runtime).await;
    let downloaded = runtime.downloaded_info().ok().flatten();
    LauncherUpdateStatus::from_check(&result, downloaded.as_ref().map(|(v, _)| v.as_str()))
}

/// Downloads and SHA-256-verifies the latest checked launcher installer into
/// `%LOCALAPPDATA%\Redline\Updates\redline-setup-<version>.exe`, reporting whole
/// percent steps (0 to 100) to `on_progress`.
pub async fn download_launcher_update<F>(
    runtime: &UpdaterRuntime,
    on_progress: F,
) -> DownloadUpdateResult
where
    F: FnMut(u8),
{
    let updates_dir = match resolve_updates_dir() {
        Ok(dir) => dir,
        Err(reason) => return DownloadUpdateResult::Failed { reason },
    };
    download_launcher_update_with_progress(
        runtime,
        &updates_dir,
        UpdaterHostPolicy::Strict,
        on_progress,
    )
    .await
}

/// Testable installer download against an explicit directory and host policy.
pub async fn download_launcher_update_into_dir(
    runtime: &UpdaterRuntime,
    updates_dir: &Path,
    policy: UpdaterHostPolicy,
) -> DownloadUpdateResult {
    download_launcher_update_with_progress(runtime, updates_dir, policy, |_| {}).await
}

/// Installer download with a progress callback (whole percent, 0 to 100).
pub async fn download_launcher_update_with_progress<F>(
    runtime: &UpdaterRuntime,
    updates_dir: &Path,
    policy: UpdaterHostPolicy,
    mut on_progress: F,
) -> DownloadUpdateResult
where
    F: FnMut(u8),
{
    let manifest = match runtime.get_latest_manifest() {
        Ok(Some(manifest)) => manifest,
        Ok(None) => return DownloadUpdateResult::NoUpdateAvailable,
        Err(reason) => return DownloadUpdateResult::Failed { reason },
    };

    let url = match validate_updater_url_with_policy(&manifest.url, policy) {
        Ok(url) => url,
        Err(reason) => return DownloadUpdateResult::Failed { reason },
    };

    if let Err(reason) = ensure_not_reparse_point(updates_dir) {
        return DownloadUpdateResult::Failed { reason };
    }
    if let Err(error) = fs::create_dir_all(updates_dir) {
        return DownloadUpdateResult::Failed {
            reason: format!("Could not create Updates folder: {error}"),
        };
    }
    if let Err(reason) = ensure_not_reparse_point(updates_dir) {
        return DownloadUpdateResult::Failed { reason };
    }

    let final_path = updates_dir.join(format!("redline-setup-{}.exe", manifest.version));
    let temp_path = updates_dir.join(format!(".redline-setup-{}.tmp", manifest.version));

    // Fast path: already downloaded and verified on disk.
    if final_path.is_file()
        && let Ok(existing_hash) = sha256_file_lower(&final_path)
        && existing_hash.eq_ignore_ascii_case(&manifest.sha256)
    {
        let _ = runtime.set_downloaded(DownloadedInstaller {
            version: manifest.version.clone(),
            path: final_path,
            sha256: manifest.sha256.clone(),
            required: manifest.required,
        });
        on_progress(100);
        return DownloadUpdateResult::Ready {
            version: manifest.version,
            required: manifest.required,
        };
    }

    let client = match build_updater_http_client(policy) {
        Ok(client) => client,
        Err(reason) => return DownloadUpdateResult::Failed { reason },
    };

    let mut response = match client.get(url.as_str()).send().await {
        Ok(resp) => resp,
        Err(error) => {
            return DownloadUpdateResult::Failed {
                reason: format!("Could not download the update: {error}"),
            };
        }
    };

    if !response.status().is_success() {
        return DownloadUpdateResult::Failed {
            reason: format!(
                "Update download returned HTTP {}.",
                response.status().as_u16()
            ),
        };
    }

    if let Some(len) = response.content_length()
        && (len > MAX_INSTALLER_BYTES || len != manifest.size_bytes)
    {
        return DownloadUpdateResult::Failed {
            reason: "The update file did not match its signed size.".to_string(),
        };
    }

    let file = match fs::File::create(&temp_path) {
        Ok(file) => file,
        Err(error) => {
            return DownloadUpdateResult::Failed {
                reason: format!("Could not create update temp file: {error}"),
            };
        }
    };
    let mut writer = BufWriter::with_capacity(64 * 1024, file);
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_percent: u8 = 0;
    on_progress(0);

    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                downloaded = match downloaded.checked_add(chunk.len() as u64) {
                    Some(n) if n <= manifest.size_bytes && n <= MAX_INSTALLER_BYTES => n,
                    _ => {
                        let _ = fs::remove_file(&temp_path);
                        return DownloadUpdateResult::Failed {
                            reason: "The update file did not match its signed size.".to_string(),
                        };
                    }
                };
                if let Err(error) = writer.write_all(&chunk) {
                    let _ = fs::remove_file(&temp_path);
                    return DownloadUpdateResult::Failed {
                        reason: format!("Could not write update file: {error}"),
                    };
                }
                hasher.update(&chunk);
                let percent = ((downloaded * 100) / manifest.size_bytes.max(1)).min(100) as u8;
                if percent != last_percent {
                    last_percent = percent;
                    on_progress(percent);
                }
            }
            Ok(None) => break,
            Err(error) => {
                let _ = fs::remove_file(&temp_path);
                return DownloadUpdateResult::Failed {
                    reason: format!("Update download was interrupted: {error}"),
                };
            }
        }
    }

    if downloaded != manifest.size_bytes {
        let _ = fs::remove_file(&temp_path);
        return DownloadUpdateResult::Failed {
            reason: "The update file did not match its signed size.".to_string(),
        };
    }

    if let Err(error) = writer
        .flush()
        .and_then(|()| writer.into_inner().map_err(|e| e.into_error()))
        .and_then(|f| f.sync_all())
    {
        let _ = fs::remove_file(&temp_path);
        return DownloadUpdateResult::Failed {
            reason: format!("Could not finish writing update file: {error}"),
        };
    }

    let digest = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut actual_sha256 = String::with_capacity(64);
    for byte in digest {
        actual_sha256.push(HEX[(byte >> 4) as usize] as char);
        actual_sha256.push(HEX[(byte & 0x0f) as usize] as char);
    }

    if !actual_sha256.eq_ignore_ascii_case(&manifest.sha256) {
        let _ = fs::remove_file(&temp_path);
        return DownloadUpdateResult::Failed {
            reason: "The downloaded update did not match its signed checksum.".to_string(),
        };
    }

    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return DownloadUpdateResult::Failed {
            reason: format!("Could not save the downloaded update: {error}"),
        };
    }

    if let Err(reason) = runtime.set_downloaded(DownloadedInstaller {
        version: manifest.version.clone(),
        path: final_path,
        sha256: manifest.sha256.clone(),
        required: manifest.required,
    }) {
        return DownloadUpdateResult::Failed { reason };
    }

    DownloadUpdateResult::Ready {
        version: manifest.version,
        required: manifest.required,
    }
}

/// Re-verifies the downloaded installer stored in [`UpdaterRuntime`] (never
/// taking a path from the interface) and launches it. Returns the installer
/// version on success so the caller can exit the app cleanly.
pub fn launch_verified_update_installer(runtime: &UpdaterRuntime) -> Result<String, String> {
    let installer = runtime
        .get_downloaded()?
        .ok_or_else(|| "No verified update has been downloaded yet.".to_string())?;

    ensure_not_reparse_point(&installer.path)?;
    let actual_sha = sha256_file_lower(&installer.path)?;
    if !actual_sha.eq_ignore_ascii_case(&installer.sha256) {
        return Err("The downloaded update changed on disk and was not started.".to_string());
    }

    #[cfg(windows)]
    {
        crate::mods::tools::shell_open_file(&installer.path, installer.path.parent())?;
        Ok(installer.version)
    }
    #[cfg(not(windows))]
    {
        Err("Installing updates on restart is only supported on Windows.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::Signer as _;
    use ed25519_dalek::SigningKey;
    use std::io::Read as _;
    use std::net::TcpListener;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;
    use std::thread;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path =
                std::env::temp_dir().join(format!("redline-updater-test-{label}-{pid}-{id}"));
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

    fn sign_manifest(signing_key: &SigningKey, manifest: &UpdateManifest) -> Vec<u8> {
        let payload = serde_json::to_string(manifest).expect("serialize payload");
        let sig = signing_key.sign(payload.as_bytes());
        let sig_b64 = BASE64.encode(sig.to_bytes());
        format!(r#"{{"payload":{payload},"signature":"{sig_b64}"}}"#).into_bytes()
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut out = String::with_capacity(64);
        for b in digest {
            out.push_str(&format!("{b:02x}"));
        }
        out
    }

    #[test]
    fn semver_comparison_handles_major_minor_patch_v_prefix_and_prerelease() {
        assert!(is_newer_version("0.1.0", "0.1.1"));
        assert!(is_newer_version("0.1.0", "0.2.0"));
        assert!(is_newer_version("0.1.0", "v1.0.0"));
        assert!(is_newer_version("1.0.0-beta.1", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
        assert!(!is_newer_version("0.1.0", "not-semver"));
    }

    #[test]
    fn updater_url_allowlist_accepts_approved_hosts_and_rejects_others() {
        assert!(
            validate_updater_url("https://files.wotwmods.download/updater/latest.json").is_ok()
        );
        assert!(
            validate_updater_url(
                "https://github.com/JoshuaFramptonUnofficial/redline/releases/download/v0.2.0/redline-setup.exe"
            )
            .is_ok()
        );
        assert!(
            validate_updater_url("http://files.wotwmods.download/updater/latest.json").is_err()
        );
        assert!(
            validate_updater_url("https://files.wotwmods.download:8443/updater/latest.json")
                .is_err()
        );
        assert!(
            validate_updater_url("https://user:pass@files.wotwmods.download/updater/latest.json")
                .is_err()
        );
        assert!(validate_updater_url("https://evil.example/redline-setup.exe").is_err());
        assert!(
            validate_updater_url("https://github.com/other-user/repo/releases/download/v1/a.exe")
                .is_err()
        );
    }

    #[test]
    fn signed_manifest_verification_checks_signature_and_required_flag() {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let wrong = SigningKey::from_bytes(&[8u8; 32]);
        let pub_key = signing.verifying_key().to_bytes();

        let manifest = UpdateManifest {
            version: "0.2.0".to_string(),
            notes: "[REQUIRED] Critical security fix.".to_string(),
            pub_date: "2026-12-15T00:00:00Z".to_string(),
            url: "https://files.wotwmods.download/updater/redline-0.2.0.exe".to_string(),
            sha256: "a".repeat(64),
            size_bytes: 1_024,
            required: false,
        };
        let signed = sign_manifest(&signing, &manifest);

        let verified = verify_signed_update_manifest(&signed, &pub_key, UpdaterHostPolicy::Strict)
            .expect("valid signature");
        assert_eq!(verified.version, "0.2.0");
        assert!(
            verified.required,
            "[REQUIRED] prefix in notes must set required = true"
        );

        // Tampered payload rejected.
        let tampered = String::from_utf8(signed)
            .expect("utf8")
            .replace("0.2.0", "0.2.1");
        assert!(
            verify_signed_update_manifest(tampered.as_bytes(), &pub_key, UpdaterHostPolicy::Strict)
                .is_err()
        );

        // Wrong key rejected.
        let wrong_signed = sign_manifest(&wrong, &manifest);
        assert!(
            verify_signed_update_manifest(&wrong_signed, &pub_key, UpdaterHostPolicy::Strict)
                .is_err()
        );
    }

    #[test]
    fn check_and_download_verified_update_over_loopback() {
        let dir = TempDir::new("loopback-download");
        let signing = SigningKey::from_bytes(&[9u8; 32]);
        let pub_key = signing.verifying_key().to_bytes();
        let installer_bytes = b"fake-redline-installer-binary-payload-0123456789".to_vec();
        let installer_sha = sha256_hex(&installer_bytes);

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let base_url = format!("http://{addr}");

        let manifest = UpdateManifest {
            version: "0.2.0".to_string(),
            notes: "Bug fixes and improvements.".to_string(),
            pub_date: "2026-12-15T08:00:00Z".to_string(),
            url: format!("{base_url}/setup.exe"),
            sha256: installer_sha.clone(),
            size_bytes: installer_bytes.len() as u64,
            required: true,
        };
        let signed_manifest = sign_manifest(&signing, &manifest);
        let installer_clone = installer_bytes.clone();

        let server = thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut req_buf = [0u8; 2048];
                let n = stream.read(&mut req_buf).unwrap_or(0);
                let req_str = String::from_utf8_lossy(&req_buf[..n]);
                let path = req_str
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/");
                let body = if path == "/latest.json" {
                    &signed_manifest
                } else {
                    &installer_clone
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(body);
                let _ = stream.flush();
            }
        });

        let runtime = UpdaterRuntime::default();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");

        let check = rt.block_on(check_launcher_update_with_config(
            &runtime,
            &format!("{base_url}/latest.json"),
            &pub_key,
            "0.1.0",
            UpdaterHostPolicy::LoopbackOnly,
        ));
        match check {
            UpdateCheckResult::Available {
                current_version,
                update,
            } => {
                assert_eq!(current_version, "0.1.0");
                assert_eq!(update.version, "0.2.0");
                assert!(update.required);
            }
            other => panic!("expected Available, got {other:?}"),
        }

        let dl = rt.block_on(download_launcher_update_into_dir(
            &runtime,
            dir.path(),
            UpdaterHostPolicy::LoopbackOnly,
        ));
        server.join().expect("server thread");

        assert_eq!(
            dl,
            DownloadUpdateResult::Ready {
                version: "0.2.0".to_string(),
                required: true,
            }
        );
        let saved_installer = dir.path().join("redline-setup-0.2.0.exe");
        assert!(saved_installer.is_file());
        assert_eq!(
            sha256_file_lower(&saved_installer).expect("hash saved"),
            installer_sha
        );
    }

    fn manifest_with_notes(notes: &str, required: bool) -> UpdateManifest {
        UpdateManifest {
            version: "0.2.0".to_string(),
            notes: notes.to_string(),
            pub_date: "2026-12-15T00:00:00Z".to_string(),
            url: "https://files.wotwmods.download/updater/redline-0.2.0.exe".to_string(),
            sha256: "a".repeat(64),
            size_bytes: 1_024,
            required,
        }
    }

    #[test]
    fn required_flag_comes_from_the_signed_field_or_a_leading_required_tag_in_the_notes() {
        let signing = SigningKey::from_bytes(&[5u8; 32]);
        let pub_key = signing.verifying_key().to_bytes();
        let verify = |manifest: &UpdateManifest| {
            verify_signed_update_manifest(
                &sign_manifest(&signing, manifest),
                &pub_key,
                UpdaterHostPolicy::Strict,
            )
            .expect("valid manifest")
            .required
        };

        assert!(!verify(&manifest_with_notes("Bug fixes.", false)));
        assert!(verify(&manifest_with_notes("Bug fixes.", true)));
        assert!(verify(&manifest_with_notes(
            "[REQUIRED] Security fix.",
            false
        )));
        assert!(verify(&manifest_with_notes(
            "  [required] security fix",
            false
        )));
        // A tag that is not at the start of the notes does not force the update.
        assert!(!verify(&manifest_with_notes(
            "Not [REQUIRED] after all.",
            false
        )));
    }

    #[test]
    fn manifest_with_a_bad_version_digest_size_or_host_is_refused() {
        let signing = SigningKey::from_bytes(&[6u8; 32]);
        let pub_key = signing.verifying_key().to_bytes();
        let check = |manifest: UpdateManifest| {
            verify_signed_update_manifest(
                &sign_manifest(&signing, &manifest),
                &pub_key,
                UpdaterHostPolicy::Strict,
            )
        };

        assert!(check(manifest_with_notes("ok", false)).is_ok());

        let mut bad_version = manifest_with_notes("ok", false);
        bad_version.version = "../0.2.0".to_string();
        assert!(check(bad_version).is_err());

        let mut bad_sha = manifest_with_notes("ok", false);
        bad_sha.sha256 = "xyz".to_string();
        assert!(check(bad_sha).is_err());

        let mut zero_size = manifest_with_notes("ok", false);
        zero_size.size_bytes = 0;
        assert!(check(zero_size).is_err());

        let mut bad_host = manifest_with_notes("ok", false);
        bad_host.url = "https://evil.example/redline-setup.exe".to_string();
        assert!(check(bad_host).is_err());
    }

    #[test]
    fn update_status_maps_check_results_without_exposing_urls() {
        let update = UpdateInfo {
            version: "0.2.0".to_string(),
            notes: "What is new".to_string(),
            pub_date: "2026-12-15T00:00:00Z".to_string(),
            size_bytes: 10,
            required: true,
        };
        let available = UpdateCheckResult::Available {
            current_version: "0.1.0".to_string(),
            update,
        };

        let fresh = LauncherUpdateStatus::from_check(&available, None);
        assert_eq!(
            fresh,
            LauncherUpdateStatus::Available {
                version: "0.2.0".to_string(),
                notes: "What is new".to_string(),
                required: true,
                downloaded: false,
            }
        );
        let ready = LauncherUpdateStatus::from_check(&available, Some("0.2.0"));
        assert!(matches!(
            ready,
            LauncherUpdateStatus::Available {
                downloaded: true,
                ..
            }
        ));
        let other_version = LauncherUpdateStatus::from_check(&available, Some("0.1.5"));
        assert!(matches!(
            other_version,
            LauncherUpdateStatus::Available {
                downloaded: false,
                ..
            }
        ));

        let json = serde_json::to_value(&ready).expect("serialize available");
        assert_eq!(json["state"], "available");
        assert_eq!(json["version"], "0.2.0");
        assert_eq!(json["required"], true);
        assert_eq!(json["downloaded"], true);
        assert!(json.get("url").is_none());

        let up_to_date = UpdateCheckResult::UpToDate {
            current_version: "0.2.0".to_string(),
        };
        let json = serde_json::to_value(LauncherUpdateStatus::from_check(&up_to_date, None))
            .expect("serialize up to date");
        assert_eq!(json["state"], "upToDate");

        let unavailable = UpdateCheckResult::Unavailable {
            reason: "offline".to_string(),
        };
        let json = serde_json::to_value(LauncherUpdateStatus::from_check(&unavailable, None))
            .expect("serialize unavailable");
        assert_eq!(json["state"], "unavailable");
        assert_eq!(json["reason"], "offline");
    }

    #[test]
    fn download_results_serialize_with_interface_outcomes() {
        let ready = serde_json::to_value(DownloadUpdateResult::Ready {
            version: "0.2.0".to_string(),
            required: false,
        })
        .expect("serialize ready");
        assert_eq!(ready["outcome"], "ready");
        assert_eq!(ready["version"], "0.2.0");
        let none = serde_json::to_value(DownloadUpdateResult::NoUpdateAvailable)
            .expect("serialize unavailable");
        assert_eq!(none["outcome"], "unavailable");
        let failed = serde_json::to_value(DownloadUpdateResult::Failed {
            reason: "nope".to_string(),
        })
        .expect("serialize failed");
        assert_eq!(failed["outcome"], "failed");
        assert_eq!(failed["reason"], "nope");
    }

    #[test]
    fn release_resolution_yields_the_embedded_updater_key() {
        // A release build has no environment override, so it resolves to the embedded constant.
        let key = pick_updater_public_key(None, EMBEDDED_UPDATER_PUBLIC_KEY_B64)
            .expect("the closed-beta updater key is embedded");
        assert_eq!(
            BASE64.encode(key).as_str(),
            "OXK6ZO4TTsqy090C+UNKTcFQZU6iKt8iEhdF7QKoMY8="
        );
        assert!(key.iter().any(|&b| b != 0));
        // An override (developer builds only) wins; nothing at all means unavailable.
        let other = BASE64.encode([7u8; 32]);
        assert_eq!(
            pick_updater_public_key(Some(other), EMBEDDED_UPDATER_PUBLIC_KEY_B64),
            Some([7u8; 32])
        );
        assert_eq!(pick_updater_public_key(None, None), None);
    }

    #[test]
    fn check_fails_soft_when_no_updater_key_is_configured() {
        // A developer who exported a real key for a manual test is not what this checks.
        if std::env::var(UPDATER_PUBLIC_KEY_ENV).is_ok() {
            return;
        }
        let runtime = UpdaterRuntime::default();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        let status = rt.block_on(check_launcher_update_status(&runtime));
        assert!(matches!(status, LauncherUpdateStatus::Unavailable { .. }));
        // Nothing was found, so there is nothing to download either.
        let dl = rt.block_on(download_launcher_update_into_dir(
            &runtime,
            &std::env::temp_dir().join("redline-updater-no-key"),
            UpdaterHostPolicy::Strict,
        ));
        assert_eq!(dl, DownloadUpdateResult::NoUpdateAvailable);
        assert!(runtime.downloaded_info().expect("lock").is_none());
    }
}
