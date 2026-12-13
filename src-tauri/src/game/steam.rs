//! Valve ACF/VDF reader for Steam's `appmanifest_5266200.acf`.
//!
//! Only top-level keys inside `"AppState" { ... }` are read; nested blocks such
//! as `"InstalledDepots"`, `"SharedDepots"`, `"UserConfig"`, and `"MountedConfig"`
//! are skipped cleanly so nested keys can never shadow top-level fields.

use std::fs;
use std::io::Read as _;
use std::path::Path;

/// Steam AppID for The War of the Worlds: Red Horizon.
pub const STEAM_APP_ID: &str = "5266200";

/// Steam manifest filename expected two folders above a `common/<game>` install.
pub const MANIFEST_FILE_NAME: &str = "appmanifest_5266200.acf";

/// Maximum manifest size accepted before refusing the file.
const MAX_MANIFEST_BYTES: u64 = 256 * 1024;

/// Maximum nested block depth permitted in a manifest.
const MAX_BRACE_DEPTH: usize = 32;

/// Bit 1 (`UpdateRequired`) in Steam's `StateFlags` bitmask.
const STATE_FLAG_UPDATE_REQUIRED: u64 = 2;

/// Parsed top-level facts from Steam's `appmanifest_5266200.acf`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamManifestInfo {
    pub build_id: u64,
    pub install_dir: String,
    pub update_waiting: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Token {
    String(String),
    OpenBrace,
    CloseBrace,
}

/// Tokenizes Valve text VDF/ACF input into quoted strings and braces.
/// Returns `None` on unterminated strings or unexpected unquoted characters.
fn tokenize_vdf(input: &str) -> Option<Vec<Token>> {
    let text = input.strip_prefix('\u{feff}').unwrap_or(input);
    let mut chars = text.chars().peekable();
    let mut tokens = Vec::new();

    while let Some(&ch) = chars.peek() {
        match ch {
            ' ' | '\t' | '\r' | '\n' => {
                chars.next();
            }
            '{' => {
                chars.next();
                tokens.push(Token::OpenBrace);
            }
            '}' => {
                chars.next();
                tokens.push(Token::CloseBrace);
            }
            '/' => {
                chars.next();
                if chars.peek() == Some(&'/') {
                    chars.next();
                    while let Some(&comment_ch) = chars.peek() {
                        chars.next();
                        if comment_ch == '\n' {
                            break;
                        }
                    }
                } else {
                    return None;
                }
            }
            '"' => {
                chars.next();
                let mut value = String::new();
                let mut terminated = false;
                while let Some(str_ch) = chars.next() {
                    match str_ch {
                        '"' => {
                            terminated = true;
                            break;
                        }
                        '\\' => {
                            let escaped = chars.next()?;
                            match escaped {
                                '\\' => value.push('\\'),
                                '"' => value.push('"'),
                                'n' => value.push('\n'),
                                't' => value.push('\t'),
                                'r' => value.push('\r'),
                                other => value.push(other),
                            }
                        }
                        other => value.push(other),
                    }
                }
                if !terminated {
                    return None;
                }
                tokens.push(Token::String(value));
            }
            _ => return None,
        }
    }

    Some(tokens)
}

/// Parses a Steam `appmanifest_5266200.acf` file.
///
/// Returns `None` if the syntax is malformed, the root block is not `"AppState"`,
/// `"appid"` does not equal [`STEAM_APP_ID`], `"installdir"` is empty, or
/// `"buildid"` is missing or zero.
pub fn parse_app_manifest(text: &str) -> Option<SteamManifestInfo> {
    let tokens = tokenize_vdf(text)?;
    let mut iter = tokens.into_iter().peekable();

    match iter.next()? {
        Token::String(root) if root.eq_ignore_ascii_case("AppState") => {}
        _ => return None,
    }
    if iter.next()? != Token::OpenBrace {
        return None;
    }

    let mut app_id: Option<String> = None;
    let mut install_dir: Option<String> = None;
    let mut build_id: Option<u64> = None;
    let mut state_flags: Option<u64> = None;
    let mut bytes_to_download: Option<u64> = None;
    let mut bytes_downloaded: Option<u64> = None;
    let mut target_build_id: Option<u64> = None;

    let mut depth: usize = 1;
    while depth > 0 {
        match iter.next()? {
            Token::CloseBrace => {
                depth -= 1;
            }
            Token::String(key) => match iter.next()? {
                Token::String(value) => {
                    if depth == 1 {
                        if key.eq_ignore_ascii_case("appid") {
                            app_id = Some(value);
                        } else if key.eq_ignore_ascii_case("installdir") {
                            install_dir = Some(value);
                        } else if key.eq_ignore_ascii_case("buildid") {
                            build_id = value.parse::<u64>().ok();
                        } else if key.eq_ignore_ascii_case("StateFlags") {
                            state_flags = value.parse::<u64>().ok();
                        } else if key.eq_ignore_ascii_case("BytesToDownload") {
                            bytes_to_download = value.parse::<u64>().ok();
                        } else if key.eq_ignore_ascii_case("BytesDownloaded") {
                            bytes_downloaded = value.parse::<u64>().ok();
                        } else if key.eq_ignore_ascii_case("TargetBuildID") {
                            target_build_id = value.parse::<u64>().ok();
                        }
                    }
                }
                Token::OpenBrace => {
                    depth += 1;
                    if depth > MAX_BRACE_DEPTH {
                        return None;
                    }
                }
                Token::CloseBrace => return None,
            },
            Token::OpenBrace => return None,
        }
    }

    // Reject trailing tokens outside the root AppState block.
    if iter.next().is_some() {
        return None;
    }

    if app_id.as_deref() != Some(STEAM_APP_ID) {
        return None;
    }

    let install_dir = install_dir?;
    if install_dir.trim().is_empty() {
        return None;
    }

    let build_id = build_id?;
    if build_id == 0 {
        return None;
    }

    let flag_update = state_flags.is_some_and(|flags| (flags & STATE_FLAG_UPDATE_REQUIRED) != 0);
    let download_pending = match (bytes_to_download, bytes_downloaded) {
        (Some(to_download), Some(downloaded)) => to_download > downloaded,
        _ => false,
    };
    let target_differs = target_build_id.is_some_and(|target| target > 0 && target != build_id);

    Some(SteamManifestInfo {
        build_id,
        install_dir,
        update_waiting: flag_update || download_pending || target_differs,
    })
}

