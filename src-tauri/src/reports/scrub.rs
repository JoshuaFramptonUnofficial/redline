//! Recent game log reader and PII scrubber (`Player.log` / `Player-prev.log`)
//! for anonymous bug reports (FIRST-BUILD-SPEC F9).
//!
//! Reads up to the latest 2 MiB of `Player.log` (falling back to
//! `Player-prev.log`), strips NUL bytes, replaces OS user names / profile paths,
//! Steam IDs, email addresses, and IPv4/IPv6 addresses with clear placeholders,
//! stages the scrubbed UTF-8 bytes in [`ReportsRuntime`], and returns a
//! [`PreparedLogSummary`] with counts and a capped preview.

use std::fs;
use std::io::Read as _;
use std::io::Seek as _;
use std::io::SeekFrom;
use std::net::Ipv6Addr;
use std::path::Path;
use std::str::FromStr as _;

use super::LogRedactionCounts;
use super::PreparedLogSummary;
use super::ReportsRuntime;
use super::attachments::MAX_LOG_BYTES;

/// Maximum UTF-8 bytes returned in `PreparedLogSummary::preview_text` (~12 KiB).
pub const MAX_PREVIEW_BYTES: usize = 12 * 1024;

/// Candidate game log filenames in preference order inside `<LocalLow>\FlipSwitch Games\War of the Worlds`.
const LOG_CANDIDATES: &[&str] = &["Player.log", "Player-prev.log"];

/// Scrubbed log bytes staged in [`ReportsRuntime`] until the report is sent or cleared.
#[derive(Debug, Clone)]
pub(crate) struct StagedLog {
    pub file_name: String,
    pub bytes: Vec<u8>,
}

/// Output of scrubbing raw log text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrubbedLogResult {
    pub text: String,
    pub truncated: bool,
    pub line_count: u64,
    pub redactions: LogRedactionCounts,
    pub preview_text: String,
}

/// Reads `Player.log` (or `Player-prev.log`) from `data_dir`, scrubs personal
/// identifiers, stages the scrubbed bytes in `runtime`, and returns a summary
/// for the report form.
pub fn prepare_recent_log_in_dir(
    data_dir: &Path,
    runtime: &ReportsRuntime,
) -> Result<PreparedLogSummary, String> {
    let env_username = crate::platform::user_name_hint();
    let env_userprofile = crate::platform::user_profile_hint();
    prepare_recent_log_in_dir_with_env(
        data_dir,
        runtime,
        env_username.as_deref(),
        env_userprofile.as_deref(),
    )
}

