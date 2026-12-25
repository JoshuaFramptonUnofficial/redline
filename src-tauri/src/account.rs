//! Optional Discord player account session, cloud sync, report editing/withdrawal,
//! and two-way support threads (Plan 20 Phase 4B).
//!
//! All network calls stay strictly inside Rust, validate hosts through
//! [`crate::catalogue::fetch::build_api_endpoint`] (`ApiHostPolicy::Strict` in release),
//! disable redirects, enforce timeouts and response byte caps, and never log the Bearer token.

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::catalogue::fetch::build_api_endpoint;
use crate::reports::ReportKnownKind;
use crate::reports::ReportStatus;
use crate::reports::ReportSubject;
use crate::reports::SupportTopic;
use crate::reports::is_valid_resource_id;

/// File inside Redline's config directory holding the signed-in player's Bearer session.
pub const SESSION_FILE_NAME: &str = "player-session.json";
const SESSION_TEMP_FILE_NAME: &str = "player-session.json.tmp";
const MAX_SESSION_BYTES: u64 = 64 * 1024;
const MAX_JSON_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
/// How long a started sign-in can still be finished: 10 minutes in the browser, then 5 for the code.
const SIGN_IN_WINDOW: Duration = Duration::from_secs(15 * 60);

const START_FIRST_MESSAGE: &str =
    "Click Sign in with Discord first, then paste the code your browser shows.";
const TOO_LATE_MESSAGE: &str = "This sign-in took too long. Start it again.";
const UNLOCK_FIRST_MESSAGE: &str = "Click Sign in with Discord first, then paste the code your browser shows, to unlock creator tools.";

/// What a trip to Discord is for. Its code can finish only the thing it was started for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitingFor {
    /// Signing in to Redline.
    SignIn,
    /// Unlocking creator tools, for a creator without 2FA.
    CreatorUnlock,
}

impl WaitingFor {
    fn start_first_message(self) -> &'static str {
        match self {
            Self::SignIn => START_FIRST_MESSAGE,
            Self::CreatorUnlock => UNLOCK_FIRST_MESSAGE,
        }
    }
}

/// One started sign-in. It has no `Debug`, so its secret cannot end up in a log by accident.
struct WaitingSignIn {
    purpose: WaitingFor,
    secret: String,
    started_at: Instant,
}

/// The sign-in that is waiting for its code. The server gives a session only to the launcher that
/// shows the secret made here, so a code from anybody else's sign-in does nothing. The secret
/// lives in this memory only: closing Redline ends the sign-in. Managed by Tauri.
#[derive(Default)]
pub struct SignInRuntime {
    waiting: Mutex<Option<WaitingSignIn>>,
}

impl SignInRuntime {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<WaitingSignIn>> {
        self.waiting.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts waiting and returns the new secret. A second start replaces the first, whatever
    /// either was for.
    pub(crate) fn begin(&self, purpose: WaitingFor) -> Result<String, String> {
        let secret = URL_SAFE_NO_PAD.encode(crate::platform::random_bytes::<32>()?);
        *self.lock() = Some(WaitingSignIn {
            purpose,
            secret: secret.clone(),
            started_at: Instant::now(),
        });
        Ok(secret)
    }

    /// The secret to finish `purpose` with, or the sentence that says why there is none. One that
    /// was started for something else is not given out and keeps waiting.
    pub(crate) fn secret(&self, purpose: WaitingFor) -> Result<String, String> {
        let mut waiting = self.lock();
        let Some(current) = waiting.as_ref().filter(|w| w.purpose == purpose) else {
            return Err(purpose.start_first_message().to_string());
        };
        if current.started_at.elapsed() > SIGN_IN_WINDOW {
            *waiting = None;
            return Err(TOO_LATE_MESSAGE.to_string());
        }
        Ok(current.secret.clone())
    }

    /// Stops waiting, unless a newer sign-in has started since.
    pub(crate) fn end(&self, secret: &str) {
        let mut waiting = self.lock();
        if waiting.as_ref().is_some_and(|w| w.secret == secret) {
            *waiting = None;
        }
    }

    /// The player gave up on `purpose`. Anything else that waits goes on waiting.
    pub fn cancel(&self, purpose: WaitingFor) {
        let mut waiting = self.lock();
        if waiting.as_ref().is_some_and(|w| w.purpose == purpose) {
            *waiting = None;
        }
    }

    /// What is waiting, from a start until it is finished or cancelled. A sign-in that took too
    /// long still counts, so its link gets the sentence that says so.
    pub fn waiting_for(&self) -> Option<WaitingFor> {
        self.lock().as_ref().map(|w| w.purpose)
    }
}

/// SHA-256 of the secret's text as lower-case hex: all the server is told at the start.
pub(crate) fn secret_hash(secret: &str) -> String {
    Sha256::digest(secret.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Role flags attached to a signed-in Discord player account (future-ready for creator/admin perks).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerRoles {
    #[serde(default)]
    pub creator: bool,
    #[serde(default)]
    pub admin: bool,
}

/// Public summary of the signed-in player account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerAccount {
    pub id: String,
    pub discord_id: String,
    pub display_name: String,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default)]
    pub roles: PlayerRoles,
    pub created_at: String,
}

/// Persisted local session (`<config_dir>/player-session.json`). Never serialized to logs.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredPlayerSession {
    pub token: String,
    pub expires_at: String,
    pub account: PlayerAccount,
}

