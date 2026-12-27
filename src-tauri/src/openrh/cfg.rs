//! Reads and edits the loader's own settings files (`UserData/*.cfg`) in place.
//!
//! The files belong to the loader: it writes them itself, with a comment above each key. So an
//! edit here replaces only the characters of one value and leaves every comment, key and line
//! ending as it was. This is a reader for the flat shape those files have (sections, `key =
//! value`, one value per key), not a full TOML parser: a value it does not understand is
//! [`CfgValue::Other`], which is shown to nobody and never written.

use std::ops::Range;

use serde::Deserialize;
use serde::Serialize;

/// Longest text a setting may be given.
const MAX_TEXT_CHARS: usize = 256;

/// One value, in the shapes the loader uses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum CfgValue {
    Bool(bool),
    Int(i64),
    Float(f64),
    Text(String),
    List(Vec<String>),
    /// Something else. Never written.
    Other,
}

/// One `key = value` with the comment lines above it.
#[derive(Debug, Clone, PartialEq)]
pub struct CfgEntry {
    pub section: String,
    pub key: String,
    pub value: CfgValue,
    pub description: String,
    /// Where the value's characters are in the text.
    span: Range<usize>,
}

/// Every `key = value` of the file, in order.
pub fn parse(text: &str) -> Vec<CfgEntry> {
    let mut entries = Vec::new();
    let mut section = String::new();
    let mut comments: Vec<&str> = Vec::new();
    let mut at = if text.starts_with('\u{feff}') { 3 } else { 0 };

    while at < text.len() {
        let line_end = text[at..].find('\n').map_or(text.len(), |i| at + i);
        let line = &text[at..line_end];
        let trimmed = line.trim();
        let mut next = line_end + 1;

        if let Some(comment) = trimmed.strip_prefix('#') {
            comments.push(comment.trim());
        } else if let Some(name) = trimmed.strip_prefix('[') {
            section = name
                .split(']')
                .next()
                .unwrap_or_default()
                .trim()
                .trim_matches(['"', '\''])
                .to_string();
            comments.clear();
        } else if let Some(equals) = line.find('=') {
            let key = line[..equals].trim().trim_matches(['"', '\'']).to_string();
            let after = at + equals + 1;
            let start = after + (line[equals + 1..].len() - line[equals + 1..].trim_start().len());
            let end = value_end(text, start);
            if !key.is_empty() {
                entries.push(CfgEntry {
                    section: section.clone(),
                    key,
                    value: parse_value(&text[start..end]),
                    description: comments.join(" "),
                    span: start..end,
                });
            }
            comments.clear();
            // A list may go over several lines.
            next = text[end..].find('\n').map_or(text.len(), |i| end + i + 1);
        } else {
            comments.clear();
        }
        at = next;
    }
    entries
}

/// Where the value that starts at `start` ends: a list at its closing bracket, anything else at
/// a comment or the end of the line. Quoted text is stepped over.
fn value_end(text: &str, start: usize) -> usize {
    let is_list = text[start..].starts_with('[');
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut end = start;
    for (offset, ch) in text[start..].char_indices() {
        let position = start + offset;
        if let Some(open) = quote {
            if escaped {
                escaped = false;
            } else if ch == '\\' && open == '"' {
                escaped = true;
            } else if ch == open {
                quote = None;
            } else if ch == '\n' {
                // An unclosed quote: the value stops at its line.
                return end;
            }
            end = position + ch.len_utf8();
            continue;
        }
        match ch {
            '"' | '\'' => quote = Some(ch),
            '[' if is_list => depth += 1,
            ']' if is_list => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return position + 1;
                }
            }
            '\n' | '#' if !is_list => return end,
            _ => {}
        }
        if !ch.is_whitespace() {
            end = position + ch.len_utf8();
        }
    }
    end
}

