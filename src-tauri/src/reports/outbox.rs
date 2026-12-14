//! Durable atomic offline outbox for bug reports and support requests
//! (`<state_dir>/outbox/outbox.json` + `<state_dir>/outbox/blobs/<queueId>/`).
//!
//! Automatically stores submissions when the server is unreachable or returns
//! 5xx, survives launcher restarts, caps queued items at 10, and flushes
//! sequentially once connectivity returns (PLAN-08 D5).

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde::Serialize;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::state;

use super::BugReport;
use super::FlushOutboxResult;
use super::QueuedBugReport;
use super::QueuedSubmissionsSnapshot;
use super::QueuedSupportRequest;
use super::ReportStatus;
use super::ReportSubject;
use super::SubmitBugReportInput;
use super::SubmitSupportInput;
use super::SupportTopic;
use super::api::ApiSubmitReportOutcome;
use super::api::ApiSubmitSupportOutcome;
use super::api::send_bug_report;
use super::api::send_support_request;
use super::attachments::MAX_CLIP_BYTES;
use super::attachments::MultipartFile;
use super::attachments::sanitize_file_name;
use super::cache;

/// Maximum combined queued bug reports + support requests stored offline.
pub const MAX_OUTBOX_ITEMS: usize = 10;

const OUTBOX_DIR_NAME: &str = "outbox";
const OUTBOX_FILE_NAME: &str = "outbox.json";
const OUTBOX_TEMP_FILE_NAME: &str = "outbox.json.tmp";
const BLOBS_DIR_NAME: &str = "blobs";
const OUTBOX_SCHEMA_VERSION: u32 = 1;
const MAX_OUTBOX_JSON_BYTES: u64 = 2 * 1024 * 1024;

static QUEUE_COUNTER: AtomicU64 = AtomicU64::new(1);

fn default_schema_version() -> u32 {
    OUTBOX_SCHEMA_VERSION
}

/// On-disk manifest for queued offline submissions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxFile {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub reports: Vec<StoredQueuedReport>,
    #[serde(default)]
    pub support: Vec<StoredQueuedSupport>,
}

impl Default for OutboxFile {
    fn default() -> Self {
        Self {
            schema_version: OUTBOX_SCHEMA_VERSION,
            reports: Vec::new(),
            support: Vec::new(),
        }
    }
}

/// Reference to one attachment or scrubbed log blob saved under `outbox/blobs/<queueId>/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredQueuedBlob {
    pub blob_name: String,
    pub field_name: String,
    pub file_name: String,
    pub content_type: String,
}

/// Persistent representation of a queued bug report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredQueuedReport {
    pub queue_id: String,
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
    #[serde(default)]
    pub attachments: Vec<StoredQueuedBlob>,
    #[serde(default)]
    pub has_log: bool,
    #[serde(default)]
    pub has_launcher_log: bool,
    pub created_at: String,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub needs_verification: bool,
}

impl StoredQueuedReport {
    pub fn to_public(&self) -> QueuedBugReport {
        let attachment_count = self
            .attachments
            .iter()
            .filter(|blob| blob.field_name != "log" && blob.field_name != "launcherLog")
            .count() as u32;
        QueuedBugReport {
            queue_id: self.queue_id.clone(),
            subject: self.subject,
            mod_id: self.mod_id.clone(),
            launcher_version: self.launcher_version.clone(),
            version: self.version.clone(),
            game_build: self.game_build,
            title: self.title.clone(),
            description: self.description.clone(),
            steps: self.steps.clone(),
            reporter_discord: self.reporter_discord.clone(),
            not_working_on_build: self.not_working_on_build,
            attachment_count,
            has_log: self.has_log,
            has_launcher_log: self.has_launcher_log,
            created_at: self.created_at.clone(),
            last_error: self.last_error.clone(),
            needs_verification: self.needs_verification,
        }
    }
}

