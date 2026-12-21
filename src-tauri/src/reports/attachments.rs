//! Magic-byte validated report attachments, in-memory draft staging under opaque
//! IDs (F13), safe filename sanitization, `data:` URI preview encoding, and a
//! pure-Rust RFC 7578 `multipart/form-data` encoder (zero new crate dependencies).

use std::fs;
use std::io::Read as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use sha2::Digest as _;
use sha2::Sha256;

use super::DraftAttachment;
use super::DraftAttachmentKind;
use super::PickAttachmentsResult;
use super::ReportsRuntime;

/// Maximum screenshots allowed per bug report (matches backend `MAX_REPORT_IMAGES`).
pub const MAX_REPORT_IMAGES: usize = 4;

/// Maximum video clips allowed per bug report (matches backend `MAX_REPORT_CLIPS`).
pub const MAX_REPORT_CLIPS: usize = 1;

/// Maximum size of a single image attachment (5 MiB).
pub const MAX_IMAGE_BYTES: usize = 5 * 1024 * 1024;

/// Maximum size of a clip poster thumbnail (1 MiB).
pub const MAX_POSTER_BYTES: usize = 1024 * 1024;

/// Maximum size of a single clip attachment (15 MiB).
pub const MAX_CLIP_BYTES: usize = 15 * 1024 * 1024;

/// Maximum size of the scrubbed game log attachment (2 MiB).
pub const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

static BOUNDARY_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Validated image formats detected by magic bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageFormat {
    Png,
    Jpeg,
    Webp,
}

impl ImageFormat {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Webp => "image/webp",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "jpg",
            Self::Webp => "webp",
        }
    }
}

/// Validated video clip formats detected by magic bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClipFormat {
    Mp4,
    Webm,
}

impl ClipFormat {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Mp4 => "video/mp4",
            Self::Webm => "video/webm",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Mp4 => "mp4",
            Self::Webm => "webm",
        }
    }
}

/// In-memory staged attachment held inside [`ReportsRuntime`] under an opaque ID.
#[derive(Debug, Clone)]
pub(crate) struct StagedDraftAttachment {
    pub id: String,
    pub kind: DraftAttachmentKind,
    pub file_name: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
}

impl StagedDraftAttachment {
    pub fn to_public(&self) -> DraftAttachment {
        let preview_data_url = match self.kind {
            DraftAttachmentKind::Image => Some(encode_data_url(&self.content_type, &self.bytes)),
            DraftAttachmentKind::Clip => None,
        };
        DraftAttachment {
            id: self.id.clone(),
            kind: self.kind,
            file_name: self.file_name.clone(),
            content_type: self.content_type.clone(),
            size_bytes: self.bytes.len() as u64,
            preview_data_url,
        }
    }
}

/// Text form field for RFC 7578 `multipart/form-data`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipartField {
    pub name: String,
    pub value: String,
}

/// Binary or text file part for RFC 7578 `multipart/form-data`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultipartFile {
    pub field_name: String,
    pub file_name: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
}

/// Detects PNG, JPEG, or WebP from magic bytes (matching backend `detectImageMagic`).
pub fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 8
        && bytes[0] == 0x89
        && bytes[1] == 0x50
        && bytes[2] == 0x4E
        && bytes[3] == 0x47
        && bytes[4] == 0x0D
        && bytes[5] == 0x0A
        && bytes[6] == 0x1A
        && bytes[7] == 0x0A
    {
        return Some(ImageFormat::Png);
    }

    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some(ImageFormat::Jpeg);
    }

    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }

    None
}

/// Detects MP4 (`ftyp` box) or WebM (EBML header) from magic bytes (matching backend `detectClipMagic`).
pub fn detect_clip_format(bytes: &[u8]) -> Option<ClipFormat> {
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let box_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if box_size == 0 || box_size >= 8 {
            return Some(ClipFormat::Mp4);
        }
    }

    if bytes.len() >= 4
        && bytes[0] == 0x1A
        && bytes[1] == 0x45
        && bytes[2] == 0xDF
        && bytes[3] == 0xA3
    {
        return Some(ClipFormat::Webm);
    }

    None
}

/// Encodes validated image bytes as a `data:<mime>;base64,...` URI for safe rendering
/// under the locked F13 Content Security Policy.
pub fn encode_data_url(content_type: &str, bytes: &[u8]) -> String {
    format!("data:{content_type};base64,{}", BASE64.encode(bytes))
}

/// Encodes validated binary bytes as standard base64 for Tauri IPC transfer.
pub fn encode_base64(bytes: &[u8]) -> String {
    BASE64.encode(bytes)
}

