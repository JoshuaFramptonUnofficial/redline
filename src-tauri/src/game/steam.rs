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

/// Bits of `StateFlags` that mean the files in the game folder are being changed, or are not
/// whole: files missing, corrupt, an update running, uninstalling, a backup running,
/// reconfiguring, validating, adding files, preallocating, downloading, staging, committing,
/// stopping an update. A paused or queued update has none of them; the old game is whole then.
const STATE_FLAGS_BUSY: u64 = 32
    | 128
    | 256
    | 2048
    | 4096
    | 65_536
    | 131_072
    | 262_144
    | 524_288
    | 1_048_576
    | 2_097_152
    | 4_194_304
    | 8_388_608;

/// Parsed top-level facts from Steam's `appmanifest_5266200.acf`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SteamManifestInfo {
    pub build_id: u64,
    pub install_dir: String,
    pub update_waiting: bool,
    /// Steam is changing the game's files, or knows that they are not whole.
    pub busy: bool,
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
        busy: state_flags.is_some_and(|flags| (flags & STATE_FLAGS_BUSY) != 0),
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

/// Maximum `libraryfolders.vdf` size accepted before refusing the file.
const MAX_LIBRARY_FOLDERS_BYTES: u64 = 1024 * 1024;

/// One value in a nested VDF block: a quoted string or a `{ ... }` block of pairs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VdfValue {
    Text(String),
    Block(Vec<(String, VdfValue)>),
}

/// Reads Valve text VDF into its top-level `key value` pairs, keeping nested blocks.
/// Returns `None` on malformed input, unbalanced braces or nesting deeper than
/// [`MAX_BRACE_DEPTH`].
pub fn parse_vdf(text: &str) -> Option<Vec<(String, VdfValue)>> {
    let mut iter = tokenize_vdf(text)?.into_iter().peekable();
    let pairs = parse_vdf_pairs(&mut iter, 0)?;
    if iter.next().is_some() {
        return None;
    }
    Some(pairs)
}

/// Reads pairs until the closing brace of the current block (or the end of input at depth 0).
fn parse_vdf_pairs(
    iter: &mut std::iter::Peekable<std::vec::IntoIter<Token>>,
    depth: usize,
) -> Option<Vec<(String, VdfValue)>> {
    let mut pairs = Vec::new();
    loop {
        match iter.next() {
            None => return if depth == 0 { Some(pairs) } else { None },
            Some(Token::CloseBrace) => return if depth > 0 { Some(pairs) } else { None },
            Some(Token::OpenBrace) => return None,
            Some(Token::String(key)) => match iter.next()? {
                Token::String(value) => pairs.push((key, VdfValue::Text(value))),
                Token::OpenBrace => {
                    if depth + 1 > MAX_BRACE_DEPTH {
                        return None;
                    }
                    let inner = parse_vdf_pairs(iter, depth + 1)?;
                    pairs.push((key, VdfValue::Block(inner)));
                }
                Token::CloseBrace => return None,
            },
        }
    }
}

/// Library folder paths named by Steam's `libraryfolders.vdf`, in file order.
///
/// Reads the current shape (`"libraryfolders" { "0" { "path" "..." ... } }`) and the
/// older one (`"1" "D:\\SteamLibrary"`). Backslash escapes arrive resolved. Malformed
/// input gives an empty list.
pub fn parse_library_folders(text: &str) -> Vec<String> {
    let Some(pairs) = parse_vdf(text) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    for (root_key, root_value) in pairs {
        if !root_key.eq_ignore_ascii_case("libraryfolders") {
            continue;
        }
        let VdfValue::Block(entries) = root_value else {
            continue;
        };
        for (key, value) in entries {
            match value {
                VdfValue::Block(fields) => {
                    let path = fields.into_iter().find_map(|(name, field)| match field {
                        VdfValue::Text(path) if name.eq_ignore_ascii_case("path") => Some(path),
                        _ => None,
                    });
                    if let Some(path) = path {
                        paths.push(path);
                    }
                }
                VdfValue::Text(path)
                    if !key.is_empty() && key.chars().all(|ch| ch.is_ascii_digit()) =>
                {
                    paths.push(path);
                }
                VdfValue::Text(_) => {}
            }
        }
    }
    paths.retain(|path| !path.trim().is_empty());
    paths
}