/// Persistent representation of a queued support request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredQueuedSupport {
    pub queue_id: String,
    pub topic: SupportTopic,
    pub description: String,
    #[serde(default)]
    pub contact: Option<String>,
    pub created_at: String,
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub needs_verification: bool,
}

impl StoredQueuedSupport {
    pub fn to_public(&self) -> QueuedSupportRequest {
        QueuedSupportRequest {
            queue_id: self.queue_id.clone(),
            topic: self.topic,
            description: self.description.clone(),
            contact: self.contact.clone(),
            created_at: self.created_at.clone(),
            last_error: self.last_error.clone(),
            needs_verification: self.needs_verification,
        }
    }
}

pub fn outbox_dir_for(state_dir: &Path) -> PathBuf {
    state_dir.join(OUTBOX_DIR_NAME)
}

pub fn blobs_dir_for(state_dir: &Path, queue_id: &str) -> PathBuf {
    outbox_dir_for(state_dir)
        .join(BLOBS_DIR_NAME)
        .join(queue_id)
}

/// Validates a queue ID or single-segment blob filename before joining onto disk paths.
pub fn is_valid_safe_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 80
        && !segment.starts_with('.')
        && !segment.contains("..")
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

fn generate_queue_id(prefix: &str) -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let seq = QUEUE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    format!("{prefix}-{secs}-{pid}-{seq}")
}

/// Loads `<state_dir>/outbox/outbox.json`, returning an empty [`OutboxFile`] if
/// missing, oversized, unreadable, or corrupt.
pub fn load_outbox(state_dir: &Path) -> OutboxFile {
    let path = outbox_dir_for(state_dir).join(OUTBOX_FILE_NAME);
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(_) => return OutboxFile::default(),
    };
    let meta = match file.metadata() {
        Ok(meta) => meta,
        Err(_) => return OutboxFile::default(),
    };
    if !meta.is_file() || meta.len() > MAX_OUTBOX_JSON_BYTES {
        return OutboxFile::default();
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_OUTBOX_JSON_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return OutboxFile::default();
    }
    if bytes.len() as u64 > MAX_OUTBOX_JSON_BYTES {
        return OutboxFile::default();
    }
    let Ok(parsed) = serde_json::from_slice::<OutboxFile>(&bytes) else {
        return OutboxFile::default();
    };
    if parsed.schema_version != OUTBOX_SCHEMA_VERSION {
        return OutboxFile::default();
    }
    parsed
}

/// Atomically writes `<state_dir>/outbox/outbox.json` via a synced sibling temp file.
pub fn save_outbox(state_dir: &Path, outbox: &OutboxFile) -> Result<(), String> {
    let dir = outbox_dir_for(state_dir);
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Could not create the offline queue folder: {error}"))?;

    let mut json = serde_json::to_string_pretty(outbox)
        .map_err(|error| format!("Could not encode the offline queue: {error}"))?;
    json.push('\n');

    let temp_path = dir.join(OUTBOX_TEMP_FILE_NAME);
    let final_path = dir.join(OUTBOX_FILE_NAME);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(json.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not write the offline queue: {error}"));
    }

    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Could not save the offline queue: {error}"));
    }

    Ok(())
}

/// Returns a public snapshot of all queued bug reports and support requests.
pub fn snapshot_outbox(state_dir: &Path) -> QueuedSubmissionsSnapshot {
    let loaded = load_outbox(state_dir);
    QueuedSubmissionsSnapshot {
        reports: loaded
            .reports
            .iter()
            .map(StoredQueuedReport::to_public)
            .collect(),
        support: loaded
            .support
            .iter()
            .map(StoredQueuedSupport::to_public)
            .collect(),
    }
}

