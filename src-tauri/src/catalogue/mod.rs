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
use serde::Serialize;
use serde_json::value::RawValue;
use std::fs;
use std::io::Read as _;
use std::path::Path;

pub mod cache;

#[cfg(dev)]
pub mod dev_catalogue;

/// Name of the cached signed catalogue file inside Redline's local config directory.
pub const CACHE_FILE_NAME: &str = "catalogue.json";

/// Upper limit on a cached `catalogue.json` file (16 MiB).
pub const MAX_CATALOGUE_BYTES: u64 = 16 * 1024 * 1024;

/// Standard base64 with mandatory padding, the way the server writes signatures.
pub(crate) const BASE64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::RequireCanonical),
);

/// The one signing key the launcher accepts for the mods list.
pub struct TrustedKey {
    pub key_id: String,
    pub public_key: [u8; 32],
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
    pub status: Vec<StatusMessage>,
    pub news: Vec<NewsPost>,
    pub builds: Vec<GameBuild>,
    pub listings: Vec<Listing>,
}

/// One message the server wants to show, with how urgent it is.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusMessage {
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
    pub addons: Vec<serde_json::Value>,
    pub donation_link: Option<String>,
    pub broken_for_builds: Vec<u64>,
    pub versions: Vec<Version>,
}

/// What kind of entry a listing is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ListingKind {
    Mod,
    Pack,
    Tool,
}

/// One entry of a pack: another listing the pack pulls in.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub mod_id: String,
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
    pub pulled: Option<PulledReason>,
    pub not_working_on: Vec<u64>,
    /// Only a tool has this; it is left out entirely for mods and packs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_file: Option<String>,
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

/// The signature half of the envelope.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnvelopeSignature {
    key_id: String,
    value: String,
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

    let signature_bytes = BASE64
        .decode(&envelope.signature.value)
        .map_err(|_| CatalogueError::BadSignature)?;
    if signature_bytes.len() != 64 {
        return Err(CatalogueError::BadSignature);
    }

    // A trusted key that is not a valid Ed25519 key can never verify anything,
    // so the same answer as a wrong signature is the honest one.
    let verifying_key = match VerifyingKey::from_bytes(&trusted.public_key) {
        Ok(key) => key,
        Err(_) => return Err(CatalogueError::BadSignature),
    };
    let signature = match Signature::from_slice(&signature_bytes) {
        Ok(signature) => signature,
        Err(_) => return Err(CatalogueError::BadSignature),
    };
    if verifying_key
        .verify_strict(envelope.payload.get().as_bytes(), &signature)
        .is_err()
    {
        return Err(CatalogueError::BadSignature);
    }

    let catalogue: Catalogue = serde_json::from_str(envelope.payload.get())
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

    Ok(catalogue)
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
