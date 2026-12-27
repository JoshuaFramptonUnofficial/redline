//! Checking of the signed catalogue file the Redline launcher loads.
//!
//! The server publishes one `catalogue.json` holding the payload text and an
//! Ed25519 signature over exactly that text. [`parse_and_verify`] checks the
//! envelope shape, the signing key, and the signature before the payload is
//! read, so nothing in the launcher acts on a file Redline did not sign. It
//! also rejects catalogues older than one already seen and catalogues written
//! for a newer launcher.

use base64::Engine as _;
use base64::alphabet;
use base64::engine::DecodePaddingMode;
use base64::engine::GeneralPurpose;
use base64::engine::GeneralPurposeConfig;
use ed25519_dalek::Signature;
use ed25519_dalek::VerifyingKey;
use serde::Deserialize;
use serde::Deserializer;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::value::RawValue;
use std::fs;
use std::io::Read as _;
use std::path::Path;

pub mod cache;
pub mod fetch;
pub mod trust;

#[cfg(dev)]
pub mod dev_catalogue;

/// Domain separation prefix signed by the offline master key when authorising a quarterly server key.
pub const SERVER_KEY_AUTH_DOMAIN: &str = "redline-server-key-v1";

/// Hard upper bound on a quarterly server key authorisation window (100 days).
pub const MAX_SERVER_KEY_VALIDITY_SECS: i64 = 100 * 24 * 60 * 60;

/// Name of the cached signed catalogue file inside Redline's local config directory.
pub const CACHE_FILE_NAME: &str = "catalogue.json";

/// Upper limit on a cached `catalogue.json` file (16 MiB).
pub const MAX_CATALOGUE_BYTES: u64 = 16 * 1024 * 1024;

/// Most `signaturePaths` one overlay version may carry.
pub const MAX_SIGNATURE_PATHS: usize = 64;

/// Longest single signature path, in characters.
pub const MAX_SIGNATURE_PATH_LENGTH: usize = 260;

/// The only place a video thumbnail may come from (the server's copy on the files host).
pub const VIDEO_THUMBNAIL_PREFIX: &str = "https://files.wotwmods.download/pics/";

/// Allowed HTTPS hosts for a listing's optional `sourceUrl`.
pub const ALLOWED_SOURCE_URL_HOSTS: &[&str] = &[
    "github.com",
    "www.github.com",
    "gitlab.com",
    "www.gitlab.com",
    "codeberg.org",
];

/// Standard base64 with mandatory padding, the way the server writes signatures.
pub(crate) const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::RequireCanonical),
);

/// The one signing key the launcher accepts for single-key verification (e.g. dev builds).
#[derive(Debug, Clone)]
pub struct TrustedKey {
    pub key_id: String,
    pub public_key: [u8; 32],
}

/// The offline master public key used to verify quarterly server key authorisations (CONCEPT §5).
#[derive(Debug, Clone)]
pub struct MasterTrustedKey {
    pub public_key: [u8; 32],
}

/// Verification key mode supported by [`parse_and_verify_any`].
#[derive(Debug, Clone)]
pub enum VerificationKey {
    Single(TrustedKey),
    Master(MasterTrustedKey),
}

/// Everything that can stop a catalogue from being trusted.
#[derive(Debug)]
pub enum CatalogueError {
    /// Not the file it should be; the string says what was wrong.
    Malformed(String),
    /// The signature does not match the payload.
    BadSignature,
    /// Signed with a key the launcher does not trust.
    UntrustedKey { expected: String, got: String },
    /// Signed with a quarterly server key outside its authorised validity window.
    ExpiredKey { key_id: String },
    /// Older than a catalogue already seen.
    OldCatalogue { seen: u64, got: u64 },
    /// Made for a newer launcher.
    UnsupportedSchema(u64),
}