impl std::fmt::Debug for StoredPlayerSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoredPlayerSession")
            .field("token", &"[redacted]")
            .field("expires_at", &self.expires_at)
            .field("account", &self.account)
            .finish()
    }
}

/// Result returned when starting Discord login in the system browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartLoginResult {
    pub authorize_url: String,
    pub expires_at: String,
}

/// A saved mod loadout synced by catalogue mod IDs only (never file paths or game files).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLoadout {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub enabled_mod_ids: Vec<String>,
    pub updated_at: String,
}

/// Non-path launcher preferences synced to the player's cloud account.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_page: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_scale: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_check_updates: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_download_updates: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mod_auto_update: Option<String>,
}

/// Full cloud sync snapshot returned by `GET /api/player/sync` and `PUT /api/player/sync`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncData {
    #[serde(default)]
    pub favourites: Vec<String>,
    #[serde(default)]
    pub loadouts: Vec<CloudLoadout>,
    #[serde(default)]
    pub preferences: CloudPreferences,
    #[serde(default)]
    pub version: u64,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// Payload sent to `PUT /api/player/sync`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudSyncPushPayload {
    #[serde(default)]
    pub favourites: Vec<String>,
    #[serde(default)]
    pub loadouts: Vec<CloudLoadout>,
    #[serde(default)]
    pub preferences: CloudPreferences,
}

/// One bug report owned by the signed-in player (`GET /api/player/reports` & `PATCH /api/player/reports/:id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerReportSummary {
    pub id: String,
    #[serde(default)]
    pub subject: ReportSubject,
    #[serde(default)]
    pub mod_id: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub launcher_version: Option<String>,
    #[serde(default)]
    pub game_build: Option<u64>,
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub steps: String,
    pub status: ReportStatus,
    #[serde(default)]
    pub known_kind: Option<ReportKnownKind>,
    #[serde(default)]
    pub fixed_in_version: Option<String>,
    #[serde(default)]
    pub show_author_name: bool,
    #[serde(default)]
    pub author_display_name: Option<String>,
    #[serde(default)]
    pub creator_reply: Option<String>,
    #[serde(default)]
    pub creator_reply_at: Option<String>,
    #[serde(default)]
    pub admin_reply: Option<String>,
    #[serde(default)]
    pub admin_reply_at: Option<String>,
    #[serde(default)]
    pub me_too_count: u64,
    #[serde(default)]
    pub edited_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub can_edit: bool,
}

/// Editable fields sent to `PATCH /api/player/reports/:id`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditReportInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_author_name: Option<bool>,
}

/// Summary of one support ticket owned by the signed-in player (`GET /api/player/support`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerSupportSummary {
    pub id: String,
    pub topic: SupportTopic,
    pub subject: String,
    pub description: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub closed_at: Option<String>,
    #[serde(default)]
    pub message_count: u64,
    #[serde(default)]
    pub last_reply_role: Option<String>,
    #[serde(default)]
    pub last_reply_at: Option<String>,
}

/// Ticket header inside `GET /api/player/support/:id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportThreadTicket {
    pub id: String,
    pub topic: SupportTopic,
    pub subject: String,
    pub description: String,
    #[serde(default)]
    pub contact: Option<String>,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub closed_at: Option<String>,
}

/// One message in a two-way support thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportThreadMessage {
    pub id: String,
    pub sender_role: String,
    pub sender_name: String,
    pub body: String,
    pub created_at: String,
}

/// Full ticket + messages returned by `GET /api/player/support/:id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportThreadDetail {
    pub ticket: SupportThreadTicket,
    #[serde(default)]
    pub messages: Vec<SupportThreadMessage>,
}