/// Same as [`prepare_recent_log_in_dir`] with explicit `USERNAME` / `USERPROFILE`
/// values for deterministic unit testing.
pub fn prepare_recent_log_in_dir_with_env(
    data_dir: &Path,
    runtime: &ReportsRuntime,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> Result<PreparedLogSummary, String> {
    let Some((file_name, raw_bytes, file_truncated)) = read_latest_log_bytes(data_dir) else {
        runtime.set_staged_log(None)?;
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

    let mut result = scrub_raw_log_bytes(&raw_bytes, file_truncated, env_username, env_userprofile);
    if result.text.is_empty() {
        runtime.set_staged_log(None)?;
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

    // Ensure valid UTF-8 and <= MAX_LOG_BYTES even if placeholders grew the text.
    if result.text.len() > MAX_LOG_BYTES {
        let (tail, _) = slice_tail_at_line_boundary(&result.text, MAX_LOG_BYTES);
        result.text = tail.to_string();
        result.truncated = true;
        result.line_count = count_lines(&result.text);
        let (preview, _) = slice_tail_at_line_boundary(&result.text, MAX_PREVIEW_BYTES);
        result.preview_text = preview.to_string();
    }

    let bytes = result.text.into_bytes();
    let size_bytes = bytes.len() as u64;
    runtime.set_staged_log(Some(StagedLog {
        file_name: file_name.clone(),
        bytes,
    }))?;

    Ok(PreparedLogSummary {
        available: true,
        file_name: Some(file_name),
        size_bytes,
        line_count: result.line_count,
        truncated: result.truncated,
        redactions: result.redactions,
        preview_text: result.preview_text,
    })
}

/// Reads at most the trailing [`MAX_LOG_BYTES`] of `Player.log` (falling back to
/// `Player-prev.log`), rejecting symlinks/reparse points.
fn read_latest_log_bytes(data_dir: &Path) -> Option<(String, Vec<u8>, bool)> {
    for &candidate in LOG_CANDIDATES {
        let path = data_dir.join(candidate);
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() == 0 {
            continue;
        }
        let Ok(mut file) = fs::File::open(&path) else {
            continue;
        };
        let file_len = meta.len();
        let truncated = file_len > MAX_LOG_BYTES as u64;
        if truncated && file.seek(SeekFrom::End(-(MAX_LOG_BYTES as i64))).is_err() {
            continue;
        }
        let mut buf = Vec::with_capacity(file_len.min(MAX_LOG_BYTES as u64) as usize);
        if file
            .take(MAX_LOG_BYTES as u64)
            .read_to_end(&mut buf)
            .is_err()
        {
            continue;
        }
        if buf.is_empty() {
            continue;
        }
        return Some((candidate.to_string(), buf, truncated));
    }
    None
}

/// Cleans NUL bytes, aligns a truncated tail to a line boundary, scrubs all PII
/// categories, and enforces the 2 MiB size cap.
pub fn scrub_raw_log_bytes(
    raw_bytes: &[u8],
    initially_truncated: bool,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> ScrubbedLogResult {
    let mut cleaned: Vec<u8> = Vec::with_capacity(raw_bytes.len());
    for &byte in raw_bytes {
        if byte != 0x00 {
            cleaned.push(byte);
        }
    }

    let lossy = String::from_utf8_lossy(&cleaned);
    let mut text = if initially_truncated {
        if let Some(pos) = lossy.find('\n') {
            if pos + 1 < lossy.len() {
                lossy[pos + 1..].to_string()
            } else {
                lossy.into_owned()
            }
        } else {
            lossy.into_owned()
        }
    } else {
        lossy.into_owned()
    };

    let mut truncated = initially_truncated;
    if text.len() > MAX_LOG_BYTES {
        let (tail, _) = slice_tail_at_line_boundary(&text, MAX_LOG_BYTES);
        text = tail.to_string();
        truncated = true;
    }

    let mut result = scrub_log_text_with_env(&text, env_username, env_userprofile);
    if result.text.len() > MAX_LOG_BYTES {
        let (tail, _) = slice_tail_at_line_boundary(&result.text, MAX_LOG_BYTES);
        result.text = tail.to_string();
        truncated = true;
    }
    result.truncated = truncated;
    result.line_count = count_lines(&result.text);
    let (preview, _) = slice_tail_at_line_boundary(&result.text, MAX_PREVIEW_BYTES);
    result.preview_text = preview.to_string();
    result
}

/// Scrubs UTF-8 log text in memory using explicit `USERNAME` and `USERPROFILE`
/// hints and returns redacted text + redaction counts.
pub fn scrub_log_text_with_env(
    input: &str,
    env_username: Option<&str>,
    env_userprofile: Option<&str>,
) -> ScrubbedLogResult {
    let mut redactions = LogRedactionCounts::default();

    // Strip any NUL bytes if called directly with a &str.
    let mut current = if input.contains('\0') {
        input.replace('\0', "")
    } else {
        input.to_string()
    };

    // 1. OS usernames & user profile paths -> <user>
    let (after_paths, path_hits) = scrub_user_paths(&current);
    redactions.usernames += path_hits;
    current = after_paths;

    if let Some(profile) = env_userprofile
        .map(str::trim)
        .filter(|value| value.len() >= 3)
    {
        let (after_profile, hits) = scrub_userprofile_variants(&current, profile);
        redactions.usernames += hits;
        current = after_profile;
    }

    if let Some(username) = env_username.map(str::trim).filter(|value| value.len() >= 2) {
        let (after_name, hits) = scrub_case_insensitive_word(&current, username, "<user>");
        redactions.usernames += hits;
        current = after_name;
    }

    // 2. Steam IDs -> <steam-id>
    let (after_steam64, s64_hits) = scrub_steam_id64(&current);
    redactions.steam_ids += s64_hits;
    current = after_steam64;

    let (after_steam2, s2_hits) = scrub_steam_id2(&current);
    redactions.steam_ids += s2_hits;
    current = after_steam2;

    let (after_steam3, s3_hits) = scrub_steam_id3(&current);
    redactions.steam_ids += s3_hits;
    current = after_steam3;

    let (after_labeled, labeled_hits) = scrub_labeled_steam_ids(&current);
    redactions.steam_ids += labeled_hits;
    current = after_labeled;

    // 3. Emails -> <email>
    let (after_emails, email_hits) = scrub_emails(&current);
    redactions.emails += email_hits;
    current = after_emails;

    // 4. IPv6 first (so IPv4-mapped IPv6 like ::ffff:192.0.2.1 is one replacement), then IPv4 -> <ip>
    let (after_ipv6, ipv6_hits) = scrub_ipv6(&current);
    redactions.ips += ipv6_hits;
    current = after_ipv6;

    let (after_ipv4, ipv4_hits) = scrub_ipv4(&current);
    redactions.ips += ipv4_hits;
    current = after_ipv4;

    let mut truncated = false;
    if current.len() > MAX_LOG_BYTES {
        let (tail, _) = slice_tail_at_line_boundary(&current, MAX_LOG_BYTES);
        current = tail.to_string();
        truncated = true;
    }

    let line_count = count_lines(&current);
    let (preview, _) = slice_tail_at_line_boundary(&current, MAX_PREVIEW_BYTES);

    ScrubbedLogResult {
        text: current.clone(),
        truncated,
        line_count,
        redactions,
        preview_text: preview.to_string(),
    }
}

/// Replaces standalone case-insensitive occurrences of `username` with `<user>`.
pub(crate) fn scrub_username_word(input: &str, username: &str) -> String {
    scrub_case_insensitive_word(input, username, "<user>").0
}

/// Scrubs Steam IDs, emails, IPv6, and IPv4 addresses without touching profile paths.
pub(crate) fn scrub_non_path_pii(input: &str) -> String {
    let (after_steam64, _) = scrub_steam_id64(input);
    let (after_steam2, _) = scrub_steam_id2(&after_steam64);
    let (after_steam3, _) = scrub_steam_id3(&after_steam2);
    let (after_labeled, _) = scrub_labeled_steam_ids(&after_steam3);
    let (after_emails, _) = scrub_emails(&after_labeled);
    let (after_ipv6, _) = scrub_ipv6(&after_emails);
    scrub_ipv4(&after_ipv6).0
}

fn count_lines(text: &str) -> u64 {
    if text.is_empty() {
        0
    } else {
        text.lines().count() as u64
    }
}

fn slice_tail_at_line_boundary(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut start = text.len() - max_bytes;
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    if let Some(rel_nl) = text[start..].find('\n') {
        let after_nl = start + rel_nl + 1;
        if after_nl < text.len() {
            return (&text[after_nl..], true);
        }
    }
    (&text[start..], true)
}

/// Scrubs Windows (`C:\Users\<name>`, `C:\\Users\\<name>`, `C:/Users/<name>`)
/// and POSIX (`/Users/<name>`, `/home/<name>`) home path usernames.
fn scrub_user_paths(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if let Some(prefix_len) = match_user_path_prefix(bytes, i) {
            let seg_start = i + prefix_len;
            let seg_end = scan_path_username_segment(input, seg_start);
            if seg_end > seg_start {
                let seg = &input[seg_start..seg_end];
                if seg != "<user>" {
                    out.push_str(&input[i..seg_start]);
                    out.push_str("<user>");
                    count += 1;
                    i = seg_end;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

fn match_user_path_prefix(bytes: &[u8], i: usize) -> Option<usize> {
    // Drive-letter Windows paths: C:\Users\, C:\\Users\\, C:/Users/
    if i + 2 < bytes.len() && bytes[i].is_ascii_alphabetic() && bytes[i + 1] == b':' {
        // Avoid matching mid-word like "abcC:\Users\".
        if i > 0 && bytes[i - 1].is_ascii_alphanumeric() {
            return None;
        }
        let rest = &bytes[i + 2..];
        if let Some(sep_len) = match_path_sep(rest) {
            let after_sep = &rest[sep_len..];
            if starts_with_ignore_ascii_case(after_sep, b"users") {
                let after_users = &after_sep[5..];
                if let Some(sep2_len) = match_path_sep(after_users) {
                    return Some(2 + sep_len + 5 + sep2_len);
                }
            }
        }
    }

    // POSIX paths: /Users/<name> or /home/<name> (must not follow alphanumeric/slash)
    if bytes[i] == b'/' && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric()) {
        let rest = &bytes[i..];
        if starts_with_ignore_ascii_case(rest, b"/users/") {
            return Some(7);
        }
        if starts_with_ignore_ascii_case(rest, b"/home/") {
            return Some(6);
        }
    }

    None
}

fn match_path_sep(slice: &[u8]) -> Option<usize> {
    if slice.starts_with(b"\\\\") {
        Some(2)
    } else if slice.starts_with(b"\\") || slice.starts_with(b"/") {
        Some(1)
    } else {
        None
    }
}

fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

fn scan_path_username_segment(input: &str, start: usize) -> usize {
    let mut end = start;
    for ch in input[start..].chars() {
        if matches!(
            ch,
            '\\' | '/' | '"' | '\'' | '\r' | '\n' | '\t' | ',' | ';' | ')' | ']' | '}' | '>'
        ) {
            break;
        }
        // Stop on whitespace unless it is clearly part of a Windows folder name followed by a slash,
        // wait: usernames can occasionally contain spaces (e.g. "John Doe"), so allow a single space
        // ONLY if followed by a non-space char before a path separator on the same line, else stop.
        if ch == ' ' {
            let rest = &input[end + 1..];
            let next_sep = rest.find(['\\', '/', '\r', '\n', '"', '\'']);
            if let Some(sep_idx) = next_sep {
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

fn scrub_userprofile_variants(input: &str, profile: &str) -> (String, u32) {
    let mut variants = Vec::new();
    let trimmed = profile.trim_end_matches(['\\', '/']);
    if trimmed.len() >= 3 {
        variants.push(trimmed.to_string());
        let fwd = trimmed.replace('\\', "/");
        if !variants.contains(&fwd) {
            variants.push(fwd);
        }
        let escaped = trimmed.replace('\\', "\\\\");
        if !variants.contains(&escaped) {
            variants.push(escaped);
        }
    }

    let mut current = input.to_string();
    let mut total = 0u32;
    for variant in variants {
        let (next, hits) = scrub_case_insensitive_literal(&current, &variant, "<user>");
        total += hits;
        current = next;
    }
    (current, total)
}

fn scrub_case_insensitive_literal(input: &str, needle: &str, replacement: &str) -> (String, u32) {
    if needle.is_empty() {
        return (input.to_string(), 0);
    }
    let needle_lower = needle.to_ascii_lowercase();
    let input_lower = input.to_ascii_lowercase();
    // Only use byte-index mapping when ASCII lowercasing preserves byte lengths (true for to_ascii_lowercase).
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;
    let nlen = needle_lower.len();

    while i < input.len() {
        if i + nlen <= input.len()
            && input.is_char_boundary(i)
            && input.is_char_boundary(i + nlen)
            && input_lower[i..i + nlen] == needle_lower
        {
            out.push_str(replacement);
            count += 1;
            i += nlen;
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    (out, count)
}

fn scrub_case_insensitive_word(input: &str, needle: &str, replacement: &str) -> (String, u32) {
    if needle.is_empty() {
        return (input.to_string(), 0);
    }
    let needle_lower = needle.to_ascii_lowercase();
    let input_lower = input.to_ascii_lowercase();
    let bytes = input.as_bytes();
    let nlen = needle_lower.len();

    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < input.len() {
        if i + nlen <= input.len()
            && input.is_char_boundary(i)
            && input.is_char_boundary(i + nlen)
            && input_lower[i..i + nlen] == needle_lower
        {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let next_ok = i + nlen == bytes.len() || !bytes[i + nlen].is_ascii_alphanumeric();
            if prev_ok && next_ok {
                out.push_str(replacement);
                count += 1;
                i += nlen;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

/// Scrubs 17-digit SteamID64 values (`7656119\d{10}`).
fn scrub_steam_id64(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 17 <= bytes.len()
            && &bytes[i..i + 7] == b"7656119"
            && bytes[i + 7..i + 17].iter().all(u8::is_ascii_digit)
        {
            let prev_ok = i == 0 || !bytes[i - 1].is_ascii_digit();
            let next_ok = i + 17 == bytes.len() || !bytes[i + 17].is_ascii_digit();
            if prev_ok && next_ok {
                out.push_str("<steam-id>");
                count += 1;
                i += 17;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

/// Scrubs SteamID2 values (`STEAM_[0-5]:[01]:\d+`).
fn scrub_steam_id2(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 11 <= bytes.len()
            && starts_with_ignore_ascii_case(&bytes[i..], b"steam_")
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            && (b'0'..=b'5').contains(&bytes[i + 6])
            && bytes[i + 7] == b':'
            && matches!(bytes[i + 8], b'0' | b'1')
            && bytes[i + 9] == b':'
            && bytes[i + 10].is_ascii_digit()
        {
            let mut end = i + 10;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            out.push_str("<steam-id>");
            count += 1;
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

/// Scrubs SteamID3 values (`[U:1:\d+]` and optional `[U:1:\d+:\d+]`).
fn scrub_steam_id3(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if i + 7 <= bytes.len() && starts_with_ignore_ascii_case(&bytes[i..], b"[u:1:") {
            let mut pos = i + 5;
            let digits_start = pos;
            while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                pos += 1;
            }
            if pos > digits_start {
                // Optional `:instance`
                if pos < bytes.len() && bytes[pos] == b':' {
                    let inst_start = pos + 1;
                    let mut inst_end = inst_start;
                    while inst_end < bytes.len() && bytes[inst_end].is_ascii_digit() {
                        inst_end += 1;
                    }
                    if inst_end > inst_start {
                        pos = inst_end;
                    }
                }
                if pos < bytes.len() && bytes[pos] == b']' {
                    out.push_str("<steam-id>");
                    count += 1;
                    i = pos + 1;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

/// Scrubs labeled `steamId`, `steam_id`, `accountId`, and `account_id` values.
fn scrub_labeled_steam_ids(input: &str) -> (String, u32) {
    const LABELS: &[&[u8]] = &[b"steam_id", b"steamid", b"account_id", b"accountid"];

    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        let matched_label =
            if i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_') {
                LABELS
                    .iter()
                    .find(|label| starts_with_ignore_ascii_case(&bytes[i..], label))
                    .map(|label| label.len())
            } else {
                None
            };

        if let Some(label_len) = matched_label {
            let mut pos = i + label_len;
            // Optional closing quote around JSON key: `"steamId": ...`
            if pos < bytes.len() && matches!(bytes[pos], b'"' | b'\'') {
                pos += 1;
            }
            while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
                pos += 1;
            }
            if pos < bytes.len() && matches!(bytes[pos], b'=' | b':') {
                pos += 1;
                while pos < bytes.len() && matches!(bytes[pos], b' ' | b'\t') {
                    pos += 1;
                }
                let quote = if pos < bytes.len() && matches!(bytes[pos], b'"' | b'\'') {
                    let q = bytes[pos];
                    pos += 1;
                    Some(q)
                } else {
                    None
                };
                let val_start = pos;
                if starts_with_ignore_ascii_case(&bytes[val_start..], b"<steam-id>") {
                    // Already redacted by an earlier pass; do not double count.
                    let ch = input[i..].chars().next().unwrap();
                    out.push(ch);
                    i += ch.len_utf8();
                    continue;
                }
                let mut val_end = val_start;
                while val_end < bytes.len()
                    && (bytes[val_end].is_ascii_alphanumeric()
                        || matches!(bytes[val_end], b'_' | b'-' | b':'))
                {
                    val_end += 1;
                }
                if val_end > val_start {
                    let value = &input[val_start..val_end];
                    // Avoid scrubbing boolean/null literals like `steamId=null` or `steamId=false`.
                    let lower_val = value.to_ascii_lowercase();
                    let is_sentinel =
                        matches!(lower_val.as_str(), "null" | "none" | "true" | "false" | "0");
                    if !is_sentinel && value.bytes().any(|b| b.is_ascii_digit()) {
                        out.push_str(&input[i..val_start]);
                        out.push_str("<steam-id>");
                        if let Some(q) = quote
                            && val_end < bytes.len()
                            && bytes[val_end] == q
                        {
                            out.push(q as char);
                            i = val_end + 1;
                        } else {
                            i = val_end;
                        }
                        count += 1;
                        continue;
                    }
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    (out, count)
}

/// Scrubs standard email addresses (`local@domain.tld`) -> `<email>`.
fn scrub_emails(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if is_email_local_byte(bytes[i])
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric())
            && let Some(end) = match_email_at(bytes, i)
        {
            out.push_str("<email>");
            count += 1;
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

fn is_email_local_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'%' | b'+' | b'-')
}

fn match_email_at(bytes: &[u8], start: usize) -> Option<usize> {
    if bytes[start] == b'.' {
        return None;
    }
    let mut pos = start;
    while pos < bytes.len() && is_email_local_byte(bytes[pos]) {
        pos += 1;
    }
    if pos == start || pos >= bytes.len() || bytes[pos] != b'@' || bytes[pos - 1] == b'.' {
        return None;
    }
    let local_len = pos - start;
    if local_len > 64 {
        return None;
    }

    let domain_start = pos + 1;
    pos = domain_start;
    while pos < bytes.len()
        && (bytes[pos].is_ascii_alphanumeric() || matches!(bytes[pos], b'-' | b'.'))
    {
        pos += 1;
    }
    while pos > domain_start && bytes[pos - 1] == b'.' {
        pos -= 1;
    }
    if pos <= domain_start || pos - domain_start > 253 {
        return None;
    }
    let domain = std::str::from_utf8(&bytes[domain_start..pos]).ok()?;
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    for label in &labels {
        if label.is_empty() || label.starts_with('-') || label.ends_with('-') {
            return None;
        }
    }
    let tld = labels.last()?;
    if tld.len() < 2 || tld.len() > 24 || !tld.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    if pos < bytes.len() && bytes[pos].is_ascii_alphanumeric() {
        return None;
    }
    Some(pos)
}

/// Scrubs valid IPv6 literals (with `::` or 8 hex groups, validated via
/// [`Ipv6Addr::from_str`], optionally with `%zone` suffix) -> `<ip>`.
fn scrub_ipv6(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if (bytes[i].is_ascii_hexdigit() || bytes[i] == b':')
            && (i == 0 || !is_ipv6_boundary_blocker(bytes[i - 1]))
            && let Some(end) = match_ipv6_at(input, bytes, i)
        {
            out.push_str("<ip>");
            count += 1;
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

fn is_ipv6_boundary_blocker(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn match_ipv6_at(input: &str, bytes: &[u8], start: usize) -> Option<usize> {
    let mut end = start;
    while end < bytes.len() && (bytes[end].is_ascii_hexdigit() || matches!(bytes[end], b':' | b'.'))
    {
        end += 1;
    }

    // Reject if immediately followed by a non-hex identifier letter (e.g. `foo::bar`, `0x12::baz`).
    if end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
        return None;
    }

    // Trim trailing punctuation like a colon introducing a port or log message (`2001:db8::1:`).
    let mut cand_end = end;
    while cand_end > start {
        let candidate = &input[start..cand_end];
        if is_valid_ipv6_literal(candidate) {
            // Optional `%zone` suffix (e.g. `fe80::1%eth0` or `fe80::1%12`)
            let mut full_end = cand_end;
            if cand_end == end && full_end < bytes.len() && bytes[full_end] == b'%' {
                let mut zone_end = full_end + 1;
                while zone_end < bytes.len()
                    && (bytes[zone_end].is_ascii_alphanumeric()
                        || matches!(bytes[zone_end], b'_' | b'-' | b'.'))
                {
                    zone_end += 1;
                }
                if zone_end > full_end + 1 {
                    full_end = zone_end;
                }
            }
            return Some(full_end);
        }
        if matches!(bytes[cand_end - 1], b':' | b'.') {
            cand_end -= 1;
        } else {
            break;
        }
    }

    None
}

fn is_valid_ipv6_literal(candidate: &str) -> bool {
    if candidate == "::" {
        return false;
    }
    let colon_count = candidate.bytes().filter(|&b| b == b':').count();
    if colon_count < 2 {
        return false;
    }
    let has_double_colon = candidate.contains("::");
    let has_eight_groups = candidate.split(':').count() == 8;
    if !has_double_colon && !has_eight_groups {
        return false;
    }
    Ipv6Addr::from_str(candidate).is_ok()
}

/// Scrubs valid IPv4 dotted quads where every octet is in `0..=255` -> `<ip>`.
fn scrub_ipv4(input: &str) -> (String, u32) {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut count = 0u32;
    let mut i = 0usize;

    while i < bytes.len() {
        if bytes[i].is_ascii_digit()
            && (i == 0
                || !(bytes[i - 1].is_ascii_alphanumeric()
                    || bytes[i - 1] == b'.'
                    || bytes[i - 1] == b'_'))
            && let Some(end) = match_ipv4_at(bytes, i)
        {
            out.push_str("<ip>");
            count += 1;
            i = end;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    (out, count)
}

fn match_ipv4_at(bytes: &[u8], start: usize) -> Option<usize> {
    let mut pos = start;
    for octet_idx in 0..4 {
        let digit_start = pos;
        let mut value: u16 = 0;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() && pos - digit_start < 4 {
            value = value * 10 + u16::from(bytes[pos] - b'0');
            pos += 1;
        }
        let digit_len = pos - digit_start;
        if digit_len == 0 || digit_len > 3 || value > 255 {
            return None;
        }
        if digit_len > 1 && bytes[digit_start] == b'0' {
            return None;
        }
        if octet_idx < 3 {
            if pos >= bytes.len() || bytes[pos] != b'.' {
                return None;
            }
            pos += 1;
        }
    }

    if pos < bytes.len() && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'.') {
        return None;
    }
    Some(pos)
}
