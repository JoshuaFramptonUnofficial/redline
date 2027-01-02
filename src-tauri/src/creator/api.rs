//! Requests to `/api/launcher-creator/`, and the one error every creator action answers with.

use std::path::PathBuf;
use std::time::Duration;

use reqwest::Method;
use reqwest::StatusCode;
use serde::Deserialize;
use serde::Serialize;
use serde::de::DeserializeOwned;

use super::session::CreatorRuntime;
use super::session::SessionToken;
use super::types::Done;
use super::types::EditConflict;
use crate::account;
use crate::catalogue::fetch::ApiHostPolicy;
use crate::catalogue::fetch::build_api_endpoint;

const BASE_PATH: &str = "/api/launcher-creator/";
const ADMIN_PATH: &str = "/api/launcher-admin/";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

pub const LOCKED: &str = "CREATOR_LOCKED";
pub const TOOLS_OFF: &str = "CREATOR_TOOLS_OFF";
pub const SIGNIN_REQUIRED: &str = "SIGNIN_REQUIRED";
pub const EDIT_CONFLICT: &str = "EDIT_CONFLICT";
/// Made here, not by the server: it could not be reached.
pub const OFFLINE: &str = "OFFLINE";
/// Made here: something was refused before any request.
pub const BAD_INPUT: &str = "BAD_INPUT";
/// Made here: the server's answer was not one Redline understands.
pub const UNEXPECTED: &str = "UNEXPECTED";

const UNEXPECTED_MESSAGE: &str = "The Redline server gave an unexpected answer. Try again.";

/// Why a creator action did not happen. The interface acts on `code` and shows `message`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreatorError {
    pub code: String,
    pub message: String,
    /// The newer copy of the mod, with `EDIT_CONFLICT`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<Box<EditConflict>>,
}

impl CreatorError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            conflict: None,
        }
    }

    pub fn bad_input(message: impl Into<String>) -> Self {
        Self::new(BAD_INPUT, message)
    }

    pub fn locked() -> Self {
        Self::new(LOCKED, "Creator tools are closed right now. Try again.")
    }

    pub fn unexpected() -> Self {
        Self::new(UNEXPECTED, UNEXPECTED_MESSAGE)
    }

    pub fn is(&self, code: &str) -> bool {
        self.code == code
    }
}

#[derive(Deserialize)]
struct ErrorEnvelope {
    error: ErrorDetail,
}

#[derive(Deserialize)]
struct ErrorDetail {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    details: Option<serde_json::Value>,
}

/// Where the requests go, and where the player's own sign-in is kept.
#[derive(Clone)]
pub struct CreatorServer {
    pub api_base: String,
    pub policy: ApiHostPolicy,
    pub config_dir: PathBuf,
}

/// What a request carries.
pub enum Body {
    Empty,
    Json(Vec<u8>),
    Raw {
        content_type: String,
        sha256: Option<String>,
        bytes: Vec<u8>,
    },
}

impl Body {
    pub fn json<T: Serialize>(value: &T) -> Result<Self, CreatorError> {
        serde_json::to_vec(value)
            .map(Self::Json)
            .map_err(|_| CreatorError::unexpected())
    }
}

