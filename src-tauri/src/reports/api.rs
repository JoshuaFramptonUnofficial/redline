//! HTTP client for Redline's bug reports, public attachments, and support API
//! (`backend/src/routes/reports.ts`, `backend/src/routes/support.ts`).
//!
//! Every request validates its target host through
//! [`crate::catalogue::fetch::build_api_endpoint`] (`ApiHostPolicy::Strict` in
//! release, `LoopbackOnly` in dev/tests), disables HTTP redirects, enforces
//! strict timeouts and response byte caps, and appends query parameters solely
//! via `url.query_pairs_mut()`.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::time::Duration;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::catalogue::fetch::build_api_endpoint;
use crate::catalogue::is_valid_mod_id;

use super::AttachmentPreviewResult;
use super::BugReport;
use super::ClipMediaPayload;
use super::FlagReportResult;
use super::ListReportsFilter;
use super::MeTooResult;
use super::PagedBugReports;
use super::ReportCountsRecord;
use super::ReportSubject;
use super::SimilarBugReport;
use super::SubmitBugReportInput;
use super::SubmitSupportInput;
use super::attachments::MAX_CLIP_BYTES;
use super::attachments::MAX_IMAGE_BYTES;
use super::attachments::MAX_POSTER_BYTES;
use super::attachments::MultipartField;
use super::attachments::MultipartFile;
use super::attachments::detect_clip_format;
use super::attachments::detect_image_format;
use super::attachments::encode_base64;
use super::attachments::encode_data_url;
use super::attachments::encode_multipart_form_data;
use super::attachments::sanitize_file_name;
use super::is_valid_resource_id;
use super::normalize_and_validate_submit_input;

const READ_TIMEOUT: Duration = Duration::from_secs(10);
const SUBMIT_TIMEOUT: Duration = Duration::from_secs(30);
const ATTACHMENT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_JSON_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_BATCH_IDS: usize = 50;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorEnvelope {
    error: ApiErrorDetail,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorDetail {
    code: String,
    message: String,
    #[serde(default)]
    request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ReportCountsResponse {
    counts: ReportCountsRecord,
}

#[derive(Debug, Deserialize)]
struct SimilarReportsResponse {
    items: Vec<SimilarBugReport>,
}

#[derive(Debug, Deserialize)]
struct BatchReportsResponse {
    items: Vec<BugReport>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateReportResponse {
    id: String,
    status: String,
    created_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateSupportResponse {
    id: String,
    status: String,
    created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateReportJsonBody<'a> {
    subject: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    mod_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    launcher_version: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    game_build: Option<u64>,
    title: &'a str,
    description: &'a str,
    /// Left out for suggestions, which carry no steps.
    #[serde(skip_serializing_if = "Option::is_none")]
    steps: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reporter_discord: Option<&'a str>,
    /// Left out for suggestions.
    #[serde(skip_serializing_if = "Option::is_none")]
    not_working_on_build: Option<bool>,
    /// Sent only for a suggestion about a mod.
    #[serde(skip_serializing_if = "Option::is_none")]
    is_suggestion: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    show_author_name: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turnstile_token: Option<&'a str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateSupportJsonBody<'a> {
    topic: &'a str,
    description: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    contact: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turnstile_token: Option<&'a str>,
}

#[derive(Debug, Serialize)]
struct FlagBody<'a> {
    reason: &'a str,
}

/// Internal outcome of `POST /reports` before outbox queueing is applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiSubmitReportOutcome {
    Submitted {
        id: String,
        status: String,
        created_at: String,
    },
    TurnstileRequired {
        message: String,
    },
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    ValidationError {
        message: String,
        request_id: Option<String>,
    },
    Unreachable(String),
}

/// Internal outcome of `POST /support` before outbox queueing is applied.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiSubmitSupportOutcome {
    Submitted {
        id: String,
        status: String,
        created_at: String,
    },
    TurnstileRequired {
        message: String,
    },
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    ValidationError {
        message: String,
        request_id: Option<String>,
    },
    Unreachable(String),
}

/// Raw bytes and metadata downloaded from `GET /attachments/:id`.
#[derive(Debug, Clone)]
pub struct FetchedAttachment {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub file_name: String,
}

/// Validated video clip bytes downloaded from `GET /attachments/:id`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedClip {
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Redline/0.1")
        .build()
        .map_err(|error| format!("Could not prepare network client: {error}"))
}

async fn read_capped_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length()
        && len > max_bytes as u64
    {
        return Err(format!("Response exceeded the {max_bytes}-byte limit."));
    }

    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Network read failed: {error}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("Response exceeded the {max_bytes}-byte limit."));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
}