fn parse_value(raw: &str) -> CfgValue {
    let raw = raw.trim();
    match raw {
        "true" => return CfgValue::Bool(true),
        "false" => return CfgValue::Bool(false),
        _ => {}
    }
    if let Some(inner) = raw
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
    {
        return parse_list(inner).map_or(CfgValue::Other, CfgValue::List);
    }
    if raw.starts_with(['"', '\'']) {
        return match parse_quoted(raw) {
            Some((text, rest)) if rest.trim().is_empty() => CfgValue::Text(text),
            _ => CfgValue::Other,
        };
    }
    if let Ok(number) = raw.parse::<i64>() {
        return CfgValue::Int(number);
    }
    // `parse` also takes words such as "inf" and "nan", which no setting here means.
    if raw.starts_with(|ch: char| ch.is_ascii_digit() || ch == '-' || ch == '+' || ch == '.')
        && let Ok(number) = raw.parse::<f64>()
        && number.is_finite()
    {
        return CfgValue::Float(number);
    }
    CfgValue::Other
}

/// The quoted text at the start of `raw`, and what follows it.
fn parse_quoted(raw: &str) -> Option<(String, &str)> {
    let quote = raw.chars().next()?;
    if raw.starts_with("\"\"\"") || raw.starts_with("'''") {
        return None;
    }
    let mut out = String::new();
    let mut chars = raw.char_indices().skip(1);
    while let Some((index, ch)) = chars.next() {
        if ch == quote {
            return Some((out, &raw[index + ch.len_utf8()..]));
        }
        if ch != '\\' || quote == '\'' {
            out.push(ch);
            continue;
        }
        match chars.next()?.1 {
            'n' => out.push('\n'),
            't' => out.push('\t'),
            'r' => out.push('\r'),
            '"' => out.push('"'),
            '\\' => out.push('\\'),
            'u' => {
                let mut code = 0u32;
                for _ in 0..4 {
                    code = code * 16 + chars.next()?.1.to_digit(16)?;
                }
                out.push(char::from_u32(code)?);
            }
            _ => return None,
        }
    }
    None
}

fn parse_list(inner: &str) -> Option<Vec<String>> {
    let mut items = Vec::new();
    let mut rest = inner.trim();
    while !rest.is_empty() {
        if !rest.starts_with(['"', '\'']) {
            return None;
        }
        let (item, after) = parse_quoted(rest)?;
        items.push(item);
        let after = after.trim_start();
        rest = match after.strip_prefix(',') {
            Some(more) => more.trim_start(),
            None if after.is_empty() => after,
            None => return None,
        };
    }
    Some(items)
}