/// Enqueues a bug report and persists any attached screenshots/clip/scrubbed log
/// into `<state_dir>/outbox/blobs/<queueId>/`.
pub fn enqueue_bug_report(
    state_dir: &Path,
    input: &SubmitBugReportInput,
    files: &[MultipartFile],
    has_log: bool,
    has_launcher_log: bool,
    created_at: String,
) -> Result<QueuedBugReport, String> {
    let mut outbox = load_outbox(state_dir);
    if outbox.reports.len() + outbox.support.len() >= MAX_OUTBOX_ITEMS {
        return Err(format!(
            "The offline queue is full ({MAX_OUTBOX_ITEMS} items). Send or cancel an older item first."
        ));
    }

    let queue_id = generate_queue_id("rep");
    let blob_dir = blobs_dir_for(state_dir, &queue_id);
    let mut stored_blobs = Vec::with_capacity(files.len());

    if !files.is_empty() {
        fs::create_dir_all(&blob_dir)
            .map_err(|error| format!("Could not store queued attachments: {error}"))?;

        for (index, file) in files.iter().enumerate() {
            let safe_base = sanitize_file_name(&file.file_name, None);
            let blob_name = format!("{index:02}-{safe_base}");
            let blob_path = blob_dir.join(&blob_name);
            let write_res = (|| -> std::io::Result<()> {
                let mut handle = fs::File::create(&blob_path)?;
                handle.write_all(&file.bytes)?;
                handle.flush()?;
                handle.sync_all()?;
                Ok(())
            })();
            if let Err(error) = write_res {
                let _ = fs::remove_dir_all(&blob_dir);
                return Err(format!("Could not save queued attachment: {error}"));
            }
            stored_blobs.push(StoredQueuedBlob {
                blob_name,
                field_name: file.field_name.clone(),
                file_name: safe_base,
                content_type: file.content_type.clone(),
            });
        }
    }

    let stored = StoredQueuedReport {
        queue_id: queue_id.clone(),
        subject: input.subject,
        mod_id: input.mod_id.clone(),
        launcher_version: input.launcher_version.clone(),
        version: input.version.clone(),
        game_build: input.game_build,
        title: input.title.clone(),
        description: input.description.clone(),
        steps: input.steps.clone(),
        reporter_discord: input.reporter_discord.clone(),
        not_working_on_build: input.not_working_on_build,
        attachments: stored_blobs,
        has_log,
        has_launcher_log,
        created_at,
        last_error: None,
        needs_verification: false,
    };
    let public = stored.to_public();
    outbox.reports.push(stored);

    if let Err(err) = save_outbox(state_dir, &outbox) {
        let _ = fs::remove_dir_all(&blob_dir);
        return Err(err);
    }

    Ok(public)
}

/// Enqueues a support request atomically in `<state_dir>/outbox/outbox.json`.
pub fn enqueue_support_request(
    state_dir: &Path,
    input: &SubmitSupportInput,
    created_at: String,
) -> Result<QueuedSupportRequest, String> {
    let mut outbox = load_outbox(state_dir);
    if outbox.reports.len() + outbox.support.len() >= MAX_OUTBOX_ITEMS {
        return Err(format!(
            "The offline queue is full ({MAX_OUTBOX_ITEMS} items). Send or cancel an older item first."
        ));
    }

    let stored = StoredQueuedSupport {
        queue_id: generate_queue_id("sup"),
        topic: input.topic,
        description: input.description.clone(),
        contact: input.contact.clone(),
        created_at,
        last_error: None,
        needs_verification: false,
    };
    let public = stored.to_public();
    outbox.support.push(stored);
    save_outbox(state_dir, &outbox)?;
    Ok(public)
}

