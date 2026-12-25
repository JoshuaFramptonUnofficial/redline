//! Whether creator tools are unlocked, and unlocking them.

use std::fmt;
use std::sync::Mutex;
use std::sync::MutexGuard;

use reqwest::Method;
use serde::Deserialize;
use serde::Serialize;

use super::api::Body;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::api::SIGNIN_REQUIRED;
use super::api::TOOLS_OFF;
use super::files::PickedFiles;
use super::types::CreatorPerson;
use super::types::CreatorStatus;
use super::types::Done;
use super::types::UnlockedSession;
use crate::account::SignInRuntime;
use crate::account::WaitingFor;
use crate::account::load_bearer_token;
use crate::account::secret_hash;
use crate::account::validate_authorize_url;

const TOKEN_PREFIX: &str = "rls_";

/// The creator session's token. It cannot be printed or turned into JSON.
#[derive(Clone, PartialEq, Eq)]
pub struct SessionToken(String);

impl SessionToken {
    fn new(raw: String) -> Option<Self> {
        let secret = raw.strip_prefix(TOKEN_PREFIX)?;
        let well_formed = (32..=128).contains(&secret.len())
            && secret
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        well_formed.then_some(Self(raw))
    }

    pub(super) fn reveal(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SessionToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[redacted]")
    }
}

#[derive(Debug)]
struct OpenSession {
    token: SessionToken,
    shown: UnlockedSession,
}

type LockListener = Box<dyn Fn() + Send + Sync>;

/// The open creator session, when there is one, and the files picked for an upload. Managed by
/// Tauri, so all of it is gone when Redline closes.
#[derive(Default)]
pub struct CreatorRuntime {
    session: Mutex<Option<OpenSession>>,
    on_locked: Mutex<Option<LockListener>>,
    pub(super) files: PickedFiles,
}

impl CreatorRuntime {
    /// `listener` is called once each time an open session ends.
    pub fn on_locked(&self, listener: impl Fn() + Send + Sync + 'static) {
        *self.on_locked.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(listener));
    }

    fn session(&self) -> MutexGuard<'_, Option<OpenSession>> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn open(&self, token: SessionToken, shown: UnlockedSession) {
        *self.session() = Some(OpenSession { token, shown });
    }

    pub(super) fn token(&self) -> Option<SessionToken> {
        self.session().as_ref().map(|open| open.token.clone())
    }

    /// What the interface may know of the open session.
    pub fn unlocked(&self) -> Option<UnlockedSession> {
        self.session().as_ref().map(|open| open.shown.clone())
    }

    /// Forgets the session, whichever it is. Returns its token so the server can be told.
    pub fn lock(&self) -> Option<SessionToken> {
        let ended = self.session().take().map(|open| open.token);
        if ended.is_some() {
            self.tell_locked();
        }
        ended
    }

    /// Forgets the session only while it is still the one `token` belongs to: a late answer to
    /// an old request must not end a new unlock.
    pub(super) fn lock_if(&self, token: &SessionToken) {
        let ended = {
            let mut session = self.session();
            let same = session.as_ref().is_some_and(|open| open.token == *token);
            if same {
                *session = None;
            }
            same
        };
        if ended {
            self.tell_locked();
        }
    }

    fn tell_locked(&self) {
        if let Some(listener) = &*self.on_locked.lock().unwrap_or_else(|e| e.into_inner()) {
            listener();
        }
    }
}

/// What the server answers to an unlock. Read here and split at once; it is never kept or passed on.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionAnswer {
    token: String,
    creator: CreatorPerson,
    expires_at: String,
}

fn keep_session(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    answer: SessionAnswer,
) -> Result<UnlockedSession, CreatorError> {
    // Signed out while the answer was on its way: nothing may open any more.
    if load_bearer_token(&server.config_dir).is_none() {
        return Err(CreatorError::new(
            SIGNIN_REQUIRED,
            "Sign in with Discord first.",
        ));
    }
    let token = SessionToken::new(answer.token).ok_or_else(CreatorError::unexpected)?;
    let shown = UnlockedSession {
        creator: answer.creator,
        expires_at: answer.expires_at,
    };
    runtime.open(token, shown.clone());
    Ok(shown)
}