/// Reads and verifies `appmanifest_5266200.acf` for a Steam game folder.
///
/// Only succeeds when:
/// 1. `game_folder`'s immediate parent folder is named `common` (case-insensitive),
/// 2. two folders up contains `appmanifest_5266200.acf` of at most 256 KiB,
/// 3. the manifest parses cleanly for app `5266200`, and
/// 4. its `installdir` matches `game_folder`'s final directory name (case-insensitive).
pub fn read_steam_manifest_for_folder(game_folder: &Path) -> Option<SteamManifestInfo> {
    let folder_name = game_folder.file_name()?.to_str()?;
    if folder_name.is_empty() {
        return None;
    }

    let parent = game_folder.parent()?;
    let parent_name = parent.file_name()?.to_str()?;
    if !parent_name.eq_ignore_ascii_case("common") {
        return None;
    }

    let steamapps = parent.parent()?;
    let manifest_path = steamapps.join(MANIFEST_FILE_NAME);
    let file = fs::File::open(&manifest_path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_MANIFEST_BYTES {
        return None;
    }

    let mut bytes = Vec::new();
    file.take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > MAX_MANIFEST_BYTES {
        return None;
    }

    let text = String::from_utf8(bytes).ok()?;
    let info = parse_app_manifest(&text)?;
    if !info.install_dir.eq_ignore_ascii_case(folder_name) {
        return None;
    }

    Some(info)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-steam-test-{label}-{pid}-{id}"));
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

    const REAL_SHAPED_ACF: &str = r#""AppState"
{
	"appid"		"5266200"
	"universe"		"1"
	"LauncherPath"		"C:\\Program Files (x86)\\Steam\\steam.exe"
	"name"		"The War of the Worlds: Red Horizon"
	"StateFlags"		"4"
	"installdir"		"The War of the Worlds Red Horizon"
	"LastUpdated"		"1765000000"
	"SizeOnDisk"		"1234567890"
	"buildid"		"27174492"
	"BytesToDownload"		"87335728"
	"BytesDownloaded"		"87335728"
	"TargetBuildID"		"27174492"
	// Nested depot details should be skipped cleanly.
	"InstalledDepots"
	{
		"5266201"
		{
			"manifest"		"1234567890123456789"
			"size"		"87335728"
		}
	}
	"SharedDepots"
	{
	}
	"UserConfig"
	{
		"language"		"english"
	}
	"MountedConfig"
	{
		"language"		"english"
	}
}
"#;

    #[test]
    fn real_shaped_up_to_date_manifest_parses_without_update_waiting() {
        let info = parse_app_manifest(REAL_SHAPED_ACF).expect("manifest should parse");
        assert_eq!(
            info,
            SteamManifestInfo {
                build_id: 27_174_492,
                install_dir: "The War of the Worlds Red Horizon".to_string(),
                update_waiting: false,
            }
        );
    }

    #[test]
    fn update_waiting_detected_from_state_flags() {
        let acf = REAL_SHAPED_ACF.replace("\"StateFlags\"\t\t\"4\"", "\"StateFlags\"\t\t\"6\"");
        let info = parse_app_manifest(&acf).expect("manifest should parse");
        assert!(info.update_waiting);
    }

    #[test]
    fn update_waiting_detected_from_bytes_to_download() {
        let acf = REAL_SHAPED_ACF.replace(
            "\"BytesDownloaded\"\t\t\"87335728\"",
            "\"BytesDownloaded\"\t\t\"1000\"",
        );
        let info = parse_app_manifest(&acf).expect("manifest should parse");
        assert!(info.update_waiting);
    }

    #[test]
    fn update_waiting_detected_from_target_build_id() {
        let acf = REAL_SHAPED_ACF.replace(
            "\"TargetBuildID\"\t\t\"27174492\"",
            "\"TargetBuildID\"\t\t\"27180000\"",
        );
        let info = parse_app_manifest(&acf).expect("manifest should parse");
        assert!(info.update_waiting);
    }

    #[test]
    fn nested_block_keys_cannot_shadow_top_level_fields() {
        let acf = r#""AppState"
{
	"appid"		"5266200"
	"StateFlags"		"4"
	"installdir"		"The War of the Worlds Red Horizon"
	"buildid"		"27174492"
	"InstalledDepots"
	{
		"buildid"		"99999999"
		"appid"		"1111111"
		"StateFlags"		"6"
		"TargetBuildID"		"99999999"
		"5266201"
		{
			"buildid"		"88888888"
			"installdir"		"Wrong Folder"
		}
	}
}
"#;
        let info = parse_app_manifest(acf).expect("manifest should parse");
        assert_eq!(info.build_id, 27_174_492);
        assert_eq!(info.install_dir, "The War of the Worlds Red Horizon");
        assert!(!info.update_waiting);
    }

    #[test]
    fn handles_crlf_and_escaped_quotes() {
        let acf = "\"AppState\"\r\n{\r\n\t\"appid\"\t\"5266200\"\r\n\t\"name\"\t\"Game \\\"Quoted\\\" \\\\ Path\"\r\n\t\"installdir\"\t\"The War of the Worlds Red Horizon\"\r\n\t\"buildid\"\t\"27174492\"\r\n}\r\n";
        let info = parse_app_manifest(acf).expect("crlf manifest should parse");
        assert_eq!(info.build_id, 27_174_492);
        assert!(!info.update_waiting);
    }

    #[test]
    fn rejects_invalid_appid_buildid_and_malformed_braces() {
        // Wrong appid
        let wrong_app = REAL_SHAPED_ACF.replace("\"5266200\"", "\"999999\"");
        assert_eq!(parse_app_manifest(&wrong_app), None);

        // Missing buildid
        let missing_build = REAL_SHAPED_ACF.replace("\"buildid\"\t\t\"27174492\"", "");
        assert_eq!(parse_app_manifest(&missing_build), None);

        // Zero buildid
        let zero_build =
            REAL_SHAPED_ACF.replace("\"buildid\"\t\t\"27174492\"", "\"buildid\"\t\t\"0\"");
        assert_eq!(parse_app_manifest(&zero_build), None);

        // Unclosed brace
        let unclosed = REAL_SHAPED_ACF.trim_end().trim_end_matches('}');
        assert_eq!(parse_app_manifest(unclosed), None);

        // Extra closing brace
        let extra_close = format!("{REAL_SHAPED_ACF}\n}}\n");
        assert_eq!(parse_app_manifest(&extra_close), None);

        // Unterminated string
        let bad_quote = "\"AppState\" { \"appid\" \"5266200 }";
        assert_eq!(parse_app_manifest(bad_quote), None);
    }

    #[test]
    fn read_manifest_for_folder_checks_parent_and_installdir() {
        let root = TempDir::new("folder");
        let steamapps = root.path().join("steamapps");
        let common = steamapps.join("Common");
        let game_dir = common.join("the war of the worlds red horizon");
        fs::create_dir_all(&game_dir).expect("create game dir");
        fs::write(steamapps.join(MANIFEST_FILE_NAME), REAL_SHAPED_ACF).expect("write manifest");

        // Matching common parent and installdir (case-insensitive)
        let info = read_steam_manifest_for_folder(&game_dir).expect("should read manifest");
        assert_eq!(info.build_id, 27_174_492);
        assert!(!info.update_waiting);

        // Mismatched installdir
        let other_dir = common.join("Some Other Folder");
        fs::create_dir_all(&other_dir).expect("create other dir");
        assert_eq!(read_steam_manifest_for_folder(&other_dir), None);

        // Immediate parent is not "common"
        let copied_parent = steamapps.join("copies");
        let copied_game = copied_parent.join("The War of the Worlds Red Horizon");
        fs::create_dir_all(&copied_game).expect("create copied dir");
        assert_eq!(read_steam_manifest_for_folder(&copied_game), None);
    }

    #[test]
    fn read_manifest_rejects_oversized_file() {
        let root = TempDir::new("oversized");
        let steamapps = root.path().join("steamapps");
        let game_dir = steamapps
            .join("common")
            .join("The War of the Worlds Red Horizon");
        fs::create_dir_all(&game_dir).expect("create game dir");

        let padding = " ".repeat((MAX_MANIFEST_BYTES as usize) + 16);
        let oversized = format!("{REAL_SHAPED_ACF}{padding}");
        fs::write(steamapps.join(MANIFEST_FILE_NAME), oversized).expect("write oversized manifest");

        assert_eq!(read_steam_manifest_for_folder(&game_dir), None);
    }
}