impl core::fmt::Display for CatalogueError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            CatalogueError::Malformed(reason) => {
                write!(
                    f,
                    "The mods list could not be read ({reason}), so it was not used."
                )
            }
            CatalogueError::BadSignature => {
                write!(
                    f,
                    "The mods list was not signed by Redline, so it was not used."
                )
            }
            CatalogueError::UntrustedKey { expected, got } => {
                write!(
                    f,
                    "The mods list was signed by \"{got}\", but Redline only trusts \"{expected}\", so it was not used."
                )
            }
            CatalogueError::ExpiredKey { key_id } => {
                write!(
                    f,
                    "The mods list signing key \"{key_id}\" has expired or is not valid yet, so it was not used."
                )
            }
            CatalogueError::OldCatalogue { seen, got } => {
                write!(
                    f,
                    "The mods list (number {got}) is older than the one already in use (number {seen}), so it was not used."
                )
            }
            CatalogueError::UnsupportedSchema(found) => {
                write!(
                    f,
                    "The mods list was made for a newer version of Redline (list format {found}), so it was not used."
                )
            }
        }
    }
}

impl std::error::Error for CatalogueError {}

/// A verified mods list, ready for the launcher to use.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Catalogue {
    pub schema_version: u32,
    pub generated_at: String,
    pub number: u64,
    #[serde(deserialize_with = "readable_entries")]
    pub status: Vec<StatusMessage>,
    #[serde(deserialize_with = "readable_entries")]
    pub news: Vec<NewsPost>,
    #[serde(deserialize_with = "readable_entries")]
    pub builds: Vec<GameBuild>,
    #[serde(deserialize_with = "readable_entries")]
    pub listings: Vec<Listing>,
}

/// Reads a list entry by entry and leaves out what this version cannot read, such as a kind of
/// listing that came later. One new entry must not take the whole mods list away.
fn readable_entries<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: Deserializer<'de>,
    T: DeserializeOwned,
{
    let entries = Vec::<serde_json::Value>::deserialize(deserializer)?;
    Ok(entries
        .into_iter()
        .filter_map(|entry| serde_json::from_value(entry).ok())
        .collect())
}

/// A level this version does not know is shown as a plain message.
fn level_or_info<'de, D: Deserializer<'de>>(deserializer: D) -> Result<StatusLevel, D::Error> {
    let level = String::deserialize(deserializer)?;
    Ok(match level.as_str() {
        "warning" => StatusLevel::Warning,
        "critical" => StatusLevel::Critical,
        _ => StatusLevel::Info,
    })
}

/// A reason this version does not know still means pulled: the version is never offered.
fn pulled_or_removed<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<PulledReason>, D::Error> {
    let reason = Option::<String>::deserialize(deserializer)?;
    Ok(reason.map(|reason| match reason.as_str() {
        "unsafe" => PulledReason::Unsafe,
        _ => PulledReason::Removed,
    }))
}

/// One message the server wants to show, with how urgent it is.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusMessage {
    #[serde(deserialize_with = "level_or_info")]
    pub level: StatusLevel,
    pub message: String,
    pub until: Option<String>,
}

/// How urgent a status message is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StatusLevel {
    Info,
    Warning,
    Critical,
}

/// One news post shown in the launcher.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewsPost {
    pub id: String,
    pub title: String,
    pub date: String,
    pub picture: Option<String>,
    pub body: String,
}

/// A game build the launcher knows about.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameBuild {
    pub build: u64,
    pub date: String,
    pub label: Option<String>,
}

