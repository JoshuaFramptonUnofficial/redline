//! Privacy-safe rotating launcher log (`%APPDATA%\Redline\logs\redline.log`, D19).
//!
//! Records structured plain-text UTC lines for launcher actions (startup,
//! catalogue refreshes, installs, updates, removals, switches, report
//! submissions, and failed steps) while stripping user profile paths, URLs,
//! emails, Steam IDs, and IP addresses at write time.
//!
//! Kept small on disk: at most two files (`redline.log` and `redline.log.1`)
//! of 1 MiB each (2 MiB total). Never sent automatically; only read and
//! scrubbed again when the player chooses to attach it to a bug report.

use std::fs;
use std::fs::OpenOptions;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::reports::LogRedactionCounts;
use crate::reports::PreparedLogSummary;
use crate::reports::ReportsRuntime;
use crate::reports::attachments::MAX_LOG_BYTES;
use crate::reports::current_iso_timestamp;
use crate::reports::scrub;

/// Current Redline launcher version from `Cargo.toml`.
pub const LAUNCHER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Subdirectory inside `<state_dir>` (`%APPDATA%\Redline`) holding launcher logs.
pub const LOGS_DIR_NAME: &str = "logs";

/// Active launcher log filename.
pub const LOG_FILE_NAME: &str = "redline.log";

/// Single rotated previous launcher log filename.
pub const PREV_LOG_FILE_NAME: &str = "redline.log.1";

/// Maximum size of each launcher log file before rotation (1 MiB).
pub const MAX_LOG_FILE_BYTES: u64 = 1_048_576;

/// Maximum length of a single sanitized field value in a log line.
const MAX_FIELD_VALUE_BYTES: usize = 512;

/// Serializes log appends and rotation across concurrent Tauri commands.
static LOG_WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Returns `<state_dir>/logs/redline.log`.
pub fn log_file_path(state_dir: &Path) -> PathBuf {
    state_dir.join(LOGS_DIR_NAME).join(LOG_FILE_NAME)
}

/// Returns `<state_dir>/logs/redline.log.1`.
pub fn prev_log_file_path(state_dir: &Path) -> PathBuf {
    state_dir.join(LOGS_DIR_NAME).join(PREV_LOG_FILE_NAME)
}

/// Sanitizes untrusted text for inclusion in `redline.log` using the current
/// process's `USERNAME` and `USERPROFILE` environment variables (on Linux `USER` and `HOME`
/// when those are not set).
///
/// Guarantees single-line output with no NUL bytes, replaces user profile paths
/// with `%USERPROFILE%`, replaces URLs with `<url>`, and redacts emails,
/// Steam IDs, and IPv4/IPv6 addresses.
pub fn sanitize_log_text(raw: &str) -> String {
    let env_username = crate::platform::user_name_hint();
    let env_userprofile = crate::platform::user_profile_hint();
    sanitize_log_text_with_env(raw, env_username.as_deref(), env_userprofile.as_deref())
}