fn parse_api_error(bytes: &[u8]) -> Option<ApiErrorDetail> {
    serde_json::from_slice::<ApiErrorEnvelope>(bytes)
        .ok()
        .map(|env| env.error)
}

fn parse_disposition_filename(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let raw = headers
        .get(reqwest::header::CONTENT_DISPOSITION)
        .and_then(|value| value.to_str().ok())?;
    for part in raw.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("filename=")
            .or_else(|| trimmed.strip_prefix("FILENAME="))
        {
            let unquoted = rest.trim().trim_matches('"');
            if !unquoted.is_empty() {
                return Some(unquoted.to_string());
            }
        }
    }
    None
}

fn offline_page(filter: &ListReportsFilter) -> PagedBugReports {
    PagedBugReports {
        items: Vec::new(),
        total: 0,
        page: filter.page.unwrap_or(1).max(1),
        page_size: filter.page_size.unwrap_or(50).clamp(1, 50),
        offline: true,
    }
}

/// Fetches public bug reports via `GET /reports` or `GET /reports/:modId`.
/// Returns an `offline: true` empty page gracefully when the server cannot be reached.
pub async fn list_reports(
    api_base: &str,
    policy: ApiHostPolicy,
    filter: &ListReportsFilter,
) -> PagedBugReports {
    list_reports_with_auth(api_base, policy, filter, None).await
}

/// Fetches public bug reports via `GET /reports` or `GET /reports/:modId`, attaching
/// an optional player Bearer token so responses include `isMine`.
pub async fn list_reports_with_auth(
    api_base: &str,
    policy: ApiHostPolicy,
    filter: &ListReportsFilter,
    bearer_token: Option<&str>,
) -> PagedBugReports {
    let is_launcher_filter = filter.subject.is_some_and(ReportSubject::is_about_launcher);
    let single_mod = if is_launcher_filter {
        None
    } else {
        filter
            .mod_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
    };

    let mut endpoint = if let Some(mod_id) = single_mod {
        if !is_valid_mod_id(mod_id) {
            return PagedBugReports {
                items: Vec::new(),
                total: 0,
                page: filter.page.unwrap_or(1).max(1),
                page_size: filter.page_size.unwrap_or(50).clamp(1, 50),
                offline: false,
            };
        }
        match build_api_endpoint(api_base, &format!("/reports/{mod_id}"), policy) {
            Ok(url) => url,
            Err(_) => return offline_page(filter),
        }
    } else {
        match build_api_endpoint(api_base, "/reports", policy) {
            Ok(url) => url,
            Err(_) => return offline_page(filter),
        }
    };

    {
        let mut pairs = endpoint.query_pairs_mut();
        if single_mod.is_none()
            && let Some(subject) = filter.subject
        {
            pairs.append_pair("subject", subject.as_str());
        }
        if single_mod.is_none()
            && !is_launcher_filter
            && let Some(mod_ids) = filter.mod_ids.as_ref()
        {
            let valid_ids: Vec<&str> = mod_ids
                .iter()
                .map(|id| id.trim())
                .filter(|id| is_valid_mod_id(id))
                .take(50)
                .collect();
            if valid_ids.is_empty() {
                return PagedBugReports {
                    items: Vec::new(),
                    total: 0,
                    page: filter.page.unwrap_or(1).max(1),
                    page_size: filter.page_size.unwrap_or(50).clamp(1, 50),
                    offline: false,
                };
            }
            pairs.append_pair("modIds", &valid_ids.join(","));
        }
        if let Some(status) = filter.status {
            pairs.append_pair("status", status.as_str());
        }
        if let Some(sort) = filter.sort {
            pairs.append_pair("sort", sort.as_str());
        }
        if let Some(include_game_bugs) = filter.include_game_bugs {
            pairs.append_pair(
                "includeGameBugs",
                if include_game_bugs { "true" } else { "false" },
            );
        }
        if filter.suggestions_only == Some(true) {
            pairs.append_pair("suggestionsOnly", "true");
        }
        if let Some(page) = filter.page {
            pairs.append_pair("page", &page.max(1).to_string());
        }
        if let Some(page_size) = filter.page_size {
            pairs.append_pair("pageSize", &page_size.clamp(1, 50).to_string());
        }
    }

    let Ok(client) = build_http_client(READ_TIMEOUT) else {
        return offline_page(filter);
    };
    let mut req = client.get(endpoint);
    if let Some(token) = bearer_token {
        req = req.bearer_auth(token);
    }
    let Ok(response) = req.send().await else {
        return offline_page(filter);
    };
    if !response.status().is_success() {
        return offline_page(filter);
    }
    let Ok(bytes) = read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await else {
        return offline_page(filter);
    };
    match serde_json::from_slice::<PagedBugReports>(&bytes) {
        Ok(mut parsed) => {
            parsed.offline = false;
            parsed
        }
        Err(_) => offline_page(filter),
    }
}