/// Sanitizes an untrusted filename to a safe single-segment ASCII name with
/// optional normalized extension (no directory separators, no `..`, no control chars).
pub fn sanitize_file_name(raw_name: &str, enforced_extension: Option<&str>) -> String {
    let base_only = raw_name.rsplit(['/', '\\']).next().unwrap_or("").trim();

    let (stem_raw, existing_ext) = match base_only.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => (stem, Some(ext)),
        _ => (base_only, None),
    };

    let clean_stem = sanitize_name_component(stem_raw, 80);
    let stem = if clean_stem.is_empty() {
        "attachment".to_string()
    } else {
        clean_stem
    };

    if let Some(ext) = enforced_extension {
        let clean_ext = sanitize_extension(ext);
        if clean_ext.is_empty() {
            stem
        } else {
            format!("{stem}.{clean_ext}")
        }
    } else if let Some(ext) = existing_ext {
        let clean_ext = sanitize_extension(ext);
        if clean_ext.is_empty() {
            stem
        } else {
            format!("{stem}.{clean_ext}")
        }
    } else {
        stem
    }
}

fn sanitize_name_component(raw: &str, max_len: usize) -> String {
    let mut clean = String::with_capacity(raw.len().min(max_len));
    let mut prev_dot = false;
    for ch in raw.chars() {
        let mapped = if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            ch
        } else {
            '_'
        };
        if mapped == '.' {
            if clean.is_empty() || prev_dot {
                continue;
            }
            prev_dot = true;
        } else {
            prev_dot = false;
        }
        clean.push(mapped);
        if clean.len() >= max_len {
            break;
        }
    }
    clean.trim_matches('.').to_string()
}

fn sanitize_extension(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .take(12)
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

/// Validates raw bytes against `kind` (size cap + magic bytes) and stages them
/// in `runtime` under a fresh opaque draft ID.
pub fn stage_attachment_bytes(
    runtime: &ReportsRuntime,
    kind: DraftAttachmentKind,
    raw_file_name: &str,
    bytes: Vec<u8>,
) -> Result<DraftAttachment, String> {
    if bytes.is_empty() {
        return Err("That file is empty.".to_string());
    }

    let (content_type, extension) = match kind {
        DraftAttachmentKind::Image => {
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err("Screenshots must be 5 MiB or smaller.".to_string());
            }
            let fmt = detect_image_format(&bytes)
                .ok_or_else(|| "Only PNG, JPEG, and WebP screenshots are supported.".to_string())?;
            (fmt.content_type(), fmt.extension())
        }
        DraftAttachmentKind::Clip => {
            if bytes.len() > MAX_CLIP_BYTES {
                return Err("Clips must be 15 MiB or smaller.".to_string());
            }
            let fmt = detect_clip_format(&bytes)
                .ok_or_else(|| "Only MP4 and WebM clips are supported.".to_string())?;
            (fmt.content_type(), fmt.extension())
        }
    };

    let safe_name = sanitize_file_name(raw_file_name, Some(extension));
    let mut guard = runtime
        .draft_attachments
        .lock()
        .map_err(|_| "Draft attachment state lock failed.".to_string())?;

    let existing_count = guard.iter().filter(|item| item.kind == kind).count();
    match kind {
        DraftAttachmentKind::Image if existing_count >= MAX_REPORT_IMAGES => {
            return Err(format!(
                "You can attach at most {MAX_REPORT_IMAGES} screenshots per report."
            ));
        }
        DraftAttachmentKind::Clip if existing_count >= MAX_REPORT_CLIPS => {
            return Err("You can attach at most 1 clip per report.".to_string());
        }
        _ => {}
    }

    let staged = StagedDraftAttachment {
        id: runtime.next_draft_id(),
        kind,
        file_name: safe_name,
        content_type: content_type.to_string(),
        bytes,
    };
    let public = staged.to_public();
    guard.push(staged);
    Ok(public)
}

/// Reads files chosen by the native `rfd` picker (never paths from JS), caps
/// reads so huge files are rejected without loading them into memory, validates
/// magic bytes and counts, and returns the updated staged attachment list.
pub fn stage_attachment_files_from_paths(
    runtime: &ReportsRuntime,
    kind: DraftAttachmentKind,
    paths: &[PathBuf],
) -> Result<PickAttachmentsResult, String> {
    let max_bytes = match kind {
        DraftAttachmentKind::Image => MAX_IMAGE_BYTES,
        DraftAttachmentKind::Clip => MAX_CLIP_BYTES,
    };
    let mut first_error: Option<String> = None;

    for path in paths {
        match read_capped_local_file(path, max_bytes, kind) {
            Ok((file_name, bytes)) => {
                if let Err(reason) = stage_attachment_bytes(runtime, kind, &file_name, bytes)
                    && first_error.is_none()
                {
                    first_error = Some(reason);
                }
            }
            Err(reason) => {
                if first_error.is_none() {
                    first_error = Some(reason);
                }
            }
        }
    }

    Ok(PickAttachmentsResult {
        attachments: runtime.list_draft_attachments()?,
        rejected_reason: first_error,
    })
}