/// Same as [`sanitize_log_text`] with explicit `USERNAME` and `USERPROFILE`
/// hints for deterministic testing.
pub fn sanitize_log_text_with_env(
    raw: &str,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> String {
    // 1. Strip NUL bytes and collapse control characters / newlines into single spaces.
    let mut single_line = String::with_capacity(raw.len());
    let mut last_was_space = false;
    for ch in raw.chars() {
        if ch == '\0' {
            continue;
        }
        if ch.is_control() || ch.is_whitespace() {
            if !last_was_space && !single_line.is_empty() {
                single_line.push(' ');
                last_was_space = true;
            }
        } else {
            single_line.push(ch);
            last_was_space = false;
        }
    }
    let trimmed = single_line.trim().to_string();
    if trimmed.is_empty() {
        return String::new();
    }

    // 2. Strip URLs (http://, https://, steam://, ws://, wss://, ftp://, file://) -> <url>.
    let after_urls = strip_urls(&trimmed);

    // 3. Replace user profile paths with `%USERPROFILE%`.
    let after_env_profile = if let Some(profile) = env_userprofile
        .map(str::trim)
        .filter(|value| value.len() >= 3)
    {
        replace_userprofile_variants(&after_urls, profile)
    } else {
        after_urls
    };
    let after_paths = replace_profile_paths(&after_env_profile);

    // 4. Redact emails, Steam IDs, and IPv4/IPv6 addresses before username-word
    //    redaction so an email like `<username>@example.com` becomes `<email>`.
    let after_pii = scrub::scrub_non_path_pii(&after_paths);

    // 5. Redact standalone OS username word (if provided) -> <user>.
    let scrubbed =
        if let Some(username) = env_username.map(str::trim).filter(|value| value.len() >= 2) {
            scrub::scrub_username_word(&after_pii, username)
        } else {
            after_pii
        };

    truncate_utf8(&scrubbed, MAX_FIELD_VALUE_BYTES)
}

/// Formats and appends an `[INFO]` structured log line to `<state_dir>/logs/redline.log`.
/// Never logs report body text, handles, URLs, or personal paths.
/// I/O failures are ignored so logging can never disrupt launcher operations.
pub fn log_event(state_dir: &Path, action: &str, fields: &[(&str, &str)]) {
    let line = format_log_line("INFO", action, fields, None);
    let _ = append_log_line(state_dir, &line);
}

/// Formats and appends an `[ERROR]` structured log line to `<state_dir>/logs/redline.log`.
/// I/O failures are ignored so logging can never disrupt launcher operations.
pub fn log_error(state_dir: &Path, action: &str, fields: &[(&str, &str)], error: &str) {
    let line = format_log_line("ERROR", action, fields, Some(error));
    let _ = append_log_line(state_dir, &line);
}

/// Formats a single structured UTC log line (with trailing `\n`).
pub fn format_log_line(
    level: &str,
    action: &str,
    fields: &[(&str, &str)],
    error: Option<&str>,
) -> String {
    let env_username = crate::platform::user_name_hint();
    let env_userprofile = crate::platform::user_profile_hint();
    format_log_line_with_env(
        &current_iso_timestamp(),
        level,
        action,
        fields,
        error,
        env_username.as_deref(),
        env_userprofile.as_deref(),
    )
}

fn format_log_line_with_env(
    timestamp: &str,
    level: &str,
    action: &str,
    fields: &[(&str, &str)],
    error: Option<&str>,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> String {
    let clean_action = sanitize_key(action);
    let mut line = format!("{timestamp} [{level}] action={clean_action}");
    for &(key, value) in fields {
        let clean_key = sanitize_key(key);
        if clean_key.is_empty() {
            continue;
        }
        let clean_val = sanitize_log_text_with_env(value, env_username, env_userprofile);
        if clean_val.is_empty() {
            continue;
        }
        line.push(' ');
        line.push_str(&clean_key);
        line.push('=');
        append_formatted_value(&mut line, &clean_val);
    }
    if let Some(err_text) = error {
        let clean_err = sanitize_log_text_with_env(err_text, env_username, env_userprofile);
        if !clean_err.is_empty() {
            line.push_str(" error=");
            append_formatted_value(&mut line, &clean_err);
        }
    }
    line.push('\n');
    line
}

fn sanitize_key(raw: &str) -> String {
    raw.chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
        .take(32)
        .collect()
}

fn append_formatted_value(out: &mut String, value: &str) {
    let needs_quotes = value
        .chars()
        .any(|ch| ch.is_whitespace() || matches!(ch, '"' | '='));
    if needs_quotes {
        out.push('"');
        for ch in value.chars() {
            if ch == '"' {
                out.push('\'');
            } else {
                out.push(ch);
            }
        }
        out.push('"');
    } else {
        out.push_str(value);
    }
}

/// Appends one already-formatted line (ending with `\n`) to `<state_dir>/logs/redline.log`,
/// rotating to `redline.log.1` whenever appending would exceed [`MAX_LOG_FILE_BYTES`].
pub fn append_log_line(state_dir: &Path, line: &str) -> Result<(), String> {
    append_log_line_with_limit(state_dir, line, MAX_LOG_FILE_BYTES)
}

fn append_log_line_with_limit(
    state_dir: &Path,
    line: &str,
    max_file_bytes: u64,
) -> Result<(), String> {
    let _guard = LOG_WRITE_LOCK
        .lock()
        .map_err(|_| "Launcher log lock failed.".to_string())?;

    let logs_dir = state_dir.join(LOGS_DIR_NAME);
    fs::create_dir_all(&logs_dir)
        .map_err(|error| format!("Could not create launcher logs folder: {error}"))?;

    let active_path = logs_dir.join(LOG_FILE_NAME);
    let prev_path = logs_dir.join(PREV_LOG_FILE_NAME);

    // Refuse to follow symlinks / reparse points.
    if let Ok(meta) = fs::symlink_metadata(&active_path) {
        if !meta.file_type().is_file() {
            return Err("Refusing to write to non-regular launcher log file.".to_string());
        }
        let line_len = line.len() as u64;
        if meta.len() > 0 && meta.len().saturating_add(line_len) > max_file_bytes {
            rotate_log_files(&active_path, &prev_path)?;
        }
    }

    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&active_path)
        .map_err(|error| format!("Could not open launcher log: {error}"))?;
    file.write_all(line.as_bytes())
        .map_err(|error| format!("Could not write launcher log: {error}"))?;
    file.flush()
        .map_err(|error| format!("Could not flush launcher log: {error}"))?;
    Ok(())
}

fn rotate_log_files(active_path: &Path, prev_path: &Path) -> Result<(), String> {
    if let Ok(prev_meta) = fs::symlink_metadata(prev_path) {
        if prev_meta.file_type().is_file() {
            let _ = fs::remove_file(prev_path);
        } else {
            return Err("Refusing to overwrite non-regular rotated log file.".to_string());
        }
    }
    fs::rename(active_path, prev_path)
        .map_err(|error| format!("Could not rotate launcher log: {error}"))
}

/// Reads `redline.log.1` (if present) and `redline.log` from `<state_dir>/logs/`,
/// caps to <= 2 MiB, runs the report PII scrubber over the result, stages the
/// scrubbed bytes in `runtime`, and returns a [`PreparedLogSummary`].
pub fn read_launcher_log_for_report(
    state_dir: &Path,
    runtime: &ReportsRuntime,
) -> Result<PreparedLogSummary, String> {
    let env_username = crate::platform::user_name_hint();
    let env_userprofile = crate::platform::user_profile_hint();
    read_launcher_log_for_report_with_env(
        state_dir,
        runtime,
        env_username.as_deref(),
        env_userprofile.as_deref(),
    )
}

/// Same as [`read_launcher_log_for_report`] with explicit `USERNAME` and
/// `USERPROFILE` hints for deterministic unit tests.
pub fn read_launcher_log_for_report_with_env(
    state_dir: &Path,
    runtime: &ReportsRuntime,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> Result<PreparedLogSummary, String> {
    let Some((raw_bytes, initially_truncated)) = read_combined_launcher_log_bytes(state_dir) else {
        runtime.set_staged_launcher_log(None)?;
        return Ok(PreparedLogSummary {
            available: false,
            file_name: None,
            size_bytes: 0,
            line_count: 0,
            truncated: false,
            redactions: LogRedactionCounts::default(),
            preview_text: String::new(),
        });
    };

    let result = scrub::scrub_raw_log_bytes(
        &raw_bytes,
        initially_truncated,
        env_username,
        env_userprofile,
    );
    if result.text.is_empty() {
        runtime.set_staged_launcher_log(None)?;
        return Ok(PreparedLogSummary {
            available: false,
            file_name: None,
            size_bytes: 0,
            line_count: 0,
            truncated: false,
            redactions: LogRedactionCounts::default(),
            preview_text: String::new(),
        });
    }

    let bytes = result.text.into_bytes();
    let size_bytes = bytes.len() as u64;
    runtime.set_staged_launcher_log(Some(scrub::StagedLog {
        file_name: LOG_FILE_NAME.to_string(),
        bytes,
    }))?;

    Ok(PreparedLogSummary {
        available: true,
        file_name: Some(LOG_FILE_NAME.to_string()),
        size_bytes,
        line_count: result.line_count,
        truncated: result.truncated,
        redactions: result.redactions,
        preview_text: result.preview_text,
    })
}

/// Reads `redline.log.1` followed by `redline.log`, taking the trailing `MAX_LOG_BYTES`
/// (2 MiB) if combined bytes exceed the cap. Rejects symlinks/non-regular files.
fn read_combined_launcher_log_bytes(state_dir: &Path) -> Option<(Vec<u8>, bool)> {
    let _guard = LOG_WRITE_LOCK.lock().ok()?;
    let active_path = log_file_path(state_dir);
    let prev_path = prev_log_file_path(state_dir);

    let (active_bytes, active_trunc) = read_regular_tail(&active_path, MAX_LOG_BYTES);
    let remaining_budget = MAX_LOG_BYTES.saturating_sub(active_bytes.len());
    let (prev_bytes, prev_trunc) = if remaining_budget > 0 {
        read_regular_tail(&prev_path, remaining_budget)
    } else {
        let prev_exists = fs::symlink_metadata(&prev_path)
            .ok()
            .is_some_and(|meta| meta.file_type().is_file() && meta.len() > 0);
        (Vec::new(), prev_exists)
    };

    if prev_bytes.is_empty() && active_bytes.is_empty() {
        return None;
    }

    let mut combined = Vec::with_capacity(prev_bytes.len() + active_bytes.len());
    combined.extend_from_slice(&prev_bytes);
    if !prev_bytes.is_empty() && !active_bytes.is_empty() && !prev_bytes.ends_with(b"\n") {
        combined.push(b'\n');
    }
    combined.extend_from_slice(&active_bytes);

    let mut truncated = active_trunc || prev_trunc;
    if combined.len() > MAX_LOG_BYTES {
        let cut = combined.len() - MAX_LOG_BYTES;
        combined.drain(..cut);
        truncated = true;
    }

    Some((combined, truncated))
}

fn read_regular_tail(path: &Path, max_bytes: usize) -> (Vec<u8>, bool) {
    if max_bytes == 0 {
        return (Vec::new(), false);
    }
    let Ok(meta) = fs::symlink_metadata(path) else {
        return (Vec::new(), false);
    };
    if !meta.file_type().is_file() || meta.len() == 0 {
        return (Vec::new(), false);
    }
    let Ok(mut file) = fs::File::open(path) else {
        return (Vec::new(), false);
    };
    let file_len = meta.len();
    let truncated = file_len > max_bytes as u64;
    if truncated {
        use std::io::Seek as _;
        use std::io::SeekFrom;
        if file.seek(SeekFrom::End(-(max_bytes as i64))).is_err() {
            return (Vec::new(), false);
        }
    }
    let mut buf = Vec::with_capacity(file_len.min(max_bytes as u64) as usize);
    if file.take(max_bytes as u64).read_to_end(&mut buf).is_err() {
        return (Vec::new(), false);
    }
    (buf, truncated)
}

fn strip_urls(input: &str) -> String {
    const SCHEMES: &[&[u8]] = &[
        b"https://",
        b"http://",
        b"steam://",
        b"wss://",
        b"ws://",
        b"ftp://",
        b"file://",
    ];

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        let matched = if i == 0 || !bytes[i - 1].is_ascii_alphanumeric() {
            SCHEMES.iter().find(|scheme| {
                bytes[i..].len() >= scheme.len()
                    && bytes[i..i + scheme.len()].eq_ignore_ascii_case(scheme)
            })
        } else {
            None
        };

        if let Some(scheme) = matched {
            let mut end = i + scheme.len();
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && !matches!(bytes[end], b'"' | b'\'' | b'<' | b'>')
            {
                end += 1;
            }
            // Trim trailing sentence punctuation outside the URL.
            while end > i + scheme.len()
                && matches!(bytes[end - 1], b'.' | b',' | b';' | b')' | b']')
            {
                end -= 1;
            }
            out.push_str("<url>");
            i = end;
            continue;
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn replace_userprofile_variants(input: &str, profile: &str) -> String {
    let trimmed = profile.trim_end_matches(['\\', '/']);
    if trimmed.len() < 3 {
        return input.to_string();
    }
    let mut variants = vec![trimmed.to_string()];
    let fwd = trimmed.replace('\\', "/");
    if !variants.contains(&fwd) {
        variants.push(fwd);
    }
    let escaped = trimmed.replace('\\', "\\\\");
    if !variants.contains(&escaped) {
        variants.push(escaped);
    }

    let mut current = input.to_string();
    for variant in variants {
        current = replace_case_insensitive_literal(&current, &variant, "%USERPROFILE%");
    }
    current
}

fn replace_case_insensitive_literal(input: &str, needle: &str, replacement: &str) -> String {
    if needle.is_empty() {
        return input.to_string();
    }
    let needle_lower = needle.to_ascii_lowercase();
    let input_lower = input.to_ascii_lowercase();
    let nlen = needle_lower.len();

    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < input.len() {
        if i + nlen <= input.len()
            && input.is_char_boundary(i)
            && input.is_char_boundary(i + nlen)
            && input_lower[i..i + nlen] == needle_lower
        {
            out.push_str(replacement);
            i += nlen;
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

/// Replaces Windows (`C:\Users\<name>`, `C:/Users/<name>`, `C:\\Users\\<name>`)
/// and POSIX (`/Users/<name>`, `/home/<name>`) profile prefixes with `%USERPROFILE%`.
pub(crate) fn replace_profile_paths(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;

    while i < bytes.len() {
        if let Some(prefix_len) = match_profile_prefix(bytes, i) {
            let seg_start = i + prefix_len;
            let seg_end = scan_profile_username_segment(input, seg_start);
            if seg_end > seg_start {
                out.push_str("%USERPROFILE%");
                i = seg_end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn match_profile_prefix(bytes: &[u8], i: usize) -> Option<usize> {
    if i + 2 < bytes.len() && bytes[i].is_ascii_alphabetic() && bytes[i + 1] == b':' {
        if i > 0 && bytes[i - 1].is_ascii_alphanumeric() {
            return None;
        }
        let rest = &bytes[i + 2..];
        let sep_len = match_sep(rest)?;
        let after_sep = &rest[sep_len..];
        if after_sep.len() >= 5 && after_sep[..5].eq_ignore_ascii_case(b"users") {
            let after_users = &after_sep[5..];
            let sep2_len = match_sep(after_users)?;
            return Some(2 + sep_len + 5 + sep2_len);
        }
    }

    if bytes[i] == b'/' && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric()) {
        let rest = &bytes[i..];
        if rest.len() >= 7 && rest[..7].eq_ignore_ascii_case(b"/users/") {
            return Some(7);
        }
        if rest.len() >= 6 && rest[..6].eq_ignore_ascii_case(b"/home/") {
            return Some(6);
        }
    }

    None
}

fn match_sep(slice: &[u8]) -> Option<usize> {
    if slice.starts_with(b"\\\\") {
        Some(2)
    } else if slice.starts_with(b"\\") || slice.starts_with(b"/") {
        Some(1)
    } else {
        None
    }
}

fn scan_profile_username_segment(input: &str, start: usize) -> usize {
    let mut end = start;
    for ch in input[start..].chars() {
        if matches!(
            ch,
            '\\' | '/' | '"' | '\'' | '\r' | '\n' | '\t' | ',' | ';' | ')' | ']' | '}' | '>'
        ) {
            break;
        }
        if ch == ' ' {
            let rest = &input[end + 1..];
            if let Some(sep_idx) = rest.find(['\\', '/', '\r', '\n', '"', '\'']) {
                let maybe_more = &rest[..sep_idx];
                if !maybe_more.is_empty()
                    && maybe_more.len() <= 24
                    && !maybe_more.contains(':')
                    && rest.as_bytes()[sep_idx] != b'\r'
                    && rest.as_bytes()[sep_idx] != b'\n'
                    && maybe_more
                        .chars()
                        .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'))
                {
                    end += ch.len_utf8();
                    continue;
                }
            }
            break;
        }
        end += ch.len_utf8();
    }
    end
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-log-test-{label}-{pid}-{seq}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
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

    #[test]
    fn sanitize_replaces_profile_paths_urls_ips_emails_and_control_chars() {
        let raw = "Failed reading C:\\Users\\Alice\\AppData\\Roaming\\Redline\\file.zip\n\
                   from https://example.com/secret?token=123 at 192.168.1.42 (also D:\\Custom\\AliceHome\\x\0)\r\n\
                   contact alice@example.com or C:/Users/Bob/Mods";
        let clean = sanitize_log_text_with_env(raw, Some("Alice"), Some(r"D:\Custom\AliceHome"));

        assert!(!clean.contains("Alice"));
        assert!(!clean.contains("Bob"));
        assert!(!clean.contains("https://example.com"));
        assert!(!clean.contains("secret?token=123"));
        assert!(!clean.contains("192.168.1.42"));
        assert!(!clean.contains("alice@example.com"));
        assert!(!clean.contains('\n'));
        assert!(!clean.contains('\r'));
        assert!(!clean.contains('\0'));

        assert!(clean.contains(r"%USERPROFILE%\AppData\Roaming\Redline\file.zip"));
        assert!(clean.contains("%USERPROFILE%/Mods"));
        assert!(clean.contains(r"%USERPROFILE%\x"));
        assert!(clean.contains("<url>"));
        assert!(clean.contains("<ip>"));
        assert!(clean.contains("<email>"));
    }

    #[test]
    fn logged_action_sequence_contains_no_profile_path_url_or_report_text() {
        let dir = TempDir::new("actions");
        let runtime = ReportsRuntime::default();

        // Write a full sequence of launcher actions, including a failed step
        // containing a profile path and a secret URL.
        let lines = [
            format_log_line_with_env(
                "2026-12-14T17:00:00Z",
                "INFO",
                "startup",
                &[("version", LAUNCHER_VERSION)],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:01Z",
                "INFO",
                "catalogue_refresh",
                &[("outcome", "live"), ("number", "12")],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:02Z",
                "INFO",
                "install",
                &[
                    ("mod", "legacy05.module3-active-26369083"),
                    ("version", "2.2.1"),
                    ("outcome", "ok"),
                ],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:03Z",
                "INFO",
                "update",
                &[
                    ("mod", "legacy05.module3-active-26369083"),
                    ("version", "2.2.2"),
                    ("outcome", "ok"),
                ],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:04Z",
                "INFO",
                "switch",
                &[
                    ("mod", "legacy05.module3-active-26369083"),
                    ("enabled", "true"),
                    ("outcome", "ok"),
                ],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:05Z",
                "INFO",
                "remove",
                &[
                    ("mod", "legacy05.module3-active-26369083"),
                    ("outcome", "ok"),
                ],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:06Z",
                "INFO",
                "report_submit",
                &[
                    ("subject", "launcher"),
                    ("id", "rep-123"),
                    ("outcome", "submitted"),
                ],
                None,
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
            format_log_line_with_env(
                "2026-12-14T17:00:07Z",
                "ERROR",
                "install",
                &[("mod", "legacy05.module3-active-26369083")],
                Some(
                    "Could not download https://example.com/secret/mod.wotwmod to C:\\Users\\Alice\\AppData\\Local\\Temp\\tmp.wotwmod from 10.0.0.42",
                ),
                Some("Alice"),
                Some(r"C:\Users\Alice"),
            ),
        ];

        for line in &lines {
            append_log_line(dir.path(), line).expect("append log line");
        }

        let raw_on_disk = fs::read_to_string(log_file_path(dir.path())).expect("read redline.log");
        assert!(!raw_on_disk.contains(r"C:\Users\Alice"));
        assert!(!raw_on_disk.contains("Alice"));
        assert!(!raw_on_disk.contains("https://example.com/secret"));
        assert!(!raw_on_disk.contains("10.0.0.42"));
        assert!(raw_on_disk.contains("%USERPROFILE%"));
        assert!(raw_on_disk.contains("<url>"));
        assert!(raw_on_disk.contains("<ip>"));
        assert!(raw_on_disk.contains("action=startup"));
        assert!(raw_on_disk.contains("action=catalogue_refresh"));
        assert!(raw_on_disk.contains("action=install"));
        assert!(raw_on_disk.contains("action=update"));
        assert!(raw_on_disk.contains("action=switch"));
        assert!(raw_on_disk.contains("action=remove"));
        assert!(raw_on_disk.contains("action=report_submit"));

        let prepared = read_launcher_log_for_report_with_env(
            dir.path(),
            &runtime,
            Some("Alice"),
            Some(r"C:\Users\Alice"),
        )
        .expect("prepare launcher log");
        assert!(prepared.available);
        assert_eq!(prepared.file_name.as_deref(), Some("redline.log"));
        assert_eq!(prepared.line_count, 8);
        assert!(!prepared.preview_text.contains("Alice"));
        assert!(!prepared.preview_text.contains("https://example.com"));
        assert!(!prepared.preview_text.contains("10.0.0.42"));
    }

    #[test]
    fn rotation_caps_file_size_at_1mib_and_keeps_one_backup() {
        let dir = TempDir::new("rotation");

        // Write lines until redline.log rotates cleanly at the 1 MiB boundary.
        let payload = "x".repeat(200);
        let line = format!("2026-12-14T17:00:00Z [INFO] action=ping pad={payload}\n");
        let line_len = line.len() as u64;
        let writes_to_rotate = (MAX_LOG_FILE_BYTES / line_len) + 5;

        for _ in 0..writes_to_rotate {
            append_log_line(dir.path(), &line).expect("append line");
        }

        let active_meta = fs::metadata(log_file_path(dir.path())).expect("redline.log exists");
        let prev_meta = fs::metadata(prev_log_file_path(dir.path())).expect("redline.log.1 exists");
        assert!(active_meta.len() > 0);
        assert!(active_meta.len() <= MAX_LOG_FILE_BYTES);
        assert!(prev_meta.len() > 0);
        assert!(prev_meta.len() <= MAX_LOG_FILE_BYTES);
        assert!(active_meta.len() + prev_meta.len() <= 2 * MAX_LOG_FILE_BYTES);

        // Trigger a second rotation to confirm `.1` is replaced (never unbounded).
        for _ in 0..writes_to_rotate {
            append_log_line(dir.path(), &line).expect("append second wave");
        }
        let entries: Vec<_> = fs::read_dir(dir.path().join(LOGS_DIR_NAME))
            .expect("read logs dir")
            .filter_map(Result::ok)
            .collect();
        assert_eq!(entries.len(), 2);

        // Reading for report combines `.1` + active cleanly within 2 MiB.
        let runtime = ReportsRuntime::default();
        let prepared = read_launcher_log_for_report_with_env(dir.path(), &runtime, None, None)
            .expect("prepare rotated log");
        assert!(prepared.available);
        assert!(prepared.size_bytes <= MAX_LOG_BYTES as u64);
    }

    #[test]
    fn linux_home_and_user_are_scrubbed_from_log_text() {
        let raw =
            "Could not read /home/alice/.local/share/redline/Tools for alice (HOME=/home/alice)";
        let clean = sanitize_log_text_with_env(raw, Some("alice"), Some("/home/alice"));
        assert!(!clean.contains("alice"));
        assert!(clean.contains("%USERPROFILE%/.local/share/redline/Tools"));
    }
}