/// Fetches open + known public report counts per mod (`GET /reports/counts`).
/// Returns `{}` gracefully when offline.
pub async fn fetch_report_counts(api_base: &str, policy: ApiHostPolicy) -> ReportCountsRecord {
    let Ok(endpoint) = build_api_endpoint(api_base, "/reports/counts", policy) else {
        return BTreeMap::new();
    };
    let Ok(client) = build_http_client(READ_TIMEOUT) else {
        return BTreeMap::new();
    };
    let Ok(response) = client.get(endpoint).send().await else {
        return BTreeMap::new();
    };
    if !response.status().is_success() {
        return BTreeMap::new();
    }
    let Ok(bytes) = read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await else {
        return BTreeMap::new();
    };
    serde_json::from_slice::<ReportCountsResponse>(&bytes)
        .map(|parsed| parsed.counts)
        .unwrap_or_default()
}

/// Searches similar open/known bug reports for either a mod
/// (`GET /reports/:modId/similar`) or Redline (`GET /reports/redline/similar`).
/// Returns an empty list gracefully when offline or if the query is too short.
pub async fn find_similar_reports(
    api_base: &str,
    policy: ApiHostPolicy,
    subject: ReportSubject,
    mod_id: Option<&str>,
    query: &str,
    limit: Option<u32>,
) -> Vec<SimilarBugReport> {
    let trimmed_query = query.trim();
    if trimmed_query.len() < 2 {
        return Vec::new();
    }
    let path = match subject {
        ReportSubject::Launcher => "/reports/redline/similar".to_string(),
        // Suggestions have no similar-report search.
        ReportSubject::Suggestion => return Vec::new(),
        ReportSubject::Mod => {
            let trimmed_mod = mod_id.map(str::trim).unwrap_or("");
            if !is_valid_mod_id(trimmed_mod) {
                return Vec::new();
            }
            format!("/reports/{trimmed_mod}/similar")
        }
    };
    let Ok(mut endpoint) = build_api_endpoint(api_base, &path, policy) else {
        return Vec::new();
    };
    {
        let mut pairs = endpoint.query_pairs_mut();
        pairs.append_pair("q", trimmed_query);
        if let Some(lim) = limit {
            pairs.append_pair("limit", &lim.clamp(1, 10).to_string());
        }
    }

    let Ok(client) = build_http_client(READ_TIMEOUT) else {
        return Vec::new();
    };
    let Ok(response) = client.get(endpoint).send().await else {
        return Vec::new();
    };
    if !response.status().is_success() {
        return Vec::new();
    }
    let Ok(bytes) = read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await else {
        return Vec::new();
    };
    serde_json::from_slice::<SimilarReportsResponse>(&bytes)
        .map(|parsed| parsed.items)
        .unwrap_or_default()
}

/// Fetches live bug report details for `ids` via `GET /reports/batch?ids=...`,
/// chunking automatically into batches of at most 50 IDs and preserving order.
pub async fn fetch_reports_batch(
    api_base: &str,
    policy: ApiHostPolicy,
    ids: &[String],
) -> Result<Vec<BugReport>, String> {
    fetch_reports_batch_with_auth(api_base, policy, ids, None).await
}