fn quote(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        if ch == '"' || ch == '\\' {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

fn write_value(value: &CfgValue) -> Result<String, String> {
    let check = |text: &str| {
        if text.chars().count() > MAX_TEXT_CHARS || text.chars().any(char::is_control) {
            Err("That text is too long or has characters a setting can't hold.".to_string())
        } else {
            Ok(())
        }
    };
    match value {
        CfgValue::Bool(on) => Ok(on.to_string()),
        CfgValue::Int(number) => Ok(number.to_string()),
        CfgValue::Float(number) if number.is_finite() => {
            // The loader reads "3" as a whole number and then drops the setting.
            let text = number.to_string();
            Ok(if text.contains('.') {
                text
            } else {
                format!("{text}.0")
            })
        }
        CfgValue::Text(text) => {
            check(text)?;
            Ok(quote(text))
        }
        CfgValue::List(items) => {
            for item in items {
                check(item)?;
            }
            if items.is_empty() {
                return Ok("[ ]".to_string());
            }
            let quoted: Vec<String> = items.iter().map(|item| quote(item)).collect();
            Ok(format!("[ {}, ]", quoted.join(", ")))
        }
        CfgValue::Float(_) | CfgValue::Other => {
            Err("That is not a value for a setting.".to_string())
        }
    }
}

/// `text` with one value replaced. The key has to be there already and hold the same kind of
/// value; a whole number given for a decimal setting is taken as a decimal.
pub fn replace(text: &str, section: &str, key: &str, value: &CfgValue) -> Result<String, String> {
    let entry = parse(text)
        .into_iter()
        .find(|entry| entry.section == section && entry.key == key)
        .ok_or_else(|| "That setting is not in the file any more.".to_string())?;
    let value = match (&entry.value, value) {
        #[allow(clippy::cast_precision_loss)]
        (CfgValue::Float(_), CfgValue::Int(number)) => CfgValue::Float(*number as f64),
        (CfgValue::Bool(_), CfgValue::Bool(_))
        | (CfgValue::Int(_), CfgValue::Int(_))
        | (CfgValue::Float(_), CfgValue::Float(_))
        | (CfgValue::Text(_), CfgValue::Text(_))
        | (CfgValue::List(_), CfgValue::List(_)) => value.clone(),
        _ => return Err("That is not the right kind of value for this setting.".to_string()),
    };
    let mut out = text.to_string();
    out.replace_range(entry.span, &write_value(&value)?);
    Ok(out)
}

/// Like [`replace`], but adds the section and the key when they are missing. For the few keys
/// Redline knows by name; the loader fills in the rest of a new file when it saves.
pub fn upsert(text: &str, section: &str, key: &str, value: &CfgValue) -> Result<String, String> {
    let entries = parse(text);
    if entries.iter().any(|entry| {
        entry.section == section
            && entry.key == key
            && std::mem::discriminant(&entry.value) == std::mem::discriminant(value)
    }) {
        return replace(text, section, key, value);
    }
    if let Some(wrong) = entries
        .iter()
        .find(|entry| entry.section == section && entry.key == key)
    {
        let mut out = text.to_string();
        out.replace_range(wrong.span.clone(), &write_value(value)?);
        return Ok(out);
    }

    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let line = format!("{key} = {}{newline}", write_value(value)?);
    let header = format!("[{section}]");
    let mut at = 0;
    for raw_line in text.split_inclusive('\n') {
        at += raw_line.len();
        if raw_line.trim().trim_start_matches('\u{feff}') == header {
            let mut out = text.to_string();
            if !raw_line.ends_with('\n') {
                out.push_str(newline);
                at = out.len();
            }
            out.insert_str(at, &line);
            return Ok(out);
        }
    }
    let mut out = text.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push_str(newline);
    }
    out.push_str(&format!("{header}{newline}{line}"));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "[loader]\r\n# Disables MelonLoader. Equivalent to '--no-mods'\r\ndisable = false\r\n\r\n[console]\r\n# Hides the console.\r\nhide_console = false # note\r\n\r\n[OpenRH]\r\n# First line,\r\n# second line.\r\nVolume = 1.0\r\nMax = 10\r\nKey = \"Ctrl+#1 \\\"x\\\"\"\r\nDisabledPatches = [ ]\r\nWords = [ \"Tripod\",\r\n  \"a ] b\", ]\r\nWhen = 2026-12-26\r\n";

    fn value(text: &str, section: &str, key: &str) -> CfgValue {
        parse(text)
            .into_iter()
            .find(|entry| entry.section == section && entry.key == key)
            .expect("entry")
            .value
    }

    #[test]
    fn reads_every_shape_with_its_comment() {
        assert_eq!(value(SAMPLE, "loader", "disable"), CfgValue::Bool(false));
        assert_eq!(
            value(SAMPLE, "console", "hide_console"),
            CfgValue::Bool(false)
        );
        assert_eq!(value(SAMPLE, "OpenRH", "Volume"), CfgValue::Float(1.0));
        assert_eq!(value(SAMPLE, "OpenRH", "Max"), CfgValue::Int(10));
        assert_eq!(
            value(SAMPLE, "OpenRH", "Key"),
            CfgValue::Text("Ctrl+#1 \"x\"".into())
        );
        assert_eq!(
            value(SAMPLE, "OpenRH", "DisabledPatches"),
            CfgValue::List(vec![])
        );
        assert_eq!(
            value(SAMPLE, "OpenRH", "Words"),
            CfgValue::List(vec!["Tripod".into(), "a ] b".into()])
        );
        assert_eq!(value(SAMPLE, "OpenRH", "When"), CfgValue::Other);
        let volume = parse(SAMPLE)
            .into_iter()
            .find(|e| e.key == "Volume")
            .unwrap();
        assert_eq!(volume.description, "First line, second line.");
    }

    #[test]
    fn a_replacement_touches_only_the_value() {
        let out = replace(SAMPLE, "console", "hide_console", &CfgValue::Bool(true)).unwrap();
        assert_eq!(
            out,
            SAMPLE.replace("hide_console = false", "hide_console = true")
        );
        let out = replace(SAMPLE, "OpenRH", "Volume", &CfgValue::Int(2)).unwrap();
        assert_eq!(out, SAMPLE.replace("Volume = 1.0", "Volume = 2.0"));
        let list = CfgValue::List(vec!["one".into(), "two".into()]);
        let out = replace(SAMPLE, "OpenRH", "Words", &list).unwrap();
        assert_eq!(value(&out, "OpenRH", "Words"), list);
        assert_eq!(value(&out, "OpenRH", "When"), CfgValue::Other);
    }

    #[test]
    fn text_survives_a_round_trip_and_bad_text_is_refused() {
        let tricky = CfgValue::Text("a \"b\" \\ c # d".into());
        let out = replace(SAMPLE, "OpenRH", "Key", &tricky).unwrap();
        assert_eq!(value(&out, "OpenRH", "Key"), tricky);
        for bad in ["line\nbreak".to_string(), "x".repeat(300)] {
            assert!(replace(SAMPLE, "OpenRH", "Key", &CfgValue::Text(bad)).is_err());
        }
    }

    #[test]
    fn the_kind_of_value_cannot_change_and_unknown_keys_are_refused() {
        assert!(replace(SAMPLE, "OpenRH", "Max", &CfgValue::Text("9".into())).is_err());
        assert!(replace(SAMPLE, "OpenRH", "When", &CfgValue::Text("9".into())).is_err());
        assert!(replace(SAMPLE, "OpenRH", "Volume", &CfgValue::Float(f64::NAN)).is_err());
        assert!(replace(SAMPLE, "OpenRH", "Nope", &CfgValue::Bool(true)).is_err());
        assert!(replace(SAMPLE, "loader", "hide_console", &CfgValue::Bool(true)).is_err());
    }

    #[test]
    fn upsert_adds_what_is_missing() {
        let on = CfgValue::Bool(true);
        assert_eq!(
            upsert("", "console", "hide_console", &on).unwrap(),
            "[console]\nhide_console = true\n"
        );
        assert_eq!(
            upsert("[console]\na = 1\n[b]\n", "console", "hide_console", &on).unwrap(),
            "[console]\nhide_console = true\na = 1\n[b]\n"
        );
        assert_eq!(
            upsert("[console]", "console", "hide_console", &on).unwrap(),
            "[console]\nhide_console = true\n"
        );
        // A list that was written as text, which the loader warns about.
        let list = CfgValue::List(vec!["x".into()]);
        assert_eq!(
            upsert(
                "[OpenRH]\nDisabledPatches = \"x, y\"\n",
                "OpenRH",
                "DisabledPatches",
                &list
            )
            .unwrap(),
            "[OpenRH]\nDisabledPatches = [ \"x\", ]\n"
        );
    }

    #[test]
    fn odd_input_never_panics() {
        for text in [
            "",
            "\u{feff}",
            "=",
            "a =",
            "a = \"",
            "a = [",
            "a = [\"x\"",
            "[",
            "é = \"ü\"\n#",
            "a = [ 1, 2 ]",
        ] {
            let _ = parse(text);
            let _ = upsert(text, "s", "k", &CfgValue::Bool(true));
        }
    }
}
