//! What crosses the bridge. The answers name every field the interface may see, so nothing else a
//! server answer holds (a token, a private file address) is passed on by accident.

use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;

/// An answer that only says it worked.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Done {}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorPerson {
    pub id: String,
    pub display_name: String,
    pub trusted: bool,
    pub has_two_factor: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorProfile {
    pub id: String,
    pub display_name: String,
    pub trusted: bool,
    pub has_two_factor: bool,
    pub terms_accepted: bool,
    /// Whether this creator may set a donation link. Missing when the server does not say.
    pub can_set_donation_link: Option<bool>,
}

/// An open creator session, without its token.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockedSession {
    pub creator: CreatorPerson,
    pub expires_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorStatus {
    /// `false` while creator tools are switched off for everybody.
    pub enabled: bool,
    pub creator: Option<CreatorProfile>,
    /// Filled in here, never by the server.
    #[serde(skip_deserializing)]
    pub unlocked: Option<UnlockedSession>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorLabel {
    pub label: String,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorModSummary {
    pub id: String,
    pub kind: String,
    pub category: String,
    pub title: String,
    pub is_owner: bool,
    pub published: bool,
    pub hidden: bool,
    pub pack_only: bool,
    pub latest_version: Option<String>,
    pub open_report_count: u32,
    pub waiting_reviews: u32,
    pub cover_url: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorVideo {
    pub video_id: String,
    pub title: Option<String>,
    pub channel: Option<String>,
    pub hidden: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorVersion {
    pub version: String,
    pub game_build: u64,
    pub date: String,
    pub notes: String,
    pub not_working_on: Vec<u64>,
    pub not_working_from: Option<u64>,
    pub published: bool,
    pub is_newest_published: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorMod {
    pub id: String,
    pub kind: String,
    pub category: String,
    pub title: String,
    pub description: String,
    pub screenshots: Vec<String>,
    pub video: Option<CreatorVideo>,
    pub donation_link: Option<String>,
    pub source_url: Option<String>,
    pub license: Option<String>,
    pub published: bool,
    pub hidden: bool,
    pub is_owner: bool,
    pub labels: Vec<CreatorLabel>,
    pub updated_label_cooldown_until: Option<String>,
    pub versions: Vec<CreatorVersion>,
    pub open_report_count: u32,
    pub updated_at: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorSubmission {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub state: String,
    pub listing_id: Option<String>,
    pub title: Option<String>,
    pub version: Option<String>,
    pub checks_status: String,
    pub checks_reasons: Vec<String>,
    pub checks_warnings: Vec<String>,
    pub hold_until: Option<String>,
    pub decision_reason: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedMod {
    #[serde(rename = "mod")]
    pub listing: CreatorMod,
    pub revision: String,
    #[serde(default)]
    pub waiting_edit: Option<CreatorSubmission>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedMod {
    #[serde(rename = "mod")]
    pub listing: CreatorMod,
    pub revision: String,
    #[serde(default)]
    pub submission: Option<CreatorSubmission>,
}

/// The newer copy of a mod that a save would have overwritten.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EditConflict {
    #[serde(rename = "mod")]
    pub listing: CreatorMod,
    pub revision: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorBuild {
    pub build: u64,
    pub label: Option<String>,
    pub latest: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Items<T> {
    pub items: Vec<T>,
}

/// Keeps "not sent" apart from "sent as null": null removes the value.
fn sent<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// What goes live at once for everybody.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct DirectChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub labels: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "sent")]
    pub source_url: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoChoice {
    pub video_id: String,
}

/// What an admin looks at first, unless the creator is Trusted.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct ReviewChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "sent")]
    pub donation_link: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "sent")]
    pub license: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none", deserialize_with = "sent")]
    pub video: Option<Option<VideoChoice>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_screenshots: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screenshots_order: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveChanges {
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct: Option<DirectChanges>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review: Option<ReviewChanges>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rights_confirmed: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VersionChanges {
    pub revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_working_on: Option<Vec<u64>>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "sent"
    )]
    pub not_working_from: Option<Option<u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub game_build: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModFileKind {
    Mod,
    Overlay,
    Tool,
}

/// A file the creator picked. The interface never learns where it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedModFile {
    pub handle: String,
    pub name: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadProgress {
    pub handle: String,
    pub sent_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadOutcome {
    Done,
    Paused,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadResult {
    pub outcome: UploadOutcome,
    /// The id and version written inside the file, when the server could read them.
    pub manifest_id: Option<String>,
    pub manifest_version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UploadControl {
    Pause,
    Cancel,
}

/// No `Debug`: it can hold a 2FA code.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewVersion {
    pub handle: String,
    pub version: String,
    pub game_build: u64,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub rights_confirmed: bool,
    /// A fresh 2FA code, for a Trusted creator.
    #[serde(default)]
    pub code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SentVersion {
    pub submission: CreatorSubmission,
}

/// A picture that is on the server but on no page yet.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingPicture {
    pub key: String,
    pub name: String,
    pub preview_data_url: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedPictures {
    pub pictures: Vec<PendingPicture>,
    /// Why some of the picked files were left out.
    pub problem: Option<CreatorProblem>,
}

/// An error that did not stop everything: the code and the sentence.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CreatorProblem {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CreatorReport {
    pub id: String,
    pub mod_id: String,
    pub mod_title: String,
    pub version: Option<String>,
    pub game_build: u64,
    pub title: String,
    pub status: String,
    pub known_kind: Option<String>,
    pub fixed_in_version: Option<String>,
    pub resolution: Option<String>,
    pub resolution_reason: Option<String>,
    pub is_game_bug: bool,
    pub is_suggestion: bool,
    pub me_too_count: u32,
    pub attachment_count: u32,
    pub has_private_log: bool,
    pub has_creator_reply: bool,
    pub creator_reply: Option<String>,
    /// Only in the answers to an admin.
    pub admin_reply: Option<String>,
    pub admin_reply_at: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportStatus {
    Open,
    Known,
    Fixed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnownKind {
    Accepted,
    WontFix,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReportResolution {
    NotABug,
    Duplicate,
}