/// Fetches live bug report details via `GET /reports/batch?ids=...` with optional player auth.
pub async fn fetch_reports_batch_with_auth(
    api_base: &str,
    policy: ApiHostPolicy,
    ids: &[String],
    bearer_token: Option<&str>,
) -> Result<Vec<BugReport>, String> {
    let mut unique_ids: Vec<String> = Vec::new();
    for raw in ids {
        let trimmed = raw.trim();
        if is_valid_resource_id(trimmed) && !unique_ids.iter().any(|existing| existing == trimmed) {
            unique_ids.push(trimmed.to_string());
        }
    }
    if unique_ids.is_empty() {
        return Ok(Vec::new());
    }

    let client = build_http_client(READ_TIMEOUT)?;
    let mut by_id: HashMap<String, BugReport> = HashMap::new();

    for chunk in unique_ids.chunks(MAX_BATCH_IDS) {
        let mut endpoint = build_api_endpoint(api_base, "/reports/batch", policy)?;
        {
            let mut pairs = endpoint.query_pairs_mut();
            pairs.append_pair("ids", &chunk.join(","));
        }

        let mut req = client.get(endpoint);
        if let Some(token) = bearer_token {
            req = req.bearer_auth(token);
        }
        let response = req
            .send()
            .await
            .map_err(|_| "Can't reach the bug reports server.".to_string())?;
        if !response.status().is_success() {
            return Err("Can't reach the bug reports server.".to_string());
        }
        let bytes = read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await?;
        let parsed: BatchReportsResponse = serde_json::from_slice(&bytes)
            .map_err(|_| "The bug reports server sent an unexpected response.".to_string())?;
        for report in parsed.items {
            by_id.insert(report.id.clone(), report);
        }
    }

    let mut ordered = Vec::with_capacity(by_id.len());
    for id in unique_ids {
        if let Some(report) = by_id.remove(&id) {
            ordered.push(report);
        }
    }
    Ok(ordered)
}

/// Sends a bug report to `POST /reports` (JSON when no files are attached, or
/// pure-Rust RFC 7578 `multipart/form-data` when screenshots, clip, or log are attached).
pub async fn send_bug_report(
    api_base: &str,
    policy: ApiHostPolicy,
    input: &SubmitBugReportInput,
    files: &[MultipartFile],
) -> ApiSubmitReportOutcome {
    send_bug_report_with_auth(api_base, policy, input, files, None).await
}