/// Cancels a queued report or support request by `queue_id`, removing its blobs
/// and returning the updated outbox snapshot.
pub fn cancel_queued_submission(
    state_dir: &Path,
    queue_id: &str,
) -> Result<QueuedSubmissionsSnapshot, String> {
    let trimmed = queue_id.trim();
    if !is_valid_safe_segment(trimmed) {
        return Err("Invalid queued submission ID.".to_string());
    }

    let mut outbox = load_outbox(state_dir);
    let before_reports = outbox.reports.len();
    let before_support = outbox.support.len();
    outbox.reports.retain(|item| item.queue_id != trimmed);
    outbox.support.retain(|item| item.queue_id != trimmed);

    if outbox.reports.len() != before_reports || outbox.support.len() != before_support {
        save_outbox(state_dir, &outbox)?;
    }

    let blob_dir = blobs_dir_for(state_dir, trimmed);
    if blob_dir.exists() {
        let _ = fs::remove_dir_all(&blob_dir);
    }

    Ok(QueuedSubmissionsSnapshot {
        reports: outbox
            .reports
            .iter()
            .map(StoredQueuedReport::to_public)
            .collect(),
        support: outbox
            .support
            .iter()
            .map(StoredQueuedSupport::to_public)
            .collect(),
    })
}

fn load_report_blobs(
    state_dir: &Path,
    item: &StoredQueuedReport,
) -> Result<Vec<MultipartFile>, String> {
    if item.attachments.is_empty() {
        return Ok(Vec::new());
    }
    if !is_valid_safe_segment(&item.queue_id) {
        return Err("Queued report ID is not valid.".to_string());
    }
    let blob_dir = blobs_dir_for(state_dir, &item.queue_id);
    let mut files = Vec::with_capacity(item.attachments.len());
    for blob in &item.attachments {
        if !is_valid_safe_segment(&blob.blob_name) {
            return Err("Queued attachment file name is not valid.".to_string());
        }
        let path = blob_dir.join(&blob.blob_name);
        let file = fs::File::open(&path)
            .map_err(|_| "A queued attachment file is no longer available on disk.".to_string())?;
        let mut bytes = Vec::new();
        file.take(MAX_CLIP_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "Could not read a queued attachment file.".to_string())?;
        if bytes.len() > MAX_CLIP_BYTES {
            return Err("A queued attachment file exceeded the size limit.".to_string());
        }
        files.push(MultipartFile {
            field_name: blob.field_name.clone(),
            file_name: blob.file_name.clone(),
            content_type: blob.content_type.clone(),
            bytes,
        });
    }
    Ok(files)
}