/// One entry in the mods list.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    pub id: String,
    pub kind: ListingKind,
    pub category: String,
    pub title: String,
    pub creator: String,
    pub co_owners: Vec<String>,
    pub description: String,
    pub screenshots: Vec<String>,
    pub parts: Vec<Part>,
    /// True for a mod that belongs to a pack: it is shown through the pack and installed only
    /// by installing the pack, never on its own. Left out when false, so an older catalogue
    /// still reads.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pack_only: bool,
    /// True when the creator marked this listing as in testing. Left out when false, so an
    /// older launcher or catalogue stays compatible.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub testing: bool,
    /// Optional listing labels (e.g. "featured", "testing", "updated"). Left out when empty,
    /// so an older launcher or catalogue stays compatible.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<Dependency>,
    pub addons: Vec<serde_json::Value>,
    pub donation_link: Option<String>,
    /// Optional source code repository link (allowlisted HTTPS hosts only). Left out when absent,
    /// so an older catalogue or launcher stays compatible.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// The oldest Redline that can install it, such as "0.4.0". Absent means any. A launcher
    /// that is older shows the listing and asks for an update instead of installing it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs_redline: Option<String>,
    pub broken_for_builds: Vec<u64>,
    pub versions: Vec<Version>,
    /// Optional YouTube video (the server checked it). Absent means no video, so an older
    /// catalogue still reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video: Option<Video>,
}

/// A listing's optional YouTube video. The launcher never takes a web address from the
/// catalogue for it: only the 11-character id, from which it builds the address itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Video {
    pub youtube_id: String,
    pub title: Option<String>,
    /// The server's own copy of the thumbnail on the files host; null shows a plain tile.
    pub thumbnail: Option<String>,
}

/// What kind of entry a listing is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ListingKind {
    Mod,
    Pack,
    Tool,
    Overlay,
}

/// One entry of a pack: another listing the pack pulls in.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub mod_id: String,
    pub required: bool,
}

/// One dependency required (or recommended) by a listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dependency {
    pub listing_id: String,
    pub required: bool,
}

/// One released file of a listing.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub version: String,
    pub game_build: u64,
    pub date: String,
    pub notes: String,
    pub bundle_sha256: String,
    pub size_bytes: u64,
    pub file_url: String,
    pub fallback_url: Option<String>,
    #[serde(deserialize_with = "pulled_or_removed")]
    pub pulled: Option<PulledReason>,
    pub not_working_on: Vec<u64>,
    /// It does not work on this build and every newer one, whether the list knows them or not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub not_working_from: Option<u64>,
    /// Only a tool has this; it is left out entirely for mods and packs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_file: Option<String>,
    /// Only an overlay version can have this, and only when the server knew its file list:
    /// up to [`MAX_SIGNATURE_PATHS`] lower-case relative paths that characterise the overlay.
    /// Absent means "no signature", so an older catalogue still reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature_paths: Option<Vec<String>>,
}

impl Version {
    /// Whether its creator or an admin marked it as not working on this game build.
    pub fn is_broken_on(&self, build: u64) -> bool {
        self.not_working_on.contains(&build)
            || self.not_working_from.is_some_and(|from| build >= from)
    }
}

/// Why a released file was pulled from the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PulledReason {
    Unsafe,
    Removed,
}

/// The envelope the server wraps the payload text in.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> {
    /// The payload is kept as the exact text it stands in the file, because
    /// those bytes are what the signature was made over.
    #[serde(borrow)]
    payload: &'a RawValue,
    signature: EnvelopeSignature,
}

/// Master-signed quarterly authorisation attached to a server key signature.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerKeyAuthorization {
    pub key_id: String,
    pub public_key: String,
    pub not_before: String,
    pub not_after: String,
    pub master_signature: String,
}

/// The signature half of the envelope.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeSignature {
    key_id: String,
    value: String,
    #[serde(default)]
    authorization: Option<ServerKeyAuthorization>,
}