/// Reads at most `max_bytes` of a text file; `None` when it is missing, larger, or not UTF-8.
fn read_bounded_text(path: &Path, max_bytes: u64) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > max_bytes {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > max_bytes {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// Reads and parses the `appmanifest_5266200.acf` at `manifest_path`, whatever folder it is in.
pub fn read_app_manifest_file(manifest_path: &Path) -> Option<SteamManifestInfo> {
    parse_app_manifest(&read_bounded_text(manifest_path, MAX_MANIFEST_BYTES)?)
}

/// Reads the library folder paths from a `libraryfolders.vdf` file (empty when unreadable).
pub fn read_library_folders_file(vdf_path: &Path) -> Vec<String> {
    read_bounded_text(vdf_path, MAX_LIBRARY_FOLDERS_BYTES)
        .map(|text| parse_library_folders(&text))
        .unwrap_or_default()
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
                busy: false,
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
    fn an_update_that_only_waits_is_not_busy_and_a_running_one_is() {
        for (flags, busy) in [(4, false), (6, false), (1026, false), (1542, false)]
            .into_iter()
            .chain([
                (1286, true),
                (1_049_862, true),
                (4_194_310, true),
                (134, true),
            ])
        {
            let acf = REAL_SHAPED_ACF.replace(
                "\"StateFlags\"\t\t\"4\"",
                &format!("\"StateFlags\"\t\t\"{flags}\""),
            );
            let info = parse_app_manifest(&acf).expect("manifest should parse");
            assert_eq!(info.busy, busy, "{flags}");
        }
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

    #[test]
    fn parse_vdf_keeps_nested_blocks() {
        let pairs = parse_vdf(r#""root" { "a" "1" "inner" { "b" "2" } }"#).expect("parse");
        assert_eq!(
            pairs,
            vec![(
                "root".to_string(),
                VdfValue::Block(vec![
                    ("a".to_string(), VdfValue::Text("1".to_string())),
                    (
                        "inner".to_string(),
                        VdfValue::Block(vec![("b".to_string(), VdfValue::Text("2".to_string()))])
                    ),
                ])
            )]
        );
    }

    #[test]
    fn parse_vdf_rejects_unbalanced_and_too_deep_input() {
        assert_eq!(parse_vdf(r#""root" { "a" "1""#), None);
        assert_eq!(parse_vdf(r#""root" { } }"#), None);
        assert_eq!(parse_vdf(r#"{ "a" "1" }"#), None);
        let deep = format!("{}{}", "\"k\" { ".repeat(40), "}".repeat(40));
        assert_eq!(parse_vdf(&deep), None);
    }

    const LIBRARY_FOLDERS_VDF: &str = r#""libraryfolders"
{
	"0"
	{
		"path"		"/home/deck/.local/share/Steam"
		"label"		""
		"contentid"		"123"
		"apps"
		{
			"228980"		"1234"
			"5266200"		"4567"
		}
	}
	"1"
	{
		"path"		"/run/media/mmcblk0p1/SteamLibrary"
		"apps"
		{
			"730"		"99"
		}
	}
	"2"
	{
		"path"		"D:\\Games\\Steam Library"
		"apps"		{ }
	}
}
"#;

    #[test]
    fn library_folders_lists_every_path_and_unescapes_backslashes() {
        assert_eq!(
            parse_library_folders(LIBRARY_FOLDERS_VDF),
            vec![
                "/home/deck/.local/share/Steam".to_string(),
                "/run/media/mmcblk0p1/SteamLibrary".to_string(),
                r"D:\Games\Steam Library".to_string(),
            ]
        );
    }

    #[test]
    fn library_folders_reads_the_older_flat_shape_and_ignores_junk() {
        let old = r#""LibraryFolders"
{
	"TimeNextStatsReport"		"1700000000"
	"ContentStatsID"		"-123"
	"1"		"/mnt/games/SteamLibrary"
}
"#;
        assert_eq!(
            parse_library_folders(old),
            vec!["/mnt/games/SteamLibrary".to_string()]
        );
        assert!(parse_library_folders("not vdf at all").is_empty());
        assert!(parse_library_folders(r#""other" { "0" { "path" "/x" } }"#).is_empty());
    }

    #[test]
    fn read_library_folders_file_is_bounded() {
        let root = TempDir::new("libfolders");
        let path = root.path().join("libraryfolders.vdf");
        fs::write(&path, LIBRARY_FOLDERS_VDF).expect("write vdf");
        assert_eq!(read_library_folders_file(&path).len(), 3);

        let padding = " ".repeat((MAX_LIBRARY_FOLDERS_BYTES as usize) + 16);
        fs::write(&path, format!("{LIBRARY_FOLDERS_VDF}{padding}")).expect("write big vdf");
        assert!(read_library_folders_file(&path).is_empty());
        assert!(read_library_folders_file(&root.path().join("missing.vdf")).is_empty());
    }

    #[test]
    fn read_app_manifest_file_reads_a_manifest_anywhere() {
        let root = TempDir::new("manifest-file");
        let path = root.path().join(MANIFEST_FILE_NAME);
        fs::write(&path, REAL_SHAPED_ACF).expect("write manifest");
        let info = read_app_manifest_file(&path).expect("manifest parses");
        assert_eq!(info.build_id, 27_174_492);
        assert_eq!(read_app_manifest_file(&root.path().join("nope.acf")), None);
    }
}