/// Sends a bug report to `POST /reports` with optional player Bearer authentication.
pub async fn send_bug_report_with_auth(
    api_base: &str,
    policy: ApiHostPolicy,
    input: &SubmitBugReportInput,
    files: &[MultipartFile],
    bearer_token: Option<&str>,
) -> ApiSubmitReportOutcome {
    let normalized = match normalize_and_validate_submit_input(input.clone()) {
        Ok(valid) => valid,
        Err(message) => {
            return ApiSubmitReportOutcome::ValidationError {
                message,
                request_id: None,
            };
        }
    };

    let endpoint = match build_api_endpoint(api_base, "/reports", policy) {
        Ok(url) => url,
        Err(reason) => return ApiSubmitReportOutcome::Unreachable(reason),
    };
    let client = match build_http_client(SUBMIT_TIMEOUT) {
        Ok(client) => client,
        Err(reason) => return ApiSubmitReportOutcome::Unreachable(reason),
    };

    let is_suggestion = normalized.subject == ReportSubject::Suggestion || normalized.is_suggestion;
    let mod_id_opt = normalized.mod_id.as_deref();
    let launcher_version_opt = normalized.launcher_version.as_deref();
    let version_opt = normalized
        .version
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let discord_opt = normalized
        .reporter_discord
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let turnstile_opt = normalized
        .turnstile_token
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let (content_type, body) = if files.is_empty() {
        let payload = CreateReportJsonBody {
            subject: normalized.subject.as_str(),
            mod_id: mod_id_opt,
            launcher_version: launcher_version_opt,
            version: version_opt,
            game_build: normalized.game_build,
            title: &normalized.title,
            description: &normalized.description,
            steps: (!is_suggestion).then_some(normalized.steps.as_str()),
            reporter_discord: discord_opt,
            not_working_on_build: (!is_suggestion).then_some(normalized.not_working_on_build),
            is_suggestion: normalized.is_suggestion.then_some(true),
            show_author_name: normalized.show_author_name,
            turnstile_token: turnstile_opt,
        };
        match serde_json::to_vec(&payload) {
            Ok(bytes) => ("application/json".to_string(), bytes),
            Err(_) => {
                return ApiSubmitReportOutcome::ValidationError {
                    message: "Could not encode the bug report.".to_string(),
                    request_id: None,
                };
            }
        }
    } else {
        let mut fields = vec![
            MultipartField {
                name: "subject".to_string(),
                value: normalized.subject.as_str().to_string(),
            },
            MultipartField {
                name: "title".to_string(),
                value: normalized.title.clone(),
            },
            MultipartField {
                name: "description".to_string(),
                value: normalized.description.clone(),
            },
        ];
        if !is_suggestion {
            fields.push(MultipartField {
                name: "steps".to_string(),
                value: normalized.steps.clone(),
            });
            fields.push(MultipartField {
                name: "notWorkingOnBuild".to_string(),
                value: if normalized.not_working_on_build {
                    "true".to_string()
                } else {
                    "false".to_string()
                },
            });
        }
        if normalized.is_suggestion {
            fields.push(MultipartField {
                name: "isSuggestion".to_string(),
                value: "true".to_string(),
            });
        }
        if let Some(mod_id) = mod_id_opt {
            fields.push(MultipartField {
                name: "modId".to_string(),
                value: mod_id.to_string(),
            });
        }
        if let Some(launcher_version) = launcher_version_opt {
            fields.push(MultipartField {
                name: "launcherVersion".to_string(),
                value: launcher_version.to_string(),
            });
        }
        if let Some(game_build) = normalized.game_build {
            fields.push(MultipartField {
                name: "gameBuild".to_string(),
                value: game_build.to_string(),
            });
        }
        if let Some(version) = version_opt {
            fields.push(MultipartField {
                name: "version".to_string(),
                value: version.to_string(),
            });
        }
        if let Some(discord) = discord_opt {
            fields.push(MultipartField {
                name: "reporterDiscord".to_string(),
                value: discord.to_string(),
            });
        }
        if let Some(show_author) = normalized.show_author_name {
            fields.push(MultipartField {
                name: "showAuthorName".to_string(),
                value: if show_author {
                    "true".to_string()
                } else {
                    "false".to_string()
                },
            });
        }
        if let Some(token) = turnstile_opt {
            fields.push(MultipartField {
                name: "turnstileToken".to_string(),
                value: token.to_string(),
            });
        }
        encode_multipart_form_data(&fields, files)
    };

    let mut req = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body);
    if let Some(token) = bearer_token {
        req = req.bearer_auth(token);
    }
    let response = match req.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return ApiSubmitReportOutcome::Unreachable(
                "Can't reach the bug reports server.".to_string(),
            );
        }
    };

    let status = response.status();
    let retry_after_secs = parse_retry_after(response.headers());
    let resp_bytes = match read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(reason) => return ApiSubmitReportOutcome::Unreachable(reason),
    };

    if status.is_success() {
        return match serde_json::from_slice::<CreateReportResponse>(&resp_bytes) {
            Ok(created) => ApiSubmitReportOutcome::Submitted {
                id: created.id,
                status: created.status,
                created_at: created.created_at,
            },
            Err(_) => ApiSubmitReportOutcome::ValidationError {
                message: "The server returned an unexpected response.".to_string(),
                request_id: None,
            },
        };
    }

    if status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT {
        return ApiSubmitReportOutcome::Unreachable(
            "The bug reports server is temporarily unavailable.".to_string(),
        );
    }

    let api_error = parse_api_error(&resp_bytes);
    let (code, message, request_id) = match api_error {
        Some(detail) => (detail.code, detail.message, detail.request_id),
        None => (
            String::new(),
            format!("The server rejected the report (HTTP {}).", status.as_u16()),
            None,
        ),
    };

    if status == reqwest::StatusCode::FORBIDDEN && code == "TURNSTILE_FAILED" {
        return ApiSubmitReportOutcome::TurnstileRequired { message };
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS || code == "RATE_LIMITED" {
        return ApiSubmitReportOutcome::RateLimited {
            message,
            retry_after_secs,
        };
    }

    ApiSubmitReportOutcome::ValidationError {
        message,
        request_id,
    }
}

