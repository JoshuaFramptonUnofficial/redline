//! Bug reports board, anonymous report submission, attachments, scrubbed recent
//! game log, durable offline outbox, and Support requests (Plan 8; FIRST-BUILD-SPEC
//! F9, F13, F15).
//!
//! Every serialization type in this module matches `src/bridge/types.ts`
//! (`ReportsBridge` and `SupportBridge`) field-for-field in camelCase.

pub mod api;
pub mod attachments;
pub mod cache;
pub mod outbox;
pub mod scrub;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::state;

use self::attachments::MultipartFile;
use self::attachments::StagedDraftAttachment;
use self::scrub::StagedLog;

/// In-memory holder for staged draft attachments, staged scrubbed game log,
/// and an async mutex serializing durable outbox mutations. Never stores or
/// accepts filesystem paths from the WebView (F13).
pub struct ReportsRuntime {
    next_id: AtomicU64,
    draft_attachments: Mutex<Vec<StagedDraftAttachment>>,
    staged_log: Mutex<Option<StagedLog>>,
    staged_launcher_log: Mutex<Option<StagedLog>>,
    outbox_lock: tokio::sync::Mutex<()>,
}

impl Default for ReportsRuntime {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            draft_attachments: Mutex::new(Vec::new()),
            staged_log: Mutex::new(None),
            staged_launcher_log: Mutex::new(None),
            outbox_lock: tokio::sync::Mutex::new(()),
        }
    }
}