/// Result returned by `POST /api/player/support/:id/messages`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportReplyResult {
    pub message: SupportThreadMessage,
    pub status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorEnvelope {
    error: ApiErrorDetail,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorDetail {
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeResponse {
    account: PlayerAccount,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlayerReportsResponse {
    items: Vec<PlayerReportSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EditReportResponse {
    report: PlayerReportSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlayerSupportResponse {
    items: Vec<PlayerSupportSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StartLoginBody<'a> {
    secret_hash: &'a str,
}

#[derive(Serialize)]
struct ExchangeCodeBody<'a> {
    code: &'a str,
    secret: &'a str,
}

#[derive(Serialize)]
struct ReplySupportBody<'a> {
    body: &'a str,
}

fn session_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join(SESSION_FILE_NAME)
}

/// Loads the persisted player session from `<config_dir>/player-session.json`.
/// Returns `None` if missing, oversized, unreadable, or corrupt.
pub fn load_session(config_dir: &Path) -> Option<StoredPlayerSession> {
    let path = session_file_path(config_dir);
    let file = fs::File::open(&path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_SESSION_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(MAX_SESSION_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_SESSION_BYTES {
        return None;
    }
    let parsed: StoredPlayerSession = serde_json::from_slice(&bytes).ok()?;
    let trimmed_token = parsed.token.trim();
    if trimmed_token.is_empty() || trimmed_token.len() > 512 {
        return None;
    }
    Some(parsed)
}

/// Atomically writes `<config_dir>/player-session.json` via a synced temp file + rename.
pub fn save_session(config_dir: &Path, session: &StoredPlayerSession) -> Result<(), String> {
    fs::create_dir_all(config_dir)
        .map_err(|error| format!("Could not create the settings folder: {error}"))?;

    let mut json = serde_json::to_string_pretty(session)
        .map_err(|error| format!("Could not prepare account session to save: {error}"))?;
    json.push('\n');

    let temp_path = config_dir.join(SESSION_TEMP_FILE_NAME);
    let final_path = session_file_path(config_dir);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        }
        file.write_all(json.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not write the account session: {error}"));
    }

    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not save the account session: {error}"));
    }

    Ok(())
}

/// Deletes `<config_dir>/player-session.json` if it exists.
pub fn clear_session(config_dir: &Path) {
    let _ = fs::remove_file(session_file_path(config_dir));
    let _ = fs::remove_file(config_dir.join(SESSION_TEMP_FILE_NAME));
}

/// Loads the signed-in player's Bearer token from `<config_dir>/player-session.json` if present.
/// Used by `reports` and `support` HTTP clients to attach optional authentication automatically.
pub fn load_bearer_token(config_dir: &Path) -> Option<String> {
    let session = load_session(config_dir)?;
    let trimmed = session.token.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Checks that an OAuth authorize URL returned by the server points strictly at Discord's OAuth2
/// endpoint (or loopback in dev/test builds) before opening it in the system browser.
pub fn validate_authorize_url(raw: &str, policy: ApiHostPolicy) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("Discord sign-in link was not valid.".to_string());
    }
    let parsed =
        url::Url::parse(trimmed).map_err(|_| "Discord sign-in link was not valid.".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Discord sign-in link was not valid.".to_string());
    }

    if parsed.scheme() == "https"
        && parsed.port().is_none()
        && parsed
            .host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("discord.com"))
        && parsed.path().starts_with("/oauth2/authorize")
    {
        return Ok(trimmed.to_string());
    }

    #[cfg(any(dev, test))]
    if policy == ApiHostPolicy::LoopbackOnly
        && parsed.scheme() == "http"
        && parsed.host_str().is_some_and(|h| {
            h.eq_ignore_ascii_case("127.0.0.1") || h.eq_ignore_ascii_case("localhost")
        })
    {
        return Ok(trimmed.to_string());
    }

    let _ = policy;
    Err("Discord sign-in link pointed to an unexpected address.".to_string())
}

/// Opens a validated authorize URL in the player's default system browser.
#[cfg(windows)]
pub fn open_authorize_url_in_browser(url: &str) -> Result<(), String> {
    crate::mods::tools::shell_open_file(Path::new(url), None)
        .map_err(|_| "Windows could not open your browser.".to_string())
}

/// Opens a validated authorize URL in the player's default system browser.
#[cfg(not(windows))]
pub fn open_authorize_url_in_browser(url: &str) -> Result<(), String> {
    crate::platform::xdg_open(std::ffi::OsStr::new(url))
        .map_err(|_| "Your desktop could not open your browser.".to_string())
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Redline/0.1")
        .build()
        .map_err(|error| format!("Could not prepare network client: {error}"))
}