/// Sends `POST /reports/:id/me-too` and returns the updated counter.
pub async fn send_me_too(
    api_base: &str,
    policy: ApiHostPolicy,
    report_id: &str,
) -> Result<MeTooResult, String> {
    let trimmed = report_id.trim();
    if !is_valid_resource_id(trimmed) {
        return Err("Invalid report ID.".to_string());
    }
    let endpoint = build_api_endpoint(api_base, &format!("/reports/{trimmed}/me-too"), policy)?;
    let client = build_http_client(READ_TIMEOUT)?;
    let response = client
        .post(endpoint)
        .send()
        .await
        .map_err(|_| "Can't reach the bug reports server.".to_string())?;
    let status = response.status();
    let bytes = read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await?;
    if !status.is_success() {
        let message = parse_api_error(&bytes)
            .map(|e| e.message)
            .unwrap_or_else(|| "Could not record 'Me too' right now.".to_string());
        return Err(message);
    }
    serde_json::from_slice::<MeTooResult>(&bytes)
        .map_err(|_| "The server returned an unexpected response.".to_string())
}

/// Sends `POST /reports/:id/flag` with `{ reason }`.
pub async fn send_flag_report(
    api_base: &str,
    policy: ApiHostPolicy,
    report_id: &str,
    reason: &str,
) -> FlagReportResult {
    let trimmed_id = report_id.trim();
    if !is_valid_resource_id(trimmed_id) {
        return FlagReportResult::Failed {
            message: "Invalid report ID.".to_string(),
        };
    }
    let trimmed_reason = reason.trim();
    if trimmed_reason.is_empty() || trimmed_reason.len() > 500 {
        return FlagReportResult::Failed {
            message: "Describe briefly why this post should be reviewed (1 to 500 characters)."
                .to_string(),
        };
    }

    let Ok(endpoint) = build_api_endpoint(api_base, &format!("/reports/{trimmed_id}/flag"), policy)
    else {
        return FlagReportResult::Failed {
            message: "Can't reach the bug reports server.".to_string(),
        };
    };
    let Ok(client) = build_http_client(READ_TIMEOUT) else {
        return FlagReportResult::Failed {
            message: "Could not prepare network request.".to_string(),
        };
    };
    let Ok(body) = serde_json::to_vec(&FlagBody {
        reason: trimmed_reason,
    }) else {
        return FlagReportResult::Failed {
            message: "Could not encode the flag request.".to_string(),
        };
    };

    let response = match client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(_) => {
            return FlagReportResult::Failed {
                message: "Can't reach the bug reports server.".to_string(),
            };
        }
    };

    let status = response.status();
    let retry_after_secs = parse_retry_after(response.headers());
    let bytes = match read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(message) => return FlagReportResult::Failed { message },
    };

    if status.is_success() {
        return FlagReportResult::Flagged;
    }

    let api_error = parse_api_error(&bytes);
    let (code, message) = match api_error {
        Some(detail) => (detail.code, detail.message),
        None => (
            String::new(),
            "Could not report this post right now.".to_string(),
        ),
    };

    if status == reqwest::StatusCode::TOO_MANY_REQUESTS || code == "RATE_LIMITED" {
        return FlagReportResult::RateLimited {
            message,
            retry_after_secs,
        };
    }

    FlagReportResult::Failed { message }
}