impl CreatorServer {
    /// A request with the player's own token: the status and opening the tools, nothing else.
    pub async fn as_player<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Body,
    ) -> Result<T, CreatorError> {
        let Some(token) = account::load_bearer_token(&self.config_dir) else {
            return Err(CreatorError::new(
                SIGNIN_REQUIRED,
                "Sign in with Discord first.",
            ));
        };
        let answer = self
            .send(
                method,
                &format!("{BASE_PATH}{path}"),
                &[],
                &token,
                body,
                REQUEST_TIMEOUT,
            )
            .await;
        if answer
            .as_ref()
            .is_err_and(|error| error.is(SIGNIN_REQUIRED))
        {
            account::clear_session(&self.config_dir);
        }
        parse(&answer?)
    }

    /// A request of an admin, with the player's own token. The server decides who is one.
    pub async fn as_admin<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Body,
    ) -> Result<T, CreatorError> {
        let Some(token) = account::load_bearer_token(&self.config_dir) else {
            return Err(CreatorError::new(
                SIGNIN_REQUIRED,
                "Sign in with Discord first.",
            ));
        };
        let path = format!("{ADMIN_PATH}{path}");
        let answer = self
            .send(method, &path, &[], &token, body, REQUEST_TIMEOUT)
            .await?;
        parse(&answer)
    }

    /// A request with the creator session. The answers that mean the session is over lock the
    /// tools, unless they have been opened again since.
    pub async fn as_creator<T: DeserializeOwned>(
        &self,
        runtime: &CreatorRuntime,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        body: Body,
        timeout: Option<Duration>,
    ) -> Result<T, CreatorError> {
        let token: SessionToken = runtime.token().ok_or_else(CreatorError::locked)?;
        let answer = self
            .send(
                method,
                &format!("{BASE_PATH}{path}"),
                query,
                token.reveal(),
                body,
                timeout.unwrap_or(REQUEST_TIMEOUT),
            )
            .await;
        if let Err(error) = &answer
            && (error.is(LOCKED) || error.is(TOOLS_OFF) || error.is(SIGNIN_REQUIRED))
        {
            runtime.lock_if(&token);
        }
        parse(&answer?)
    }

    /// `DELETE session`, for a session this launcher has already forgotten.
    pub(super) async fn end_session(&self, token: &SessionToken) -> Result<Done, CreatorError> {
        let answer = self
            .send(
                Method::DELETE,
                &format!("{BASE_PATH}session"),
                &[],
                token.reveal(),
                Body::Empty,
                REQUEST_TIMEOUT,
            )
            .await?;
        parse(&answer)
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, String)],
        token: &str,
        body: Body,
        timeout: Duration,
    ) -> Result<Vec<u8>, CreatorError> {
        let mut endpoint = build_api_endpoint(&self.api_base, path, self.policy)
            .map_err(|_| CreatorError::unexpected())?;
        if !query.is_empty() {
            endpoint.query_pairs_mut().extend_pairs(query);
        }
        let client = reqwest::Client::builder()
            .timeout(timeout)
            .redirect(reqwest::redirect::Policy::none())
            .user_agent("Redline/0.1")
            .build()
            .map_err(|_| CreatorError::unexpected())?;
        let mut request = client.request(method, endpoint).bearer_auth(token);
        request = match body {
            Body::Empty => request,
            Body::Json(bytes) => request
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(bytes),
            Body::Raw {
                content_type,
                sha256,
                bytes,
            } => {
                let request = request.header(reqwest::header::CONTENT_TYPE, content_type);
                match sha256 {
                    Some(hash) => request.header("x-content-sha256", hash),
                    None => request,
                }
                .body(bytes)
            }
        };
        let offline = |_| CreatorError::new(OFFLINE, "Can't reach the Redline server right now.");
        let response = request.send().await.map_err(offline)?;
        let status = response.status();
        let bytes = account::read_capped_bytes(response)
            .await
            .map_err(|message| CreatorError::new(OFFLINE, message))?;
        if status.is_success() {
            Ok(bytes)
        } else {
            Err(read_error(status, &bytes, token))
        }
    }
}

fn parse<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, CreatorError> {
    serde_json::from_slice(bytes).map_err(|_| CreatorError::unexpected())
}

fn read_error(status: StatusCode, bytes: &[u8], token: &str) -> CreatorError {
    let Ok(envelope) = serde_json::from_slice::<ErrorEnvelope>(bytes) else {
        return CreatorError::new(
            if status.is_server_error() {
                OFFLINE
            } else {
                UNEXPECTED
            },
            UNEXPECTED_MESSAGE,
        );
    };
    let ErrorDetail {
        code,
        message,
        details,
    } = envelope.error;
    // The server never repeats a token; if it ever did, the interface must still not see it.
    let clean = |text: String, fallback: &str| {
        if text.trim().is_empty() || text.contains(token) {
            fallback.to_string()
        } else {
            text
        }
    };
    let code = clean(code, UNEXPECTED);
    let conflict = (code == EDIT_CONFLICT)
        .then(|| details.and_then(|value| serde_json::from_value(value).ok()))
        .flatten()
        .map(Box::new);
    CreatorError {
        code,
        message: clean(message, UNEXPECTED_MESSAGE),
        conflict,
    }
}