fn verify_payload_signature_and_parse(
    payload_str: &str,
    signature_b64: &str,
    public_key_bytes: &[u8; 32],
    last_seen_number: Option<u64>,
) -> Result<Catalogue, CatalogueError> {
    let signature_bytes = BASE64
        .decode(signature_b64)
        .map_err(|_| CatalogueError::BadSignature)?;
    if signature_bytes.len() != 64 {
        return Err(CatalogueError::BadSignature);
    }

    // A trusted key that is not a valid Ed25519 key can never verify anything,
    // so the same answer as a wrong signature is the honest one.
    let verifying_key = match VerifyingKey::from_bytes(public_key_bytes) {
        Ok(key) => key,
        Err(_) => return Err(CatalogueError::BadSignature),
    };
    let signature = match Signature::from_slice(&signature_bytes) {
        Ok(signature) => signature,
        Err(_) => return Err(CatalogueError::BadSignature),
    };
    if verifying_key
        .verify_strict(payload_str.as_bytes(), &signature)
        .is_err()
    {
        return Err(CatalogueError::BadSignature);
    }

    let mut catalogue: Catalogue = serde_json::from_str(payload_str)
        .map_err(|error| CatalogueError::Malformed(error.to_string()))?;

    if catalogue.schema_version != 1 {
        return Err(CatalogueError::UnsupportedSchema(u64::from(
            catalogue.schema_version,
        )));
    }
    // The number counts published catalogues from the first, so 0 cannot be real.
    if catalogue.number == 0 {
        return Err(CatalogueError::Malformed(
            "the catalogue number is 0, but it must be 1 or more".to_string(),
        ));
    }
    if let Some(seen) = last_seen_number
        && catalogue.number < seen
    {
        return Err(CatalogueError::OldCatalogue {
            seen,
            got: catalogue.number,
        });
    }

    // A listing that breaks a rule is left out; the rest of the list stays usable.
    catalogue
        .listings
        .retain(|listing| validate_listing(listing).is_ok());

    Ok(catalogue)
}

/// `true` when `path` is a normalised signature path: relative, forward slashes only, lower
/// case, no empty, `.` or `..` segment, no colon, no control character, at most
/// [`MAX_SIGNATURE_PATH_LENGTH`] characters (the same rule the server and the interface use).
pub fn is_valid_signature_path(path: &str) -> bool {
    if path.is_empty() || path.chars().count() > MAX_SIGNATURE_PATH_LENGTH {
        return false;
    }
    if path.chars().any(|ch| {
        ch.is_control() || ch == '\\' || ch == ':' || ch.to_lowercase().ne(std::iter::once(ch))
    }) {
        return false;
    }
    path.split('/')
        .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

/// `true` when `id` is exactly 11 characters of `[A-Za-z0-9_-]` (a YouTube video id).
pub fn is_valid_youtube_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `true` when a video thumbnail address is on the files host's `pics/` folder, ends in
/// `.webp` and has no query, fragment, space, control character or `..`.
pub fn is_valid_video_thumbnail(url: &str) -> bool {
    url.starts_with(VIDEO_THUMBNAIL_PREFIX)
        && url.len() > VIDEO_THUMBNAIL_PREFIX.len() + ".webp".len()
        && url.ends_with(".webp")
        && !url.contains("..")
        && !url
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace() || matches!(ch, '?' | '#' | '\\'))
}

/// Every rule a listing has to keep, on top of its shape. The error names the listing.
fn validate_listing(listing: &Listing) -> Result<(), CatalogueError> {
    validate_signature_paths(listing)?;
    validate_video(listing)?;
    validate_labels(listing)?;
    validate_source_url(listing)?;
    validate_needs_redline(listing)
}

/// Refuses a listing whose video breaks the id or thumbnail rules.
fn validate_video(listing: &Listing) -> Result<(), CatalogueError> {
    let Some(video) = listing.video.as_ref() else {
        return Ok(());
    };
    if !is_valid_youtube_id(&video.youtube_id) {
        return Err(CatalogueError::Malformed(format!(
            "{}: video.youtubeId is not 11 characters of letters, digits, - and _",
            listing.id
        )));
    }
    if let Some(thumbnail) = video.thumbnail.as_deref()
        && !is_valid_video_thumbnail(thumbnail)
    {
        return Err(CatalogueError::Malformed(format!(
            "{}: video.thumbnail is not a picture on the Redline files host",
            listing.id
        )));
    }
    Ok(())
}