/// Downloads a public attachment from `GET /attachments/:id` with a strict byte cap.
pub async fn fetch_attachment_bytes(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
    max_bytes: usize,
) -> Result<FetchedAttachment, String> {
    let trimmed = attachment_id.trim();
    if !is_valid_resource_id(trimmed) {
        return Err("Invalid attachment ID.".to_string());
    }
    let endpoint = build_api_endpoint(api_base, &format!("/attachments/{trimmed}"), policy)?;
    let client = build_http_client(ATTACHMENT_TIMEOUT)?;
    let response = client
        .get(endpoint)
        .send()
        .await
        .map_err(|_| "Can't reach the attachments server.".to_string())?;
    if !response.status().is_success() {
        return Err("Attachment could not be loaded.".to_string());
    }

    let header_mime = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/octet-stream")
        .split(';')
        .next()
        .unwrap_or("application/octet-stream")
        .trim()
        .to_string();
    let header_name = parse_disposition_filename(response.headers());

    let bytes = read_capped_bytes(response, max_bytes).await?;
    if bytes.is_empty() {
        return Err("Attachment file was empty.".to_string());
    }

    // Prefer magic-byte detected extension when sanitizing the suggested filename.
    let inferred_ext = detect_image_format(&bytes)
        .map(|fmt| fmt.extension())
        .or_else(|| detect_clip_format(&bytes).map(|fmt| fmt.extension()));
    let raw_name = header_name.unwrap_or_else(|| format!("attachment-{trimmed}"));
    let file_name = sanitize_file_name(&raw_name, inferred_ext);

    Ok(FetchedAttachment {
        bytes,
        content_type: header_mime,
        file_name,
    })
}

/// Fetches a public image attachment via `GET /attachments/:id`, validates its
/// magic bytes and 5 MiB limit, and encodes it as a `data:<mime>;base64,...` URI
/// so it renders cleanly inside the locked F13 CSP.
pub async fn fetch_attachment_preview(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
) -> Option<AttachmentPreviewResult> {
    let fetched = fetch_attachment_bytes(api_base, policy, attachment_id, MAX_IMAGE_BYTES)
        .await
        .ok()?;
    let fmt = detect_image_format(&fetched.bytes)?;
    let content_type = fmt.content_type().to_string();
    let data_url = encode_data_url(&content_type, &fetched.bytes);
    Some(AttachmentPreviewResult {
        content_type,
        data_url,
    })
}

/// Fetches a public clip poster thumbnail via `GET /attachments/:id/poster` with
/// strict host policy, no redirects, a 1 MiB cap, and image magic-byte validation
/// (WebP/PNG/JPEG), returning a safe `data:<mime>;base64,...` URI.
pub async fn fetch_attachment_poster(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
) -> Option<AttachmentPreviewResult> {
    let trimmed = attachment_id.trim();
    if !is_valid_resource_id(trimmed) {
        return None;
    }
    let endpoint =
        build_api_endpoint(api_base, &format!("/attachments/{trimmed}/poster"), policy).ok()?;
    let client = build_http_client(ATTACHMENT_TIMEOUT).ok()?;
    let response = client.get(endpoint).send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let bytes = read_capped_bytes(response, MAX_POSTER_BYTES).await.ok()?;
    if bytes.is_empty() {
        return None;
    }
    let fmt = detect_image_format(&bytes)?;
    let content_type = fmt.content_type().to_string();
    let data_url = encode_data_url(&content_type, &bytes);
    Some(AttachmentPreviewResult {
        content_type,
        data_url,
    })
}

/// Fetches a sanitized public clip via `GET /attachments/:id` with strict host
/// policy, no redirects, a hard 15 MiB cap, `Content-Type` verification
/// (`video/mp4` or `video/webm`), and container magic-byte verification.
pub async fn fetch_sanitized_clip_bytes(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
) -> Result<FetchedClip, String> {
    let fetched = fetch_attachment_bytes(api_base, policy, attachment_id, MAX_CLIP_BYTES).await?;
    let is_video_mime = fetched.content_type.eq_ignore_ascii_case("video/mp4")
        || fetched.content_type.eq_ignore_ascii_case("video/webm");
    if !is_video_mime {
        return Err("Clip has an unsupported media type.".to_string());
    }
    let fmt = detect_clip_format(&fetched.bytes)
        .ok_or_else(|| "Clip failed container validation.".to_string())?;
    if !fetched
        .content_type
        .eq_ignore_ascii_case(fmt.content_type())
    {
        return Err("Clip media type does not match its file format.".to_string());
    }
    Ok(FetchedClip {
        mime_type: fmt.content_type().to_string(),
        bytes: fetched.bytes,
    })
}