pub(crate) async fn read_capped_bytes(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length()
        && len > MAX_JSON_RESPONSE_BYTES as u64
    {
        return Err("Server response was too large.".to_string());
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Network connection interrupted.".to_string())?
    {
        if out.len().saturating_add(chunk.len()) > MAX_JSON_RESPONSE_BYTES {
            return Err("Server response was too large.".to_string());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn parse_error_message(bytes: &[u8], fallback: &str) -> String {
    serde_json::from_slice::<ApiErrorEnvelope>(bytes)
        .ok()
        .map(|env| env.error.message)
        .filter(|msg| !msg.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn require_bearer_token(config_dir: &Path) -> Result<String, String> {
    load_bearer_token(config_dir)
        .ok_or_else(|| "Sign in with Discord first to continue.".to_string())
}

/// Returns the signed-in player account, refreshing from `GET /api/player/me` when online.
/// - If the server responds `401`, clears the local session and returns `None`.
/// - If offline / unreachable, returns the cached local account gracefully.
pub async fn get_session_with_refresh(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> Option<PlayerAccount> {
    let mut session = load_session(config_dir)?;
    let Ok(endpoint) = build_api_endpoint(api_base, "/api/player/me", policy) else {
        return Some(session.account);
    };
    let Ok(client) = build_http_client() else {
        return Some(session.account);
    };
    let Ok(response) = client
        .get(endpoint)
        .bearer_auth(&session.token)
        .send()
        .await
    else {
        return Some(session.account);
    };

    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return None;
    }

    if response.status().is_success()
        && let Ok(bytes) = read_capped_bytes(response).await
        && let Ok(parsed) = serde_json::from_slice::<MeResponse>(&bytes)
    {
        session.account = parsed.account.clone();
        let _ = save_session(config_dir, &session);
        return Some(parsed.account);
    }

    Some(session.account)
}

/// Starts a sign-in: makes its secret, tells the server the hash, and returns the checked
/// authorize URL. Nothing is left waiting when this fails.
pub async fn start_discord_login(
    sign_in: &SignInRuntime,
    api_base: &str,
    policy: ApiHostPolicy,
) -> Result<StartLoginResult, String> {
    let secret = sign_in.begin(WaitingFor::SignIn)?;
    let started = request_login_start(api_base, policy, &secret_hash(&secret)).await;
    if started.is_err() {
        sign_in.end(&secret);
    }
    started
}

/// Calls `POST /auth/launcher/discord/start` and validates the returned authorize URL.
async fn request_login_start(
    api_base: &str,
    policy: ApiHostPolicy,
    secret_hash: &str,
) -> Result<StartLoginResult, String> {
    let endpoint = build_api_endpoint(api_base, "/auth/launcher/discord/start", policy)?;
    let client = build_http_client()?;
    let body = serde_json::to_vec(&StartLoginBody { secret_hash })
        .map_err(|_| "Could not start Discord sign-in right now.".to_string())?;
    let response = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not start Discord sign-in right now.",
        ));
    }
    let result: StartLoginResult = serde_json::from_slice(&bytes)
        .map_err(|_| "The server returned an unexpected sign-in response.".to_string())?;
    let validated_url = validate_authorize_url(&result.authorize_url, policy)?;
    Ok(StartLoginResult {
        authorize_url: validated_url,
        expires_at: result.expires_at,
    })
}

/// Exchanges a one-time code via `POST /auth/launcher/discord/exchange` and persists the session.
/// Needs a sign-in this launcher started. A refused code leaves that sign-in waiting, so the
/// right code still works after a wrong one.
pub async fn complete_login(
    sign_in: &SignInRuntime,
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    code: &str,
) -> Result<PlayerAccount, String> {
    let trimmed = code.trim();
    if trimmed.len() < 8 || trimmed.len() > 200 {
        return Err("Enter a valid sign-in code from your browser.".to_string());
    }
    let secret = sign_in.secret(WaitingFor::SignIn)?;
    let endpoint = build_api_endpoint(api_base, "/auth/launcher/discord/exchange", policy)?;
    let client = build_http_client()?;
    let body = serde_json::to_vec(&ExchangeCodeBody {
        code: trimmed,
        secret: &secret,
    })
    .map_err(|_| "Could not encode sign-in code.".to_string())?;
    let response = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "That sign-in code is invalid or expired.",
        ));
    }
    // The server has used the code up, whatever happens next.
    sign_in.end(&secret);
    let session: StoredPlayerSession = serde_json::from_slice(&bytes)
        .map_err(|_| "The server returned an unexpected account response.".to_string())?;
    save_session(config_dir, &session)?;
    Ok(session.account)
}

/// Best-effort `POST /api/player/logout`; always deletes the local session file.
pub async fn logout(config_dir: &Path, api_base: &str, policy: ApiHostPolicy) {
    if let Some(token) = load_bearer_token(config_dir)
        && let Ok(endpoint) = build_api_endpoint(api_base, "/api/player/logout", policy)
        && let Ok(client) = build_http_client()
    {
        let _ = client.post(endpoint).bearer_auth(&token).send().await;
    }
    clear_session(config_dir);
}

/// Fetches cloud sync state (`GET /api/player/sync`).
pub async fn pull_sync(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> Result<CloudSyncData, String> {
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, "/api/player/sync", policy)?;
    let client = build_http_client()?;
    let response = client
        .get(endpoint)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not load cloud sync data.",
        ));
    }
    serde_json::from_slice::<CloudSyncData>(&bytes)
        .map_err(|_| "The server returned unexpected cloud sync data.".to_string())
}

/// Saves cloud sync state (`PUT /api/player/sync`).
pub async fn push_sync(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    payload: &CloudSyncPushPayload,
) -> Result<CloudSyncData, String> {
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, "/api/player/sync", policy)?;
    let client = build_http_client()?;
    let body =
        serde_json::to_vec(payload).map_err(|_| "Could not encode cloud sync data.".to_string())?;
    let response = client
        .put(endpoint)
        .bearer_auth(&token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not save cloud sync data.",
        ));
    }
    serde_json::from_slice::<CloudSyncData>(&bytes)
        .map_err(|_| "The server returned unexpected cloud sync data.".to_string())
}

/// Lists bug reports owned by the signed-in player (`GET /api/player/reports`).
pub async fn list_reports(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> Result<Vec<PlayerReportSummary>, String> {
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, "/api/player/reports", policy)?;
    let client = build_http_client()?;
    let response = client
        .get(endpoint)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(&bytes, "Could not load your reports."));
    }
    let parsed: PlayerReportsResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "The server returned an unexpected reports list.".to_string())?;
    Ok(parsed.items)
}

/// Edits an open bug report owned by the signed-in player (`PATCH /api/player/reports/:id`).
pub async fn edit_report(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    report_id: &str,
    patch: &EditReportInput,
) -> Result<PlayerReportSummary, String> {
    let trimmed = report_id.trim();
    if !is_valid_resource_id(trimmed) {
        return Err("Invalid report ID.".to_string());
    }
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, &format!("/api/player/reports/{trimmed}"), policy)?;
    let client = build_http_client()?;
    let body =
        serde_json::to_vec(patch).map_err(|_| "Could not encode report edits.".to_string())?;
    let response = client
        .patch(endpoint)
        .bearer_auth(&token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(&bytes, "Could not update that report."));
    }
    let parsed: EditReportResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "The server returned an unexpected report response.".to_string())?;
    Ok(parsed.report)
}