/// Flushes queued bug reports and support requests sequentially against `api_base`.
///
/// - Success: removes item + blobs, records bug report server ID in `state.my_report_ids`.
/// - 403 `TURNSTILE_FAILED`: sets `needs_verification = true` + `last_error`.
/// - 4xx validation error: sets `last_error` and continues to the next item.
/// - 429 rate limited: records `last_error` and stops retrying that queue.
/// - Network unreachable / timeout / 5xx: stops retrying immediately so nothing is lost.
pub async fn flush_outbox(
    state_dir: &Path,
    api_base: &str,
    policy: ApiHostPolicy,
) -> FlushOutboxResult {
    let mut outbox = load_outbox(state_dir);
    let mut sent_reports = 0u32;
    let mut sent_support = 0u32;
    let mut server_unreachable = false;

    let mut remaining_reports = Vec::with_capacity(outbox.reports.len());
    let mut reports_iter = outbox.reports.into_iter();
    while let Some(mut item) = reports_iter.next() {
        let files = match load_report_blobs(state_dir, &item) {
            Ok(files) => files,
            Err(message) => {
                item.last_error = Some(message);
                remaining_reports.push(item);
                continue;
            }
        };

        let input = SubmitBugReportInput {
            subject: item.subject,
            mod_id: item.mod_id.clone(),
            launcher_version: item.launcher_version.clone(),
            version: item.version.clone(),
            game_build: item.game_build,
            title: item.title.clone(),
            description: item.description.clone(),
            steps: item.steps.clone(),
            reporter_discord: item.reporter_discord.clone(),
            not_working_on_build: item.not_working_on_build,
            attachment_ids: Vec::new(),
            attach_log: item.has_log,
            attach_launcher_log: item.has_launcher_log,
            turnstile_token: None,
        };

        match send_bug_report(api_base, policy, &input, &files).await {
            ApiSubmitReportOutcome::Submitted { id, created_at, .. } => {
                sent_reports += 1;
                let mut saved = state::load_state(state_dir);
                saved.record_my_report_id(&id);
                let _ = state::save_state(state_dir, &saved);
                cache::upsert_reports(
                    state_dir,
                    &[BugReport {
                        id,
                        subject: item.subject,
                        mod_id: item.mod_id.clone(),
                        launcher_version: item.launcher_version.clone(),
                        version: item.version.clone(),
                        game_build: item.game_build,
                        title: item.title.clone(),
                        description: item.description.clone(),
                        steps: item.steps.clone(),
                        reporter_discord: item.reporter_discord.clone(),
                        status: ReportStatus::Open,
                        known_kind: None,
                        fixed_in_version: None,
                        is_game_bug: false,
                        not_working_on_build: item.not_working_on_build,
                        creator_reply: None,
                        creator_reply_at: None,
                        me_too_count: 0,
                        created_at: created_at.clone(),
                        updated_at: created_at,
                        attachments: Vec::new(),
                    }],
                );
                if is_valid_safe_segment(&item.queue_id) {
                    let blob_dir = blobs_dir_for(state_dir, &item.queue_id);
                    if blob_dir.exists() {
                        let _ = fs::remove_dir_all(&blob_dir);
                    }
                }
            }
            ApiSubmitReportOutcome::TurnstileRequired { message } => {
                item.needs_verification = true;
                item.last_error = Some(message);
                remaining_reports.push(item);
            }
            ApiSubmitReportOutcome::ValidationError { message, .. } => {
                item.needs_verification = false;
                item.last_error = Some(message);
                remaining_reports.push(item);
            }
            ApiSubmitReportOutcome::RateLimited { message, .. } => {
                item.last_error = Some(message);
                remaining_reports.push(item);
                remaining_reports.extend(reports_iter);
                break;
            }
            ApiSubmitReportOutcome::Unreachable(_) => {
                server_unreachable = true;
                remaining_reports.push(item);
                remaining_reports.extend(reports_iter);
                break;
            }
        }
    }

    let mut remaining_support = Vec::with_capacity(outbox.support.len());
    if server_unreachable {
        remaining_support = outbox.support;
    } else {
        let mut support_iter = outbox.support.into_iter();
        while let Some(mut item) = support_iter.next() {
            let input = SubmitSupportInput {
                topic: item.topic,
                description: item.description.clone(),
                contact: item.contact.clone(),
                turnstile_token: None,
            };

            match send_support_request(api_base, policy, &input).await {
                ApiSubmitSupportOutcome::Submitted { .. } => {
                    sent_support += 1;
                }
                ApiSubmitSupportOutcome::TurnstileRequired { message } => {
                    item.needs_verification = true;
                    item.last_error = Some(message);
                    remaining_support.push(item);
                }
                ApiSubmitSupportOutcome::ValidationError { message, .. } => {
                    item.needs_verification = false;
                    item.last_error = Some(message);
                    remaining_support.push(item);
                }
                ApiSubmitSupportOutcome::RateLimited { message, .. } => {
                    item.last_error = Some(message);
                    remaining_support.push(item);
                    remaining_support.extend(support_iter);
                    break;
                }
                ApiSubmitSupportOutcome::Unreachable(_) => {
                    remaining_support.push(item);
                    remaining_support.extend(support_iter);
                    break;
                }
            }
        }
    }

    outbox.reports = remaining_reports;
    outbox.support = remaining_support;
    let _ = save_outbox(state_dir, &outbox);

    FlushOutboxResult {
        sent_reports,
        sent_support,
        remaining_reports: outbox
            .reports
            .iter()
            .map(StoredQueuedReport::to_public)
            .collect(),
        remaining_support: outbox
            .support
            .iter()
            .map(StoredQueuedSupport::to_public)
            .collect(),
    }
}