/// Fetches and validates a sanitized clip and encodes it for Tauri IPC transfer.
pub async fn fetch_sanitized_clip(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
) -> Option<ClipMediaPayload> {
    let clip = fetch_sanitized_clip_bytes(api_base, policy, attachment_id)
        .await
        .ok()?;
    Some(ClipMediaPayload {
        mime_type: clip.mime_type,
        base64: encode_base64(&clip.bytes),
    })
}

/// Downloads a public attachment (up to 15 MiB) for safe saving via `rfd::AsyncFileDialog`.
pub async fn fetch_attachment_for_save(
    api_base: &str,
    policy: ApiHostPolicy,
    attachment_id: &str,
) -> Result<FetchedAttachment, String> {
    fetch_attachment_bytes(api_base, policy, attachment_id, MAX_CLIP_BYTES).await
}

/// Sends a support request to `POST /support`.
pub async fn send_support_request(
    api_base: &str,
    policy: ApiHostPolicy,
    input: &SubmitSupportInput,
) -> ApiSubmitSupportOutcome {
    send_support_request_with_auth(api_base, policy, input, None).await
}

/// Sends a support request to `POST /support` with optional player Bearer authentication.
pub async fn send_support_request_with_auth(
    api_base: &str,
    policy: ApiHostPolicy,
    input: &SubmitSupportInput,
    bearer_token: Option<&str>,
) -> ApiSubmitSupportOutcome {
    let endpoint = match build_api_endpoint(api_base, "/support", policy) {
        Ok(url) => url,
        Err(reason) => return ApiSubmitSupportOutcome::Unreachable(reason),
    };
    let client = match build_http_client(SUBMIT_TIMEOUT) {
        Ok(client) => client,
        Err(reason) => return ApiSubmitSupportOutcome::Unreachable(reason),
    };

    let contact_opt = input
        .contact
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let turnstile_opt = input
        .turnstile_token
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());

    let body = match serde_json::to_vec(&CreateSupportJsonBody {
        topic: input.topic.as_str(),
        description: &input.description,
        contact: contact_opt,
        turnstile_token: turnstile_opt,
    }) {
        Ok(bytes) => bytes,
        Err(_) => {
            return ApiSubmitSupportOutcome::ValidationError {
                message: "Could not encode the support request.".to_string(),
                request_id: None,
            };
        }
    };

    let mut req = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body);
    if let Some(token) = bearer_token {
        req = req.bearer_auth(token);
    }
    let response = match req.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return ApiSubmitSupportOutcome::Unreachable(
                "Can't reach the support server.".to_string(),
            );
        }
    };

    let status = response.status();
    let retry_after_secs = parse_retry_after(response.headers());
    let resp_bytes = match read_capped_bytes(response, MAX_JSON_RESPONSE_BYTES).await {
        Ok(bytes) => bytes,
        Err(reason) => return ApiSubmitSupportOutcome::Unreachable(reason),
    };

    if status.is_success() {
        return match serde_json::from_slice::<CreateSupportResponse>(&resp_bytes) {
            Ok(created) => ApiSubmitSupportOutcome::Submitted {
                id: created.id,
                status: created.status,
                created_at: created.created_at,
            },
            Err(_) => ApiSubmitSupportOutcome::ValidationError {
                message: "The server returned an unexpected response.".to_string(),
                request_id: None,
            },
        };
    }

    if status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT {
        return ApiSubmitSupportOutcome::Unreachable(
            "The support server is temporarily unavailable.".to_string(),
        );
    }

    let api_error = parse_api_error(&resp_bytes);
    let (code, message, request_id) = match api_error {
        Some(detail) => (detail.code, detail.message, detail.request_id),
        None => (
            String::new(),
            format!(
                "The server rejected the support request (HTTP {}).",
                status.as_u16()
            ),
            None,
        ),
    };

    if status == reqwest::StatusCode::FORBIDDEN && code == "TURNSTILE_FAILED" {
        return ApiSubmitSupportOutcome::TurnstileRequired { message };
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS || code == "RATE_LIMITED" {
        return ApiSubmitSupportOutcome::RateLimited {
            message,
            retry_after_secs,
        };
    }

    ApiSubmitSupportOutcome::ValidationError {
        message,
        request_id,
    }
}