/// Withdraws (deletes) an open bug report owned by the signed-in player (`DELETE /api/player/reports/:id`).
pub async fn delete_report(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    report_id: &str,
) -> Result<(), String> {
    let trimmed = report_id.trim();
    if !is_valid_resource_id(trimmed) {
        return Err("Invalid report ID.".to_string());
    }
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, &format!("/api/player/reports/{trimmed}"), policy)?;
    let client = build_http_client()?;
    let response = client
        .delete(endpoint)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not withdraw that report.",
        ));
    }
    Ok(())
}

/// Lists support tickets owned by the signed-in player (`GET /api/player/support`).
pub async fn list_support(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> Result<Vec<PlayerSupportSummary>, String> {
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, "/api/player/support", policy)?;
    let client = build_http_client()?;
    let response = client
        .get(endpoint)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not load your support requests.",
        ));
    }
    let parsed: PlayerSupportResponse = serde_json::from_slice(&bytes)
        .map_err(|_| "The server returned an unexpected support list.".to_string())?;
    Ok(parsed.items)
}

/// Loads one support conversation owned by the signed-in player (`GET /api/player/support/:id`).
pub async fn get_support_thread(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    ticket_id: &str,
) -> Result<SupportThreadDetail, String> {
    let trimmed = ticket_id.trim();
    if !is_valid_resource_id(trimmed) {
        return Err("Invalid support ticket ID.".to_string());
    }
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(api_base, &format!("/api/player/support/{trimmed}"), policy)?;
    let client = build_http_client()?;
    let response = client
        .get(endpoint)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(
            &bytes,
            "Could not load that support conversation.",
        ));
    }
    serde_json::from_slice::<SupportThreadDetail>(&bytes)
        .map_err(|_| "The server returned an unexpected support thread.".to_string())
}