/// `GET status`. Nobody signed in is an answer, not an error.
pub async fn status(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
) -> Result<CreatorStatus, CreatorError> {
    if load_bearer_token(&server.config_dir).is_none() {
        runtime.lock();
        return Ok(CreatorStatus {
            enabled: true,
            creator: None,
            unlocked: None,
        });
    }
    let answer: Result<CreatorStatus, CreatorError> =
        server.as_player(Method::GET, "status", Body::Empty).await;
    match answer {
        Ok(mut status) => {
            if !status.enabled || status.creator.is_none() {
                runtime.lock();
            }
            status.unlocked = runtime.unlocked();
            Ok(status)
        }
        Err(error) => {
            if error.is(SIGNIN_REQUIRED) || error.is(TOOLS_OFF) {
                runtime.lock();
            }
            Err(error)
        }
    }
}

/// `POST unlock/code`: a creator with 2FA types the code their app shows.
pub async fn unlock_with_code(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    code: &str,
) -> Result<UnlockedSession, CreatorError> {
    #[derive(Serialize)]
    struct CodeBody<'a> {
        code: &'a str,
    }
    let code = check_code(code)?;
    let answer = server
        .as_player(
            Method::POST,
            "unlock/code",
            Body::json(&CodeBody { code: &code })?,
        )
        .await?;
    keep_session(server, runtime, answer)
}

/// `POST unlock/discord/start`: returns the checked address for the browser, which stays in Rust.
pub async fn start_discord_unlock(
    server: &CreatorServer,
    sign_in: &SignInRuntime,
) -> Result<String, CreatorError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StartBody {
        secret_hash: String,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct StartAnswer {
        authorize_url: String,
    }
    let secret = sign_in
        .begin(WaitingFor::CreatorUnlock)
        .map_err(CreatorError::bad_input)?;
    let started = async {
        let body = Body::json(&StartBody {
            secret_hash: secret_hash(&secret),
        })?;
        let answer: StartAnswer = server
            .as_player(Method::POST, "unlock/discord/start", body)
            .await?;
        validate_authorize_url(&answer.authorize_url, server.policy)
            .map_err(CreatorError::bad_input)
    }
    .await;
    if started.is_err() {
        sign_in.end(&secret);
    }
    started
}

/// `POST unlock/discord/finish`. A refused code leaves the unlock waiting, as with the sign-in.
pub async fn finish_discord_unlock(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    sign_in: &SignInRuntime,
    code: &str,
) -> Result<UnlockedSession, CreatorError> {
    #[derive(Serialize)]
    struct FinishBody<'a> {
        code: &'a str,
        secret: &'a str,
    }
    let code = code.trim();
    let well_formed = (8..=200).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if !well_formed {
        return Err(CreatorError::bad_input(
            "Paste the full code shown in your browser.",
        ));
    }
    let secret = sign_in
        .secret(WaitingFor::CreatorUnlock)
        .map_err(CreatorError::bad_input)?;
    let body = Body::json(&FinishBody {
        code,
        secret: &secret,
    })?;
    let answer = server
        .as_player(Method::POST, "unlock/discord/finish", body)
        .await?;
    sign_in.end(&secret);
    keep_session(server, runtime, answer)
}

/// `DELETE session`. The tools are locked here first, whatever the server says after.
pub async fn lock(server: &CreatorServer, runtime: &CreatorRuntime) {
    let Some(token) = runtime.lock() else {
        return;
    };
    let _: Result<Done, CreatorError> = server.end_session(&token).await;
}

/// Redline is closing: tells the server, so the session is not listed as open any more. The token
/// is gone either way, so a slow or missing answer does not hold up the exit.
pub async fn lock_on_exit(server: &CreatorServer, runtime: &CreatorRuntime) {
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), lock(server, runtime)).await;
}

/// A code from an authenticator app: six digits, however they were typed.
pub(super) fn check_code(raw: &str) -> Result<String, CreatorError> {
    let digits: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if digits.len() == 6 && digits.bytes().all(|b| b.is_ascii_digit()) {
        Ok(digits)
    } else {
        Err(CreatorError::new(
            "INVALID_CODE",
            "Type the 6 digits your app shows.",
        ))
    }
}