impl ReportsRuntime {
    /// Generates a fresh opaque attachment ID (`draft-1`, `draft-2`, ...).
    pub fn next_draft_id(&self) -> String {
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed);
        format!("draft-{seq}")
    }

    /// Returns snapshots of all currently staged draft attachments.
    pub fn list_draft_attachments(&self) -> Result<Vec<DraftAttachment>, String> {
        let guard = self
            .draft_attachments
            .lock()
            .map_err(|_| "Draft attachment state lock failed.".to_string())?;
        Ok(guard.iter().map(StagedDraftAttachment::to_public).collect())
    }

    /// Removes a single staged draft attachment by opaque ID and returns the remaining list.
    pub fn remove_draft_attachment(
        &self,
        attachment_id: &str,
    ) -> Result<Vec<DraftAttachment>, String> {
        let mut guard = self
            .draft_attachments
            .lock()
            .map_err(|_| "Draft attachment state lock failed.".to_string())?;
        guard.retain(|item| item.id != attachment_id);
        Ok(guard.iter().map(StagedDraftAttachment::to_public).collect())
    }

    /// Clears all staged draft attachments and any staged logs from memory.
    pub fn clear_draft_attachments(&self) -> Result<(), String> {
        {
            let mut guard = self
                .draft_attachments
                .lock()
                .map_err(|_| "Draft attachment state lock failed.".to_string())?;
            guard.clear();
        }
        {
            let mut log_guard = self
                .staged_log
                .lock()
                .map_err(|_| "Staged log state lock failed.".to_string())?;
            *log_guard = None;
        }
        {
            let mut launcher_guard = self
                .staged_launcher_log
                .lock()
                .map_err(|_| "Staged launcher log state lock failed.".to_string())?;
            *launcher_guard = None;
        }
        Ok(())
    }

    /// Stores a newly prepared scrubbed game log in memory.
    pub(crate) fn set_staged_log(&self, log: Option<StagedLog>) -> Result<(), String> {
        let mut guard = self
            .staged_log
            .lock()
            .map_err(|_| "Staged log state lock failed.".to_string())?;
        *guard = log;
        Ok(())
    }

    /// Stores a newly prepared scrubbed launcher log (`redline.log`) in memory.
    pub(crate) fn set_staged_launcher_log(&self, log: Option<StagedLog>) -> Result<(), String> {
        let mut guard = self
            .staged_launcher_log
            .lock()
            .map_err(|_| "Staged launcher log state lock failed.".to_string())?;
        *guard = log;
        Ok(())
    }

    /// Copies the requested staged attachments and optional staged logs into
    /// multipart upload parts without removing them from memory (so a failed or
    /// Turnstile-challenged submission keeps the user's draft intact).
    pub(crate) fn snapshot_upload_files(
        &self,
        attachment_ids: &[String],
        attach_log: bool,
        attach_launcher_log: bool,
    ) -> Result<(Vec<MultipartFile>, bool, bool), String> {
        let mut files = Vec::new();
        {
            let guard = self
                .draft_attachments
                .lock()
                .map_err(|_| "Draft attachment state lock failed.".to_string())?;
            for requested_id in attachment_ids {
                if let Some(found) = guard.iter().find(|item| &item.id == requested_id) {
                    files.push(MultipartFile {
                        field_name: found.kind.multipart_field_name().to_string(),
                        file_name: found.file_name.clone(),
                        content_type: found.content_type.clone(),
                        bytes: found.bytes.clone(),
                    });
                }
            }
        }

        let mut has_log = false;
        if attach_log {
            let guard = self
                .staged_log
                .lock()
                .map_err(|_| "Staged log state lock failed.".to_string())?;
            if let Some(log) = guard.as_ref() {
                files.push(MultipartFile {
                    field_name: "log".to_string(),
                    file_name: log.file_name.clone(),
                    content_type: "text/plain; charset=utf-8".to_string(),
                    bytes: log.bytes.clone(),
                });
                has_log = true;
            }
        }

        let mut has_launcher_log = false;
        if attach_launcher_log {
            let guard = self
                .staged_launcher_log
                .lock()
                .map_err(|_| "Staged launcher log state lock failed.".to_string())?;
            if let Some(log) = guard.as_ref() {
                files.push(MultipartFile {
                    field_name: "launcherLog".to_string(),
                    file_name: log.file_name.clone(),
                    content_type: "text/plain; charset=utf-8".to_string(),
                    bytes: log.bytes.clone(),
                });
                has_launcher_log = true;
            }
        }

        Ok((files, has_log, has_launcher_log))
    }

    /// Removes consumed draft attachments (and staged logs when attached) once a
    /// report has been accepted by the server or safely queued in the outbox.
    pub(crate) fn consume_draft_items(
        &self,
        attachment_ids: &[String],
        consumed_log: bool,
        consumed_launcher_log: bool,
    ) -> Result<(), String> {
        if !attachment_ids.is_empty() {
            let mut guard = self
                .draft_attachments
                .lock()
                .map_err(|_| "Draft attachment state lock failed.".to_string())?;
            guard.retain(|item| !attachment_ids.iter().any(|id| id == &item.id));
        }
        if consumed_log {
            let mut guard = self
                .staged_log
                .lock()
                .map_err(|_| "Staged log state lock failed.".to_string())?;
            *guard = None;
        }
        if consumed_launcher_log {
            let mut guard = self
                .staged_launcher_log
                .lock()
                .map_err(|_| "Staged launcher log state lock failed.".to_string())?;
            *guard = None;
        }
        Ok(())
    }

    pub(crate) async fn lock_outbox(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.outbox_lock.lock().await
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReportSubject {
    #[default]
    Mod,
    Launcher,
    Suggestion,
}

impl ReportSubject {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mod => "mod",
            Self::Launcher => "launcher",
            Self::Suggestion => "suggestion",
        }
    }

    /// True for the subjects that are about Redline itself rather than a mod
    /// (no mod ID, carries the launcher version).
    pub fn is_about_launcher(self) -> bool {
        matches!(self, Self::Launcher | Self::Suggestion)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReportStatus {
    Open,
    Known,
    Fixed,
}

impl ReportStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Known => "known",
            Self::Fixed => "fixed",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportKnownKind {
    Accepted,
    WontFix,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportSort {
    Newest,
    Oldest,
    MeToo,
}

impl ReportSort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Newest => "newest",
            Self::Oldest => "oldest",
            Self::MeToo => "me_too",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DraftAttachmentKind {
    Image,
    Clip,
}

impl DraftAttachmentKind {
    pub fn multipart_field_name(self) -> &'static str {
        match self {
            Self::Image => "images",
            Self::Clip => "clip",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicReportAttachment {
    pub id: String,
    pub kind: DraftAttachmentKind,
    pub file_name: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub url: String,
    #[serde(default)]
    pub sanitized: bool,
    #[serde(default)]
    pub poster_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BugReport {
    pub id: String,
    #[serde(default)]
    pub subject: ReportSubject,
    #[serde(default)]
    pub mod_id: Option<String>,
    #[serde(default)]
    pub launcher_version: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub game_build: Option<u64>,
    pub title: String,
    pub description: String,
    pub steps: String,
    pub reporter_discord: Option<String>,
    pub status: ReportStatus,
    #[serde(default)]
    pub known_kind: Option<ReportKnownKind>,
    #[serde(default)]
    pub fixed_in_version: Option<String>,
    #[serde(default)]
    pub is_game_bug: bool,
    /// An idea for the mod it names, not a bug.
    #[serde(default)]
    pub is_suggestion: bool,
    #[serde(default)]
    pub not_working_on_build: bool,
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
    pub author_display_name: Option<String>,
    #[serde(default)]
    pub edited_at: Option<String>,
    #[serde(default)]
    pub is_mine: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub attachments: Vec<PublicReportAttachment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagedBugReports {
    pub items: Vec<BugReport>,
    pub total: u64,
    pub page: u32,
    pub page_size: u32,
    #[serde(default)]
    pub offline: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimilarBugReport {
    pub id: String,
    pub title: String,
    pub status: ReportStatus,
    pub me_too_count: u64,
    pub created_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListReportsFilter {
    #[serde(default)]
    pub subject: Option<ReportSubject>,
    #[serde(default)]
    pub mod_id: Option<String>,
    #[serde(default)]
    pub mod_ids: Option<Vec<String>>,
    #[serde(default)]
    pub status: Option<ReportStatus>,
    #[serde(default)]
    pub sort: Option<ReportSort>,
    #[serde(default)]
    pub include_game_bugs: Option<bool>,
    /// Only suggestions: the general ones and the ones about a mod.
    #[serde(default)]
    pub suggestions_only: Option<bool>,
    #[serde(default)]
    pub page: Option<u32>,
    #[serde(default)]
    pub page_size: Option<u32>,
}

pub type ReportCountsRecord = BTreeMap<String, u64>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftAttachment {
    pub id: String,
    pub kind: DraftAttachmentKind,
    pub file_name: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub preview_data_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickAttachmentsResult {
    pub attachments: Vec<DraftAttachment>,
    pub rejected_reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRedactionCounts {
    pub usernames: u32,
    pub steam_ids: u32,
    pub emails: u32,
    pub ips: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedLogSummary {
    pub available: bool,
    pub file_name: Option<String>,
    pub size_bytes: u64,
    pub line_count: u64,
    pub truncated: bool,
    pub redactions: LogRedactionCounts,
    pub preview_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitBugReportInput {
    #[serde(default)]
    pub subject: ReportSubject,
    #[serde(default)]
    pub mod_id: Option<String>,
    #[serde(default)]
    pub launcher_version: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub game_build: Option<u64>,
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub steps: String,
    #[serde(default)]
    pub reporter_discord: Option<String>,
    #[serde(default)]
    pub not_working_on_build: bool,
    /// Mod reports only: an idea for the mod.
    #[serde(default)]
    pub is_suggestion: bool,
    #[serde(default)]
    pub attachment_ids: Vec<String>,
    #[serde(default)]
    pub attach_log: bool,
    #[serde(default)]
    pub attach_launcher_log: bool,
    #[serde(default)]
    pub show_author_name: Option<bool>,
    #[serde(default)]
    pub turnstile_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum SubmitBugReportResult {
    #[serde(rename_all = "camelCase")]
    Submitted {
        id: String,
        status: String,
        created_at: String,
    },
    #[serde(rename_all = "camelCase")]
    Queued {
        queue_id: String,
        created_at: String,
    },
    #[serde(rename_all = "camelCase")]
    TurnstileRequired { message: String },
    #[serde(rename_all = "camelCase")]
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        message: String,
        request_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeTooResult {
    pub report_id: String,
    pub me_too_count: u64,
    pub already_counted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum FlagReportResult {
    Flagged,
    #[serde(rename_all = "camelCase")]
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentPreviewResult {
    pub content_type: String,
    pub data_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipMediaPayload {
    pub mime_type: String,
    pub base64: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum SaveAttachmentResult {
    #[serde(rename_all = "camelCase")]
    Saved {
        file_name: String,
    },
    Cancelled,
    #[serde(rename_all = "camelCase")]
    Failed {
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedBugReport {
    pub queue_id: String,
    #[serde(default)]
    pub subject: ReportSubject,
    #[serde(default)]
    pub mod_id: Option<String>,
    #[serde(default)]
    pub launcher_version: Option<String>,
    pub version: Option<String>,
    #[serde(default)]
    pub game_build: Option<u64>,
    pub title: String,
    pub description: String,
    pub steps: String,
    pub reporter_discord: Option<String>,
    pub not_working_on_build: bool,
    #[serde(default)]
    pub is_suggestion: bool,
    pub attachment_count: u32,
    pub has_log: bool,
    #[serde(default)]
    pub has_launcher_log: bool,
    pub created_at: String,
    pub last_error: Option<String>,
    pub needs_verification: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MyReportsSnapshot {
    pub reports: Vec<BugReport>,
    pub queued: Vec<QueuedBugReport>,
    pub me_too_ids: Vec<String>,
    pub flagged_ids: Vec<String>,
    pub offline: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SupportTopic {
    Install,
    Download,
    VpnBlock,
    Appeal,
    Other,
}

impl SupportTopic {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Install => "install",
            Self::Download => "download",
            Self::VpnBlock => "vpn_block",
            Self::Appeal => "appeal",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmitSupportInput {
    pub topic: SupportTopic,
    pub description: String,
    #[serde(default)]
    pub contact: Option<String>,
    #[serde(default)]
    pub turnstile_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum SubmitSupportResult {
    #[serde(rename_all = "camelCase")]
    Submitted {
        id: String,
        status: String,
        created_at: String,
    },
    #[serde(rename_all = "camelCase")]
    Queued {
        queue_id: String,
        created_at: String,
    },
    #[serde(rename_all = "camelCase")]
    TurnstileRequired { message: String },
    #[serde(rename_all = "camelCase")]
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        message: String,
        request_id: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedSupportRequest {
    pub queue_id: String,
    pub topic: SupportTopic,
    pub description: String,
    pub contact: Option<String>,
    pub created_at: String,
    pub last_error: Option<String>,
    pub needs_verification: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedSubmissionsSnapshot {
    pub reports: Vec<QueuedBugReport>,
    pub support: Vec<QueuedSupportRequest>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushOutboxResult {
    pub sent_reports: u32,
    pub sent_support: u32,
    pub remaining_reports: Vec<QueuedBugReport>,
    pub remaining_support: Vec<QueuedSupportRequest>,
}

/// How one "Verify and send" of a single queued item ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SendQueuedOutcome {
    /// Sent; the item and its files are gone from the queue.
    Sent,
    /// The server still wants the human check; the item stays and needs a fresh check.
    NeedsVerification,
    RateLimited,
    Unreachable,
    /// Refused for another reason, or the item is no longer in the queue.
    Failed,
}

/// The answer to sending one queued item: how it went, a plain message when it did not, and the
/// queue as it stands now. It never carries the human-check token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendQueuedResult {
    pub outcome: SendQueuedOutcome,
    pub message: Option<String>,
    pub retry_after_secs: Option<u64>,
    pub snapshot: QueuedSubmissionsSnapshot,
}

/// Validates an opaque server resource ID (UUID or safe ASCII slug) before
/// interpolating it into a URL path segment.
pub fn is_valid_resource_id(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 100
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Formats the current UTC wall-clock time as an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
pub fn current_iso_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format_unix_secs_rfc3339(secs)
}

/// Formats a Unix timestamp (seconds since 1970-01-01T00:00:00Z) as RFC 3339 UTC.
pub fn format_unix_secs_rfc3339(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// Howard Hinnant's civil-from-days algorithm (inverse of `days_from_civil`).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

/// Normalizes and validates `SubmitBugReportInput` against the D19 wire contract:
/// - `Mod`: requires valid `mod_id` and positive `game_build`; forbids `launcher_version`.
///   With `is_suggestion` it drops `steps`, `not_working_on_build` and both log flags.
/// - `Launcher`: forbids `mod_id`, forces `not_working_on_build = false`, fills
///   `launcher_version` from `Cargo.toml` when unset (1..=32 chars), and allows
///   optional positive `game_build`.
/// - `Suggestion`: like `Launcher` (forbids `mod_id`, fills `launcher_version`), and
///   also clears `steps`, `game_build`, `not_working_on_build` and both log flags.
pub fn normalize_and_validate_submit_input(
    mut input: SubmitBugReportInput,
) -> Result<SubmitBugReportInput, String> {
    let trimmed_mod = input
        .mod_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let trimmed_launcher_version = input
        .launcher_version
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);

    match input.subject {
        ReportSubject::Mod => {
            if trimmed_launcher_version.is_some() {
                return Err("A mod report cannot include a launcher version.".to_string());
            }
            let Some(mod_id) = trimmed_mod else {
                return Err("Choose a valid mod before sending your report.".to_string());
            };
            if !crate::catalogue::is_valid_mod_id(&mod_id) {
                return Err("Choose a valid mod before sending your report.".to_string());
            }
            let Some(build) = input.game_build.filter(|&b| b > 0) else {
                return Err(
                    "Enter a valid game build number before sending your report.".to_string(),
                );
            };
            input.mod_id = Some(mod_id);
            input.launcher_version = None;
            input.game_build = Some(build);
            if input.is_suggestion {
                input.steps = String::new();
                input.not_working_on_build = false;
                input.attach_log = false;
                input.attach_launcher_log = false;
            }
        }
        ReportSubject::Launcher => {
            if trimmed_mod.is_some() {
                return Err("A Redline report cannot name a mod.".to_string());
            }
            let launcher_version = trimmed_launcher_version
                .unwrap_or_else(|| crate::logging::LAUNCHER_VERSION.to_string());
            if launcher_version.is_empty() || launcher_version.len() > 32 {
                return Err("Launcher version must be 1 to 32 characters.".to_string());
            }
            if let Some(0) = input.game_build {
                return Err(
                    "Enter a valid game build number before sending your report.".to_string(),
                );
            }
            input.mod_id = None;
            input.version = None;
            input.launcher_version = Some(launcher_version);
            input.not_working_on_build = false;
            input.is_suggestion = false;
        }
        ReportSubject::Suggestion => {
            if trimmed_mod.is_some() {
                return Err("A suggestion cannot name a mod.".to_string());
            }
            let launcher_version = trimmed_launcher_version
                .unwrap_or_else(|| crate::logging::LAUNCHER_VERSION.to_string());
            if launcher_version.is_empty() || launcher_version.len() > 32 {
                return Err("Launcher version must be 1 to 32 characters.".to_string());
            }
            // A suggestion is only a title, a description and optional screenshots:
            // drop everything that belongs to bug reports.
            input.mod_id = None;
            input.version = None;
            input.game_build = None;
            input.launcher_version = Some(launcher_version);
            input.steps = String::new();
            input.not_working_on_build = false;
            input.is_suggestion = false;
            input.attach_log = false;
            input.attach_launcher_log = false;
        }
    }

    Ok(input)
}

/// Submits a bug report to the API, recording its server ID on success or
/// durably queueing it in `<state_dir>/outbox/` when the server is unreachable.
pub async fn submit_bug_report_with_outbox(
    state_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    runtime: &ReportsRuntime,
    input: SubmitBugReportInput,
) -> Result<SubmitBugReportResult, String> {
    let input = match normalize_and_validate_submit_input(input) {
        Ok(normalized) => normalized,
        Err(message) => {
            return Ok(SubmitBugReportResult::Failed {
                message,
                request_id: None,
            });
        }
    };

    let (files, has_log, has_launcher_log) = runtime.snapshot_upload_files(
        &input.attachment_ids,
        input.attach_log,
        input.attach_launcher_log,
    )?;

    let bearer = crate::account::load_bearer_token(state_dir);

    match api::send_bug_report_with_auth(api_base, policy, &input, &files, bearer.as_deref()).await
    {
        api::ApiSubmitReportOutcome::Submitted {
            id,
            status,
            created_at,
        } => {
            let mut saved = state::load_state(state_dir);
            saved.record_my_report_id(&id);
            let _ = state::save_state(state_dir, &saved);
            let _ = runtime.consume_draft_items(&input.attachment_ids, has_log, has_launcher_log);
            cache::upsert_reports(
                state_dir,
                &[BugReport {
                    id: id.clone(),
                    subject: input.subject,
                    mod_id: input.mod_id.clone(),
                    launcher_version: input.launcher_version.clone(),
                    version: input.version.clone(),
                    game_build: input.game_build,
                    title: input.title.clone(),
                    description: input.description.clone(),
                    steps: input.steps.clone(),
                    reporter_discord: input.reporter_discord.clone(),
                    status: ReportStatus::Open,
                    known_kind: None,
                    fixed_in_version: None,
                    is_game_bug: false,
                    is_suggestion: input.is_suggestion,
                    not_working_on_build: input.not_working_on_build,
                    creator_reply: None,
                    creator_reply_at: None,
                    admin_reply: None,
                    admin_reply_at: None,
                    me_too_count: 0,
                    author_display_name: None,
                    edited_at: None,
                    is_mine: bearer.is_some(),
                    created_at: created_at.clone(),
                    updated_at: created_at.clone(),
                    attachments: Vec::new(),
                }],
            );
            Ok(SubmitBugReportResult::Submitted {
                id,
                status,
                created_at,
            })
        }
        api::ApiSubmitReportOutcome::TurnstileRequired { message } => {
            Ok(SubmitBugReportResult::TurnstileRequired { message })
        }
        api::ApiSubmitReportOutcome::RateLimited {
            message,
            retry_after_secs,
        } => Ok(SubmitBugReportResult::RateLimited {
            message,
            retry_after_secs,
        }),
        api::ApiSubmitReportOutcome::ValidationError {
            message,
            request_id,
        } => Ok(SubmitBugReportResult::Failed {
            message,
            request_id,
        }),
        api::ApiSubmitReportOutcome::Unreachable(_) => {
            let _guard = runtime.lock_outbox().await;
            let now_iso = current_iso_timestamp();
            match outbox::enqueue_bug_report(
                state_dir,
                &input,
                &files,
                has_log,
                has_launcher_log,
                now_iso,
            ) {
                Ok(queued) => {
                    let _ = runtime.consume_draft_items(
                        &input.attachment_ids,
                        has_log,
                        has_launcher_log,
                    );
                    Ok(SubmitBugReportResult::Queued {
                        queue_id: queued.queue_id,
                        created_at: queued.created_at,
                    })
                }
                Err(message) => Ok(SubmitBugReportResult::Failed {
                    message,
                    request_id: None,
                }),
            }
        }
    }
}

/// Submits a support request to the API, durably queueing it in
/// `<state_dir>/outbox/` when the server is unreachable.
pub async fn submit_support_with_outbox(
    state_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    runtime: &ReportsRuntime,
    input: SubmitSupportInput,
) -> Result<SubmitSupportResult, String> {
    let bearer = crate::account::load_bearer_token(state_dir);
    match api::send_support_request_with_auth(api_base, policy, &input, bearer.as_deref()).await {
        api::ApiSubmitSupportOutcome::Submitted {
            id,
            status,
            created_at,
        } => Ok(SubmitSupportResult::Submitted {
            id,
            status,
            created_at,
        }),
        api::ApiSubmitSupportOutcome::TurnstileRequired { message } => {
            Ok(SubmitSupportResult::TurnstileRequired { message })
        }
        api::ApiSubmitSupportOutcome::RateLimited {
            message,
            retry_after_secs,
        } => Ok(SubmitSupportResult::RateLimited {
            message,
            retry_after_secs,
        }),
        api::ApiSubmitSupportOutcome::ValidationError {
            message,
            request_id,
        } => Ok(SubmitSupportResult::Failed {
            message,
            request_id,
        }),
        api::ApiSubmitSupportOutcome::Unreachable(_) => {
            let _guard = runtime.lock_outbox().await;
            let now_iso = current_iso_timestamp();
            match outbox::enqueue_support_request(state_dir, &input, now_iso) {
                Ok(queued) => Ok(SubmitSupportResult::Queued {
                    queue_id: queued.queue_id,
                    created_at: queued.created_at,
                }),
                Err(message) => Ok(SubmitSupportResult::Failed {
                    message,
                    request_id: None,
                }),
            }
        }
    }
}

/// Lists public bug reports from the API, updating the local offline cache on
/// success and falling back to filtered cached reports when offline.
pub async fn list_reports_with_cache(
    state_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
    filter: &ListReportsFilter,
) -> PagedBugReports {
    let bearer = crate::account::load_bearer_token(state_dir);
    let page = api::list_reports_with_auth(api_base, policy, filter, bearer.as_deref()).await;
    if page.offline {
        return cache::load_filtered_reports(state_dir, filter);
    }
    cache::upsert_reports(state_dir, &page.items);
    page
}

/// Builds the "My reports" snapshot by fetching live report statuses for
/// `state.my_report_ids` (chunked <= 50 per `GET /reports/batch`), caching them
/// locally, and falling back to cached reports + locally queued reports offline.
pub async fn build_my_reports_snapshot(
    state_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> MyReportsSnapshot {
    let saved = state::load_state(state_dir);
    let queued = outbox::load_outbox(state_dir)
        .reports
        .iter()
        .map(outbox::StoredQueuedReport::to_public)
        .collect();

    if saved.my_report_ids.is_empty() {
        return MyReportsSnapshot {
            reports: Vec::new(),
            queued,
            me_too_ids: saved.me_too_report_ids,
            flagged_ids: saved.flagged_report_ids,
            offline: false,
        };
    }

    let bearer = crate::account::load_bearer_token(state_dir);
    match api::fetch_reports_batch_with_auth(
        api_base,
        policy,
        &saved.my_report_ids,
        bearer.as_deref(),
    )
    .await
    {
        Ok(reports) => {
            cache::upsert_reports(state_dir, &reports);
            MyReportsSnapshot {
                reports,
                queued,
                me_too_ids: saved.me_too_report_ids,
                flagged_ids: saved.flagged_report_ids,
                offline: false,
            }
        }
        Err(_) => MyReportsSnapshot {
            reports: cache::load_reports_by_ids(state_dir, &saved.my_report_ids),
            queued,
            me_too_ids: saved.me_too_report_ids,
            flagged_ids: saved.flagged_report_ids,
            offline: true,
        },
    }
}