/// Posts a player reply onto a support conversation (`POST /api/player/support/:id/messages`).
pub async fn reply_support(
    config_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    ticket_id: &str,
    body: &str,
) -> Result<SupportReplyResult, String> {
    let trimmed_id = ticket_id.trim();
    if !is_valid_resource_id(trimmed_id) {
        return Err("Invalid support ticket ID.".to_string());
    }
    let trimmed_body = body.trim();
    if trimmed_body.is_empty() || trimmed_body.len() > 3000 {
        return Err("Write a reply between 1 and 3000 characters.".to_string());
    }
    let token = require_bearer_token(config_dir)?;
    let endpoint = build_api_endpoint(
        api_base,
        &format!("/api/player/support/{trimmed_id}/messages"),
        policy,
    )?;
    let client = build_http_client()?;
    let payload = serde_json::to_vec(&ReplySupportBody { body: trimmed_body })
        .map_err(|_| "Could not encode your reply.".to_string())?;
    let response = client
        .post(endpoint)
        .bearer_auth(&token)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(payload)
        .send()
        .await
        .map_err(|_| "Can't reach the Redline server right now.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response).await?;
    if status == reqwest::StatusCode::UNAUTHORIZED {
        clear_session(config_dir);
        return Err("Your session expired. Sign in with Discord again.".to_string());
    }
    if !status.is_success() {
        return Err(parse_error_message(&bytes, "Could not send your reply."));
    }
    serde_json::from_slice::<SupportReplyResult>(&bytes)
        .map_err(|_| "The server returned an unexpected reply response.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufRead as _;
    use std::io::BufReader;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path =
                std::env::temp_dir().join(format!("redline-account-test-{label}-{pid}-{id}"));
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

    fn sample_session() -> StoredPlayerSession {
        StoredPlayerSession {
            token: "rlp_secret_test_token_1234567890".to_string(),
            expires_at: "2027-03-24T00:00:00Z".to_string(),
            account: PlayerAccount {
                id: "acct-1".to_string(),
                discord_id: "123456789012345678".to_string(),
                display_name: "TripodPilot".to_string(),
                avatar_url: None,
                roles: PlayerRoles {
                    creator: false,
                    admin: false,
                },
                created_at: "2026-12-24T00:00:00Z".to_string(),
            },
        }
    }

    #[test]
    fn session_save_load_and_clear_round_trip() {
        let dir = TempDir::new("session-rt");
        assert!(load_session(dir.path()).is_none());
        assert!(load_bearer_token(dir.path()).is_none());

        let saved = sample_session();
        save_session(dir.path(), &saved).expect("save session");
        assert!(!dir.path().join(SESSION_TEMP_FILE_NAME).exists());

        let loaded = load_session(dir.path()).expect("load session");
        assert_eq!(loaded, saved);
        assert_eq!(
            load_bearer_token(dir.path()).as_deref(),
            Some("rlp_secret_test_token_1234567890")
        );

        clear_session(dir.path());
        assert!(load_session(dir.path()).is_none());
        assert!(load_bearer_token(dir.path()).is_none());
    }

    #[test]
    fn authorize_url_validation_allows_discord_and_rejects_evil_hosts() {
        assert!(
            validate_authorize_url(
                "https://discord.com/oauth2/authorize?client_id=123&state=abc",
                ApiHostPolicy::Strict
            )
            .is_ok()
        );
        assert!(
            validate_authorize_url(
                "http://127.0.0.1:4173/dev-login?state=abc",
                ApiHostPolicy::LoopbackOnly
            )
            .is_ok()
        );
        assert!(
            validate_authorize_url(
                "http://127.0.0.1:4173/dev-login?state=abc",
                ApiHostPolicy::Strict
            )
            .is_err()
        );
        assert!(
            validate_authorize_url(
                "https://evil.example/oauth2/authorize?client_id=123",
                ApiHostPolicy::Strict
            )
            .is_err()
        );
        assert!(
            validate_authorize_url("https://discord.com/channels/123", ApiHostPolicy::Strict)
                .is_err()
        );
    }

    #[test]
    fn rejects_unsafe_report_and_ticket_ids_before_network() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let dir = TempDir::new("unsafe-id");
        save_session(dir.path(), &sample_session()).expect("save");
        rt.block_on(async {
            assert!(
                edit_report(
                    dir.path(),
                    "http://127.0.0.1:1",
                    ApiHostPolicy::LoopbackOnly,
                    "../admin",
                    &EditReportInput::default()
                )
                .await
                .is_err()
            );
            assert!(
                delete_report(
                    dir.path(),
                    "http://127.0.0.1:1",
                    ApiHostPolicy::LoopbackOnly,
                    "a/b"
                )
                .await
                .is_err()
            );
            assert!(
                get_support_thread(
                    dir.path(),
                    "http://127.0.0.1:1",
                    ApiHostPolicy::LoopbackOnly,
                    "t?x=1"
                )
                .await
                .is_err()
            );
            assert!(
                reply_support(
                    dir.path(),
                    "http://127.0.0.1:1",
                    ApiHostPolicy::LoopbackOnly,
                    "t#frag",
                    "hello"
                )
                .await
                .is_err()
            );
        });
    }

    fn spawn_mock_server(
        handler: impl Fn(&str, &str, Option<&str>, &str) -> (u16, String) + Send + Sync + 'static,
    ) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handler = Arc::new(handler);
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().expect("clone stream"));
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).is_err() || request_line.is_empty() {
                    continue;
                }
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();

                let mut content_length: usize = 0;
                let mut auth_header: Option<String> = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).is_err() || line == "\r\n" || line.is_empty() {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_length = rest.trim().parse().unwrap_or(0);
                    } else if lower.starts_with("authorization:")
                        && let Some((_, val)) = line.split_once(':')
                    {
                        auth_header = Some(val.trim().to_string());
                    }
                }
                let mut body_bytes = vec![0u8; content_length];
                if content_length > 0 {
                    let _ = reader.read_exact(&mut body_bytes);
                }
                let body = String::from_utf8_lossy(&body_bytes).into_owned();
                let (status, resp_body) = handler(&method, &path, auth_header.as_deref(), &body);
                let reason = match status {
                    200 => "OK",
                    201 => "Created",
                    401 => "Unauthorized",
                    409 => "Conflict",
                    _ => "Error",
                };
                let mut stream = stream;
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                    resp_body.len()
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
                if path == "/__stop" {
                    break;
                }
            }
        });
        (format!("http://127.0.0.1:{}", addr.port()), handle)
    }

    #[test]
    fn loopback_end_to_end_exchange_sync_reports_and_support_flow() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let dir = TempDir::new("loopback-e2e");
        let saw_auth = Arc::new(Mutex::new(Vec::<String>::new()));
        let saw_auth_clone = Arc::clone(&saw_auth);
        let started_hash = Mutex::new(None::<String>);
        let sign_in = SignInRuntime::default();

        let (base_url, _server) = spawn_mock_server(move |method, path, auth, body| {
            if let Some(h) = auth {
                saw_auth_clone
                    .lock()
                    .unwrap()
                    .push(format!("{method} {path} -> {h}"));
            }
            match (method, path) {
                ("POST", "/auth/launcher/discord/start") => {
                    let sent: serde_json::Value = serde_json::from_str(body).unwrap();
                    assert!(sent.get("secret").is_none());
                    *started_hash.lock().unwrap() = sent["secretHash"].as_str().map(str::to_string);
                    (
                        200,
                        r#"{"authorizeUrl":"https://discord.com/oauth2/authorize?client_id=1&state=s","expiresAt":"2026-12-24T12:00:00Z"}"#.to_string(),
                    )
                }
                ("POST", "/auth/launcher/discord/exchange") => {
                    let sent: serde_json::Value = serde_json::from_str(body).unwrap();
                    let secret = sent["secret"].as_str().unwrap_or_default();
                    if sent["code"] != "valid_code_1234"
                        || Some(secret_hash(secret)) != *started_hash.lock().unwrap()
                    {
                        return (
                            400,
                            r#"{"error":{"code":"INVALID_EXCHANGE_CODE","message":"Wrong code."}}"#
                                .to_string(),
                        );
                    }
                    (
                        200,
                        r#"{"token":"rlp_live_token_9999999999","expiresAt":"2027-03-24T00:00:00Z","account":{"id":"acct-9","discordId":"987654321","displayName":"Commander","avatarUrl":null,"roles":{"creator":true,"admin":false},"createdAt":"2026-12-24T00:00:00Z"}}"#.to_string(),
                    )
                }
                ("GET", "/api/player/me") => (
                    200,
                    r#"{"account":{"id":"acct-9","discordId":"987654321","displayName":"Commander","avatarUrl":null,"roles":{"creator":true,"admin":false},"createdAt":"2026-12-24T00:00:00Z"}}"#.to_string(),
                ),
                ("PUT", "/api/player/sync") => (
                    200,
                    r#"{"favourites":["legacy05.revive"],"loadouts":[{"id":"l1","name":"Classic","enabledModIds":["legacy05.revive"],"updatedAt":"2026-12-24T00:00:00Z"}],"preferences":{"theme":"dark"},"version":2,"updatedAt":"2026-12-24T01:00:00Z"}"#.to_string(),
                ),
                ("GET", "/api/player/sync") => (
                    200,
                    r#"{"favourites":["legacy05.revive"],"loadouts":[],"preferences":{"theme":"light"},"version":2,"updatedAt":"2026-12-24T01:00:00Z"}"#.to_string(),
                ),
                ("PATCH", "/api/player/reports/rep-1") => (
                    200,
                    r#"{"report":{"id":"rep-1","subject":"mod","modId":"legacy05.revive","version":"2.2.1","launcherVersion":null,"gameBuild":27174492,"title":"Updated title","description":"Updated description text","steps":"1. Run","status":"open","knownKind":null,"fixedInVersion":null,"showAuthorName":true,"authorDisplayName":"Commander","creatorReply":null,"creatorReplyAt":null,"adminReply":null,"adminReplyAt":null,"meTooCount":3,"editedAt":"2026-12-24T02:00:00Z","createdAt":"2026-12-24T00:00:00Z","updatedAt":"2026-12-24T02:00:00Z","canEdit":true}}"#.to_string(),
                ),
                ("DELETE", "/api/player/reports/rep-1") => (200, r#"{"ok":true}"#.to_string()),
                ("GET", "/api/player/support") => (
                    200,
                    r#"{"items":[{"id":"sup-1","topic":"install","subject":"Need help","description":"Need help installing","status":"answered","createdAt":"2026-12-24T00:00:00Z","updatedAt":"2026-12-24T01:00:00Z","closedAt":null,"messageCount":1,"lastReplyRole":"admin","lastReplyAt":"2026-12-24T01:00:00Z"}]}"#.to_string(),
                ),
                ("GET", "/api/player/support/sup-1") => (
                    200,
                    r#"{"ticket":{"id":"sup-1","topic":"install","subject":"Need help","description":"Need help installing","contact":null,"status":"answered","createdAt":"2026-12-24T00:00:00Z","updatedAt":"2026-12-24T01:00:00Z","closedAt":null},"messages":[{"id":"m1","senderRole":"admin","senderName":"Staff","body":"Try restarting Redline.","createdAt":"2026-12-24T01:00:00Z"}]}"#.to_string(),
                ),
                ("POST", "/api/player/support/sup-1/messages") => (
                    201,
                    r#"{"message":{"id":"m2","senderRole":"player","senderName":"Commander","body":"That worked!","createdAt":"2026-12-24T02:00:00Z"},"status":"new"}"#.to_string(),
                ),
                ("POST", "/api/player/logout") => (200, r#"{"ok":true}"#.to_string()),
                _ => (404, r#"{"error":{"code":"NOT_FOUND","message":"Not found"}}"#.to_string()),
            }
        });

        rt.block_on(async {
            let too_early = complete_login(
                &sign_in,
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "valid_code_1234",
            )
            .await;
            assert_eq!(too_early, Err(START_FIRST_MESSAGE.to_string()));

            let started = start_discord_login(&sign_in, &base_url, ApiHostPolicy::LoopbackOnly)
                .await
                .expect("start");
            assert!(
                started
                    .authorize_url
                    .starts_with("https://discord.com/oauth2/authorize")
            );

            let planted = complete_login(
                &sign_in,
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "somebody_elses_code",
            )
            .await;
            assert_eq!(planted, Err("Wrong code.".to_string()));
            assert!(sign_in.waiting_for().is_some());
            assert!(load_session(dir.path()).is_none());

            let acct = complete_login(
                &sign_in,
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "valid_code_1234",
            )
            .await
            .expect("exchange");
            assert!(sign_in.waiting_for().is_none());
            assert_eq!(acct.display_name, "Commander");
            assert!(acct.roles.creator);

            let refreshed =
                get_session_with_refresh(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly)
                    .await
                    .expect("refresh");
            assert_eq!(refreshed.id, "acct-9");

            let pushed = push_sync(
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                &CloudSyncPushPayload {
                    favourites: vec!["legacy05.revive".to_string()],
                    loadouts: vec![CloudLoadout {
                        id: "l1".to_string(),
                        name: "Classic".to_string(),
                        enabled_mod_ids: vec!["legacy05.revive".to_string()],
                        updated_at: "2026-12-24T00:00:00Z".to_string(),
                    }],
                    preferences: CloudPreferences {
                        theme: Some("dark".to_string()),
                        ..Default::default()
                    },
                },
            )
            .await
            .expect("push sync");
            assert_eq!(pushed.version, 2);

            let pulled = pull_sync(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly)
                .await
                .expect("pull sync");
            assert_eq!(pulled.preferences.theme.as_deref(), Some("light"));

            let edited = edit_report(
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "rep-1",
                &EditReportInput {
                    title: Some("Updated title".to_string()),
                    show_author_name: Some(true),
                    ..Default::default()
                },
            )
            .await
            .expect("edit report");
            assert_eq!(edited.title, "Updated title");
            assert_eq!(edited.author_display_name.as_deref(), Some("Commander"));
            assert!(edited.edited_at.is_some());

            delete_report(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly, "rep-1")
                .await
                .expect("delete report");

            let tickets = list_support(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly)
                .await
                .expect("list support");
            assert_eq!(tickets.len(), 1);
            assert_eq!(tickets[0].id, "sup-1");

            let thread =
                get_support_thread(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly, "sup-1")
                    .await
                    .expect("thread");
            assert_eq!(thread.messages.len(), 1);

            let reply = reply_support(
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "sup-1",
                "That worked!",
            )
            .await
            .expect("reply");
            assert_eq!(reply.message.body, "That worked!");
            assert_eq!(reply.status, "new");

            logout(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
            assert!(load_session(dir.path()).is_none());
        });

        let headers = saw_auth.lock().unwrap();
        assert!(
            headers
                .iter()
                .all(|line| line.ends_with("Bearer rlp_live_token_9999999999"))
        );
        assert!(headers.len() >= 8);
    }

    #[test]
    fn a_sign_in_secret_is_new_each_time_and_only_the_newest_counts() {
        let sign_in = SignInRuntime::default();
        assert!(sign_in.waiting_for().is_none());
        assert_eq!(
            sign_in.secret(WaitingFor::SignIn),
            Err(START_FIRST_MESSAGE.to_string())
        );

        let first = sign_in.begin(WaitingFor::SignIn).expect("first");
        let second = sign_in.begin(WaitingFor::SignIn).expect("second");
        assert_ne!(first, second);
        assert_eq!(URL_SAFE_NO_PAD.decode(&second).expect("decode").len(), 32);
        assert_eq!(sign_in.secret(WaitingFor::SignIn).as_ref(), Ok(&second));

        // The first one failing or finishing late does not end the second.
        sign_in.end(&first);
        assert!(sign_in.waiting_for().is_some());
        sign_in.end(&second);
        assert!(sign_in.waiting_for().is_none());

        sign_in.begin(WaitingFor::SignIn).expect("third");
        sign_in.cancel(WaitingFor::SignIn);
        assert_eq!(
            sign_in.secret(WaitingFor::SignIn),
            Err(START_FIRST_MESSAGE.to_string())
        );
    }

    #[test]
    fn a_sign_in_and_an_unlock_never_finish_or_cancel_each_other() {
        let sign_in = SignInRuntime::default();
        let unlock = sign_in.begin(WaitingFor::CreatorUnlock).expect("unlock");
        assert_eq!(
            sign_in.secret(WaitingFor::SignIn),
            Err(START_FIRST_MESSAGE.to_string())
        );
        sign_in.cancel(WaitingFor::SignIn);
        assert_eq!(sign_in.waiting_for(), Some(WaitingFor::CreatorUnlock));
        assert_eq!(sign_in.secret(WaitingFor::CreatorUnlock), Ok(unlock));

        let login = sign_in.begin(WaitingFor::SignIn).expect("sign-in");
        assert_eq!(
            sign_in.secret(WaitingFor::CreatorUnlock),
            Err(UNLOCK_FIRST_MESSAGE.to_string())
        );
        sign_in.cancel(WaitingFor::CreatorUnlock);
        assert_eq!(sign_in.secret(WaitingFor::SignIn), Ok(login));
    }

    #[test]
    fn a_sign_in_that_took_too_long_says_so_once_and_ends() {
        let sign_in = SignInRuntime::default();
        sign_in.begin(WaitingFor::SignIn).expect("begin");
        let Some(long_ago) = Instant::now().checked_sub(SIGN_IN_WINDOW + Duration::from_secs(1))
        else {
            return; // This PC started less than 15 minutes ago.
        };
        sign_in.lock().as_mut().expect("waiting").started_at = long_ago;
        assert!(sign_in.waiting_for().is_some());
        assert_eq!(
            sign_in.secret(WaitingFor::SignIn),
            Err(TOO_LATE_MESSAGE.to_string())
        );
        assert!(sign_in.waiting_for().is_none());
    }

    #[test]
    fn a_start_the_server_refuses_leaves_nothing_waiting() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let (base_url, _server) = spawn_mock_server(|_, _, _, _| {
            (
                503,
                r#"{"error":{"code":"PLAYER_AUTH_UNAVAILABLE","message":"Not now."}}"#.to_string(),
            )
        });
        let sign_in = SignInRuntime::default();
        rt.block_on(async {
            let started =
                start_discord_login(&sign_in, &base_url, ApiHostPolicy::LoopbackOnly).await;
            assert_eq!(started, Err("Not now.".to_string()));
        });
        assert!(sign_in.waiting_for().is_none());
    }

    #[test]
    fn the_secret_hash_is_lower_case_hex_sha256_of_the_text() {
        assert_eq!(
            secret_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn unauthorized_me_clears_local_session() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        let dir = TempDir::new("unauth-clear");
        save_session(dir.path(), &sample_session()).expect("save");
        let (base_url, _server) = spawn_mock_server(|_, _, _, _| {
            (
                401,
                r#"{"error":{"code":"PLAYER_UNAUTHORIZED","message":"Expired"}}"#.to_string(),
            )
        });
        rt.block_on(async {
            let res =
                get_session_with_refresh(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
            assert!(res.is_none());
            assert!(load_session(dir.path()).is_none());
        });
    }
}