/// Refuses a `needsRedline` that is not a plain version: a requirement that cannot be read
/// must not be taken for "none".
fn validate_needs_redline(listing: &Listing) -> Result<(), CatalogueError> {
    match listing.needs_redline.as_deref() {
        Some(version) if parse_redline_version(version).is_none() => {
            Err(CatalogueError::Malformed(format!(
                "{}: needsRedline is not a version like 0.4.0",
                listing.id
            )))
        }
        _ => Ok(()),
    }
}

/// `"0.4.0"` as numbers that compare; nothing else reads.
fn parse_redline_version(version: &str) -> Option<[u32; 3]> {
    let mut parts = version.split('.');
    let mut next = || -> Option<u32> {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        part.parse().ok()
    };
    let numbers = [next()?, next()?, next()?];
    parts.next().is_none().then_some(numbers)
}

impl Listing {
    /// Whether this Redline (`current`, such as "0.3.1") is too old to install the listing.
    pub fn needs_newer_redline(&self, current: &str) -> bool {
        let Some(needed) = self.needs_redline.as_deref() else {
            return false;
        };
        match (
            parse_redline_version(needed),
            parse_redline_version(current),
        ) {
            (Some(needed), Some(current)) => needed > current,
            _ => true,
        }
    }
}

/// `true` when `raw` is a valid `https://` URL on an allowlisted source-hosting domain
/// (`github.com`, `www.github.com`, `gitlab.com`, `www.gitlab.com`, or `codeberg.org`)
/// with a non-empty repository path and no credentials, custom port, or unsafe characters.
pub fn is_valid_source_url(raw: &str) -> bool {
    if raw.is_empty()
        || raw.len() > 500
        || raw.contains("..")
        || raw.chars().any(|ch| {
            ch.is_control()
                || ch.is_whitespace()
                || matches!(ch, '\\' | '"' | '\'' | '<' | '>' | '`')
        })
    {
        return false;
    }
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.port().is_some()
    {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    if !ALLOWED_SOURCE_URL_HOSTS.contains(&host.to_ascii_lowercase().as_str()) {
        return false;
    }
    let path = parsed.path();
    path.len() > 1 && !path.contains("..")
}

/// Refuses a listing whose source link is not on an allowlisted host.
fn validate_source_url(listing: &Listing) -> Result<(), CatalogueError> {
    match listing.source_url.as_deref() {
        Some(url) if !is_valid_source_url(url) => Err(CatalogueError::Malformed(format!(
            "{}: sourceUrl must be an https:// URL on github.com, gitlab.com, or codeberg.org",
            listing.id
        ))),
        _ => Ok(()),
    }
}

/// Refuses a listing whose labels contain an empty or whitespace-only entry.
fn validate_labels(listing: &Listing) -> Result<(), CatalogueError> {
    if listing.labels.iter().any(|label| label.trim().is_empty()) {
        return Err(CatalogueError::Malformed(format!(
            "{}: labels contains an empty string",
            listing.id
        )));
    }
    Ok(())
}

/// Refuses a listing whose overlay signatures break the limits, naming the first one.
fn validate_signature_paths(listing: &Listing) -> Result<(), CatalogueError> {
    for version in &listing.versions {
        let Some(paths) = version.signature_paths.as_ref() else {
            continue;
        };
        if paths.len() > MAX_SIGNATURE_PATHS {
            return Err(CatalogueError::Malformed(format!(
                "{}@{}: signaturePaths has more than {MAX_SIGNATURE_PATHS} entries",
                listing.id, version.version
            )));
        }
        if let Some(bad) = paths.iter().find(|path| !is_valid_signature_path(path)) {
            return Err(CatalogueError::Malformed(format!(
                "{}@{}: signaturePaths holds a path that is not a lower-case relative path: {bad:?}",
                listing.id, version.version
            )));
        }
    }
    Ok(())
}

/// Check a `catalogue.json` file and read it, in that order.
///
/// `trusted` is the only key the launcher accepts. `last_seen_number` is the
/// number of the catalogue already in use: a file with a lower number is a
/// stale copy and is refused, the same number is accepted as a repeat.
pub fn parse_and_verify(
    bytes: &[u8],
    trusted: &TrustedKey,
    last_seen_number: Option<u64>,
) -> Result<Catalogue, CatalogueError> {
    let envelope: Envelope = serde_json::from_slice(bytes)
        .map_err(|error| CatalogueError::Malformed(error.to_string()))?;

    if envelope.signature.key_id != trusted.key_id {
        return Err(CatalogueError::UntrustedKey {
            expected: trusted.key_id.clone(),
            got: envelope.signature.key_id.clone(),
        });
    }

    verify_payload_signature_and_parse(
        envelope.payload.get(),
        &envelope.signature.value,
        &trusted.public_key,
        last_seen_number,
    )
}

/// Checks a `catalogue.json` envelope signed by a quarterly server key whose
/// `signature.authorization` is signed by the offline `master` key (CONCEPT §5).
pub fn parse_and_verify_with_master(
    bytes: &[u8],
    master: &MasterTrustedKey,
    last_seen_number: Option<u64>,
    now_unix_secs: u64,
) -> Result<Catalogue, CatalogueError> {
    let envelope: Envelope = serde_json::from_slice(bytes)
        .map_err(|error| CatalogueError::Malformed(error.to_string()))?;

    let Some(auth) = envelope.signature.authorization.as_ref() else {
        return Err(CatalogueError::BadSignature);
    };

    if auth.key_id.trim().is_empty() || auth.key_id != envelope.signature.key_id {
        return Err(CatalogueError::UntrustedKey {
            expected: auth.key_id.clone(),
            got: envelope.signature.key_id.clone(),
        });
    }

    let not_before = cache::parse_rfc3339_unix_secs(&auth.not_before).ok_or_else(|| {
        CatalogueError::Malformed("server key authorization notBefore is invalid".to_string())
    })?;
    let not_after = cache::parse_rfc3339_unix_secs(&auth.not_after).ok_or_else(|| {
        CatalogueError::Malformed("server key authorization notAfter is invalid".to_string())
    })?;
    if not_before > not_after {
        return Err(CatalogueError::Malformed(
            "server key authorization window is inverted".to_string(),
        ));
    }
    if not_after.saturating_sub(not_before) > MAX_SERVER_KEY_VALIDITY_SECS {
        return Err(CatalogueError::Malformed(
            "server key authorization exceeds the 100-day quarterly limit".to_string(),
        ));
    }

    let now_i64 = i64::try_from(now_unix_secs)
        .map_err(|_| CatalogueError::Malformed("clock timestamp overflow".to_string()))?;
    if now_i64 < not_before || now_i64 > not_after {
        return Err(CatalogueError::ExpiredKey {
            key_id: auth.key_id.clone(),
        });
    }

    let master_verifying_key =
        VerifyingKey::from_bytes(&master.public_key).map_err(|_| CatalogueError::BadSignature)?;
    let master_sig_bytes = BASE64
        .decode(&auth.master_signature)
        .map_err(|_| CatalogueError::BadSignature)?;
    if master_sig_bytes.len() != 64 {
        return Err(CatalogueError::BadSignature);
    }
    let master_sig =
        Signature::from_slice(&master_sig_bytes).map_err(|_| CatalogueError::BadSignature)?;

    let auth_message = format!(
        "{SERVER_KEY_AUTH_DOMAIN}\n{}\n{}\n{}\n{}",
        auth.key_id, auth.public_key, auth.not_before, auth.not_after
    );
    if master_verifying_key
        .verify_strict(auth_message.as_bytes(), &master_sig)
        .is_err()
    {
        return Err(CatalogueError::BadSignature);
    }

    let server_pub_bytes = BASE64
        .decode(&auth.public_key)
        .map_err(|_| CatalogueError::BadSignature)?;
    let server_pub: [u8; 32] = server_pub_bytes
        .try_into()
        .map_err(|_| CatalogueError::BadSignature)?;

    verify_payload_signature_and_parse(
        envelope.payload.get(),
        &envelope.signature.value,
        &server_pub,
        last_seen_number,
    )
}

/// Verifies `bytes` against any single key or master->server key in `keys`,
/// returning the verified [`Catalogue`] on the first match.
pub fn parse_and_verify_any(
    bytes: &[u8],
    keys: &[VerificationKey],
    last_seen_number: Option<u64>,
    now_unix_secs: u64,
) -> Result<Catalogue, CatalogueError> {
    if keys.is_empty() {
        return Err(CatalogueError::BadSignature);
    }

    let mut last_error: Option<CatalogueError> = None;
    for key in keys {
        let outcome = match key {
            VerificationKey::Single(trusted) => parse_and_verify(bytes, trusted, last_seen_number),
            VerificationKey::Master(master) => {
                parse_and_verify_with_master(bytes, master, last_seen_number, now_unix_secs)
            }
        };
        match outcome {
            Ok(catalogue) => return Ok(catalogue),
            Err(error) => last_error = Some(error),
        }
    }

    Err(last_error.unwrap_or(CatalogueError::BadSignature))
}

/// Returns `true` if `name` is a Windows reserved device name (case-insensitive).
fn is_windows_reserved_device_name(name: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    RESERVED
        .iter()
        .any(|reserved| name.eq_ignore_ascii_case(reserved))
}

/// Checks whether `id` follows the SDK mod-ID rule (FIRST-BUILD-SPEC §3.2):
/// - 3 to 96 ASCII characters drawn from `a-z`, `0-9`, `.`, `_`, `-`
/// - must not start or end with `.` and must not contain `..`
/// - must not match a Windows reserved device name (either as a whole or before
///   the first `.`).
pub fn is_valid_mod_id(id: &str) -> bool {
    if !(3..=96).contains(&id.len()) {
        return false;
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    if id.starts_with('.') || id.ends_with('.') || id.contains("..") {
        return false;
    }
    if is_windows_reserved_device_name(id) {
        return false;
    }
    if let Some(first_segment) = id.split('.').next()
        && is_windows_reserved_device_name(first_segment)
    {
        return false;
    }
    true
}

/// Reads and verifies `dir/catalogue.json` if present.
///
/// Returns `Ok(None)` when no cached catalogue exists yet. Rejects files larger
/// than 16 MiB or unreadable files as [`CatalogueError::Malformed`], and
/// verifies the file via [`parse_and_verify`].
pub fn load_cached_catalogue(
    dir: &Path,
    trusted: &TrustedKey,
    last_seen_number: Option<u64>,
) -> Result<Option<Catalogue>, CatalogueError> {
    let path = dir.join(CACHE_FILE_NAME);
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(CatalogueError::Malformed(format!(
                "could not open cached catalogue: {error}"
            )));
        }
    };

    let metadata = file.metadata().map_err(|error| {
        CatalogueError::Malformed(format!("could not inspect cached catalogue: {error}"))
    })?;
    if !metadata.is_file() {
        return Err(CatalogueError::Malformed(
            "cached catalogue path is not a regular file".to_string(),
        ));
    }
    if metadata.len() > MAX_CATALOGUE_BYTES {
        return Err(CatalogueError::Malformed(format!(
            "cached catalogue exceeds the {MAX_CATALOGUE_BYTES}-byte limit"
        )));
    }

    let mut bytes = Vec::new();
    file.take(MAX_CATALOGUE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            CatalogueError::Malformed(format!("could not read cached catalogue: {error}"))
        })?;
    if bytes.len() as u64 > MAX_CATALOGUE_BYTES {
        return Err(CatalogueError::Malformed(format!(
            "cached catalogue exceeds the {MAX_CATALOGUE_BYTES}-byte limit"
        )));
    }

    parse_and_verify(&bytes, trusted, last_seen_number).map(Some)
}

#[cfg(test)]
mod tests;