fn read_capped_local_file(
    path: &Path,
    max_bytes: usize,
    kind: DraftAttachmentKind,
) -> Result<(String, Vec<u8>), String> {
    let meta = fs::metadata(path).map_err(|_| "Could not read that file.".to_string())?;
    if !meta.is_file() {
        return Err("Choose a regular file.".to_string());
    }
    if meta.len() == 0 {
        return Err("That file is empty.".to_string());
    }
    if meta.len() > max_bytes as u64 {
        return Err(match kind {
            DraftAttachmentKind::Image => "Screenshots must be 5 MiB or smaller.".to_string(),
            DraftAttachmentKind::Clip => "Clips must be 15 MiB or smaller.".to_string(),
        });
    }

    let file = fs::File::open(path).map_err(|_| "Could not open that file.".to_string())?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "Could not read that file.".to_string())?;

    if bytes.len() > max_bytes {
        return Err(match kind {
            DraftAttachmentKind::Image => "Screenshots must be 5 MiB or smaller.".to_string(),
            DraftAttachmentKind::Clip => "Clips must be 15 MiB or smaller.".to_string(),
        });
    }

    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("attachment")
        .to_string();
    Ok((file_name, bytes))
}

/// Encodes text fields and file parts as an RFC 7578 `multipart/form-data` payload,
/// returning `(content_type_header, body_bytes)`.
pub fn encode_multipart_form_data(
    fields: &[MultipartField],
    files: &[MultipartFile],
) -> (String, Vec<u8>) {
    let boundary = generate_non_colliding_boundary(fields, files);
    let mut body = Vec::new();

    for field in fields {
        let safe_name = sanitize_header_param(&field.name);
        body.extend_from_slice(b"--");
        body.extend_from_slice(boundary.as_bytes());
        body.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"");
        body.extend_from_slice(safe_name.as_bytes());
        body.extend_from_slice(b"\"\r\n\r\n");
        body.extend_from_slice(field.value.as_bytes());
        body.extend_from_slice(b"\r\n");
    }

    for file in files {
        let safe_field = sanitize_header_param(&file.field_name);
        let safe_file = sanitize_header_param(&sanitize_file_name(&file.file_name, None));
        let safe_mime = sanitize_header_value(&file.content_type);

        body.extend_from_slice(b"--");
        body.extend_from_slice(boundary.as_bytes());
        body.extend_from_slice(b"\r\nContent-Disposition: form-data; name=\"");
        body.extend_from_slice(safe_field.as_bytes());
        body.extend_from_slice(b"\"; filename=\"");
        body.extend_from_slice(safe_file.as_bytes());
        body.extend_from_slice(b"\"\r\nContent-Type: ");
        body.extend_from_slice(safe_mime.as_bytes());
        body.extend_from_slice(b"\r\n\r\n");
        body.extend_from_slice(&file.bytes);
        body.extend_from_slice(b"\r\n");
    }

    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"--\r\n");

    (format!("multipart/form-data; boundary={boundary}"), body)
}

fn sanitize_header_param(raw: &str) -> String {
    raw.chars()
        .filter(|&ch| ch.is_ascii() && !ch.is_ascii_control() && ch != '"' && ch != '\\')
        .collect()
}

fn sanitize_header_value(raw: &str) -> String {
    raw.chars()
        .filter(|&ch| ch.is_ascii() && !ch.is_ascii_control())
        .collect()
}

fn generate_non_colliding_boundary(fields: &[MultipartField], files: &[MultipartFile]) -> String {
    loop {
        let seq = BOUNDARY_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut hasher = Sha256::new();
        hasher.update(seq.to_le_bytes());
        hasher.update(std::process::id().to_le_bytes());
        hasher.update((fields.len() as u64).to_le_bytes());
        hasher.update((files.len() as u64).to_le_bytes());
        for field in fields {
            hasher.update((field.value.len() as u64).to_le_bytes());
        }
        for file in files {
            hasher.update((file.bytes.len() as u64).to_le_bytes());
        }
        let digest = hasher.finalize();
        let mut hex = String::with_capacity(32);
        for byte in &digest[..16] {
            use std::fmt::Write as _;
            let _ = write!(&mut hex, "{byte:02x}");
        }
        let candidate = format!("----RedlineBoundary{hex}");
        let needle = candidate.as_bytes();

        let collides_field = fields
            .iter()
            .any(|field| contains_subslice(field.value.as_bytes(), needle));
        let collides_file = files
            .iter()
            .any(|file| contains_subslice(&file.bytes, needle));
        if !collides_field && !collides_file {
            return candidate;
        }
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}
