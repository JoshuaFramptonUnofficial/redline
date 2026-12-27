//! OpenRH, the code mod loader, as its page in the launcher sees it: is it there, is it on,
//! what did its last run do, its settings files and its log.
//!
//! OpenRH is MelonLoader plus its own parts in the game folder. The game loads it because of one
//! file, `winhttp.dll`; renaming that file switches everything off without removing anything.
//! That is a state on disk, so it also holds when the game is started from Steam. The rules are
//! those of `openrh-toggle.ps1`, which OpenRH ships: only a file that is MelonLoader's is
//! renamed, never while the game runs, and nothing is guessed when both names are there.
//!
//! The interface passes ids, setting names and values, never a path (F13).

pub mod cfg;
pub mod commands;
pub mod log;

use std::collections::BTreeSet;
use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;
use std::path::PathBuf;

use serde::Deserialize;
use serde::Serialize;

use crate::game;
use crate::mods::scanner::is_reparse_point;

use self::cfg::CfgValue;

/// The id of OpenRH's listing in the mods list.
pub const LISTING_ID: &str = "openrh";

const PROXY: &str = "winhttp.dll";
const PROXY_OFF: &str = "winhttp.dll.disabled";
/// The other names MelonLoader can be loaded under (`openrh-toggle.ps1` has the same list).
const OTHER_PROXIES: &[&str] = &[
    "version.dll",
    "winmm.dll",
    "msacm32.dll",
    "dinput.dll",
    "dinput8.dll",
    "dsound.dll",
    "ddraw.dll",
    "d3d8.dll",
    "d3d9.dll",
    "d3d10.dll",
    "d3d11.dll",
    "d3d12.dll",
    "psapi.dll",
];
/// A shipped file the loader rewrites at its first start (`loaderRewrittenFiles`).
const LOADER_REWRITTEN: &str = "melonloader/dependencies/il2cppassemblygenerator/config.cfg";

const MAX_PROXY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TEXT_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CFG_BYTES: u64 = 512 * 1024;
const MAX_MODULE_FILES: usize = 100;

const RUNNING: &str = "Close the game first.";

/// `true` for a file of an overlay that the loader changes by itself, so that a difference is
/// not the player's.
pub fn is_loader_rewritten(rel_path: &str) -> bool {
    rel_path
        .replace('\\', "/")
        .eq_ignore_ascii_case(LOADER_REWRITTEN)
}

/// What the loader file's name says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SwitchState {
    On,
    Off,
    /// Both names are there: one has to go by hand, and Redline does not guess which.
    Conflict,
    /// Neither is there, or the file belongs to another program.
    Missing,
}

/// One module as the last run left it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "camelCase"))]
pub struct RunModule {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub author: String,
    /// `Active`, `Dormant` or another word of the loader's.
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub note: Option<String>,
}

/// One patch as the last run left it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "camelCase"))]
pub struct RunPatch {
    pub id: String,
    #[serde(default)]
    pub module_id: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// `OpenRH/last-session.json`: what the last start with OpenRH did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all(serialize = "camelCase", deserialize = "camelCase"))]
pub struct LastRun {
    #[serde(default)]
    pub started_at_utc: String,
    #[serde(default)]
    pub steam_build_id: Option<u64>,
    #[serde(default, rename(serialize = "modules", deserialize = "openRhModules"))]
    pub modules: Vec<RunModule>,
    #[serde(default)]
    pub legacy_melon_mods: Vec<serde_json::Value>,
    #[serde(default)]
    pub patches: Vec<RunPatch>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ShippedManifest {
    version: Option<String>,
    checked_game_builds: Vec<u64>,
}

/// Everything the page's header and its Mods tab show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRhStatus {
    /// OpenRH's own files are in the game folder.
    pub found: bool,
    pub switch: SwitchState,
    /// Other files that load MelonLoader too, by name. With one there, "off" is not off.
    pub other_loaders: Vec<String>,
    pub version: Option<String>,
    pub checked_builds: Vec<u64>,
    /// The build of the game version this is about.
    pub game_build: Option<u64>,
    /// The name of the kept game version this is about; `null` for the Steam install.
    pub version_name: Option<String>,
    pub game_running: bool,
    /// Whether the loader also opens its own window beside the game.
    pub console_window: bool,
    pub disabled_patches: Vec<String>,
    pub last_run: Option<LastRun>,
    pub runs: Vec<log::LogRun>,
}

/// One setting of a settings file.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Setting {
    pub section: String,
    pub key: String,
    pub description: String,
    pub value: CfgValue,
}

/// One settings file: `loader`, `core`, or a module by its id.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFile {
    pub id: String,
    pub settings: Vec<Setting>,
}

/// The folders the page can open, by fixed names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Folder {
    Logs,
    Mods,
    Settings,
    Sounds,
    LoadingScreens,
}

/// Reads a plain file of at most `limit` bytes; never through a link.
fn read_bounded(path: &Path, limit: u64) -> Option<Vec<u8>> {
    if is_reparse_point(path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let text = String::from_utf8(read_bounded(path, MAX_TEXT_BYTES)?).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    let Some(&first) = needle.first() else {
        return false;
    };
    let mut from = 0;
    while let Some(found) = haystack[from..].iter().position(|&byte| byte == first) {
        let at = from + found;
        if haystack[at..].starts_with(needle) {
            return true;
        }
        from = at + 1;
    }
    false
}

/// Other tools use these names too, so the file has to name MelonLoader itself.
fn is_melon_loader(path: &Path) -> bool {
    const NAME: &str = "MelonLoader";
    let wide: Vec<u8> = NAME.encode_utf16().flat_map(u16::to_le_bytes).collect();
    read_bounded(path, MAX_PROXY_BYTES)
        .is_some_and(|bytes| contains(&bytes, NAME.as_bytes()) || contains(&bytes, &wide))
}

pub fn switch_state(game_dir: &Path) -> SwitchState {
    let on = game_dir.join(PROXY);
    let off = game_dir.join(PROXY_OFF);
    match (on.exists(), off.exists()) {
        (true, true) => SwitchState::Conflict,
        (true, false) if is_melon_loader(&on) => SwitchState::On,
        (false, true) if is_melon_loader(&off) => SwitchState::Off,
        _ => SwitchState::Missing,
    }
}

fn other_loaders(game_dir: &Path) -> Vec<String> {
    OTHER_PROXIES
        .iter()
        .filter(|name| is_melon_loader(&game_dir.join(name)))
        .map(ToString::to_string)
        .collect()
}

fn loader_cfg(game_dir: &Path) -> PathBuf {
    game_dir.join("UserData").join("Loader.cfg")
}

fn core_cfg(game_dir: &Path) -> PathBuf {
    game_dir.join("UserData").join("OpenRH.cfg")
}

fn modules_dir(game_dir: &Path) -> PathBuf {
    game_dir.join("UserData").join("OpenRH")
}

fn read_cfg(path: &Path) -> Option<String> {
    String::from_utf8(read_bounded(path, MAX_CFG_BYTES)?).ok()
}

fn find_value(text: &str, section: &str, key: &str) -> Option<CfgValue> {
    cfg::parse(text)
        .into_iter()
        .find(|entry| entry.section == section && entry.key == key)
        .map(|entry| entry.value)
}

fn disabled_patches(game_dir: &Path) -> Vec<String> {
    let value = read_cfg(&core_cfg(game_dir))
        .and_then(|text| find_value(&text, "OpenRH", "DisabledPatches"));
    match value {
        Some(CfgValue::List(ids)) => ids,
        // Written as text by hand; the loader reads it the same way.
        Some(CfgValue::Text(text)) => text
            .split(',')
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

/// Looks at `game_dir`. Changes nothing.
pub fn status(
    game_dir: &Path,
    game_build: Option<u64>,
    version_name: Option<String>,
    game_running: bool,
) -> OpenRhStatus {
    let manifest: ShippedManifest =
        read_json(&game_dir.join("OpenRH").join("openrh-manifest.json")).unwrap_or_default();
    let hides_console = read_cfg(&loader_cfg(game_dir))
        .and_then(|text| find_value(&text, "console", "hide_console"))
        == Some(CfgValue::Bool(true));
    OpenRhStatus {
        found: game_dir.join("Plugins").join("OpenRH.Core.dll").is_file(),
        switch: switch_state(game_dir),
        other_loaders: other_loaders(game_dir),
        version: manifest.version,
        checked_builds: manifest.checked_game_builds,
        game_build,
        version_name,
        game_running,
        console_window: !hides_console,
        disabled_patches: disabled_patches(game_dir),
        last_run: read_json(&game_dir.join("OpenRH").join("last-session.json")),
        runs: log::list_runs(game_dir),
    }
}

/// Switches OpenRH on or off by renaming its loader file.
pub fn set_enabled(game_dir: &Path, enabled: bool, game_running: bool) -> Result<(), String> {
    if game_running {
        return Err(RUNNING.to_string());
    }
    match (switch_state(game_dir), enabled) {
        (SwitchState::On, true) | (SwitchState::Off, false) => Ok(()),
        (SwitchState::On, false) => rename_proxy(game_dir, PROXY, PROXY_OFF),
        (SwitchState::Off, true) => {
            if let Some(other) = other_loaders(game_dir).first() {
                return Err(format!(
                    "Another MelonLoader is in the game folder ({other}). Switch it off or remove it first, or the game loads two."
                ));
            }
            rename_proxy(game_dir, PROXY_OFF, PROXY)
        }
        (SwitchState::Conflict, _) => Err(format!(
            "Both {PROXY} and {PROXY_OFF} are in the game folder. Delete the older one, then try again."
        )),
        (SwitchState::Missing, _) => {
            Err("OpenRH's loader file is not in the game folder. Install OpenRH again.".to_string())
        }
    }
}

fn rename_proxy(game_dir: &Path, from: &str, to: &str) -> Result<(), String> {
    let source = game_dir.join(from);
    if is_reparse_point(&source) {
        return Err(format!("Refused to rename {from}: it is a link."));
    }
    fs::rename(source, game_dir.join(to))
        .map_err(|error| format!("Could not rename {from}: {error}"))
}

/// Before Redline updates, switches off or removes the OpenRH overlay, its loader file has to
/// have the name the overlay knows. `true` when OpenRH was switched off by name.
pub fn restore_proxy_name(game_dir: &Path) -> Result<bool, String> {
    if switch_state(game_dir) != SwitchState::Off {
        return Ok(false);
    }
    rename_proxy(game_dir, PROXY_OFF, PROXY).map(|()| true)
}

/// The settings of the loader that the page offers. The rest are for people who know the file.
const LOADER_KEYS: &[(&str, &str)] = &[
    ("loader", "capture_player_logs"),
    ("loader", "debug_mode"),
    ("logs", "max_logs"),
];
const CORE_KEYS: &[(&str, &str)] = &[("OpenRH", "AllowUncheckedBuildPatches")];
/// The overlay also keeps lists of its own in its file.
const OVERLAY_KEYS: &[&str] = &[OVERLAY_KEY, "TextSize"];
const OVERLAY_MODULE: &str = "openrh.overlay";
const OVERLAY_KEY: &str = "OverlayKey";
/// While this is false and the key is the usual one, the overlay asks for a key in the game.
const OVERLAY_KEY_CHOSEN: &str = "OverlayKeyChosen";

fn is_module_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && !id.starts_with('.')
        && !id.ends_with('.')
        && id != "loader"
        && id != "core"
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
}

/// Where a settings file is.
fn settings_path(game_dir: &Path, file: &str) -> Result<PathBuf, String> {
    match file {
        "loader" => Ok(loader_cfg(game_dir)),
        "core" => Ok(core_cfg(game_dir)),
        id if is_module_id(id) => Ok(modules_dir(game_dir).join(format!("{id}.cfg"))),
        _ => Err("There is no such settings file.".to_string()),
    }
}

fn is_offered(file: &str, section: &str, key: &str) -> bool {
    match file {
        "loader" => LOADER_KEYS.contains(&(section, key)),
        "core" => CORE_KEYS.contains(&(section, key)),
        OVERLAY_MODULE => OVERLAY_KEYS.contains(&key),
        _ => true,
    }
}

fn read_settings_file(game_dir: &Path, id: &str) -> Option<SettingsFile> {
    let text = read_cfg(&settings_path(game_dir, id).ok()?)?;
    let settings: Vec<Setting> = cfg::parse(&text)
        .into_iter()
        .filter(|entry| {
            is_offered(id, &entry.section, &entry.key)
                && !matches!(entry.value, CfgValue::Other | CfgValue::List(_))
        })
        .map(|entry| Setting {
            section: entry.section,
            key: entry.key,
            description: entry.description,
            value: entry.value,
        })
        .collect();
    (!settings.is_empty()).then(|| SettingsFile {
        id: id.to_string(),
        settings,
    })
}

/// Every settings file with something to set: the loader's, OpenRH's, then the modules'.
pub fn settings(game_dir: &Path) -> Vec<SettingsFile> {
    let modules: BTreeSet<String> = fs::read_dir(modules_dir(game_dir))
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|entry| entry.file_name().into_string().ok())
                .filter_map(|name| name.strip_suffix(".cfg").map(str::to_string))
                .filter(|id| is_module_id(id))
                .take(MAX_MODULE_FILES)
                .collect()
        })
        .unwrap_or_default();
    ["core", "loader"]
        .into_iter()
        .map(str::to_string)
        .chain(modules)
        .filter_map(|id| read_settings_file(game_dir, &id))
        .collect()
}

/// Saves `text` over a settings file: written beside it first, then swapped in.
fn write_cfg(path: &Path, text: &str) -> Result<(), String> {
    let folder = path
        .parent()
        .ok_or_else(|| "Could not find the settings folder.".to_string())?;
    if is_reparse_point(folder) || is_reparse_point(path) {
        return Err("Refused to write settings through a link.".to_string());
    }
    fs::create_dir_all(folder)
        .map_err(|error| format!("Could not create the settings folder: {error}"))?;
    let temp = path.with_extension("cfg.redline-tmp");
    let written = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        fs::rename(&temp, path)
    })();
    written.map_err(|error| {
        let _ = fs::remove_file(&temp);
        format!("Could not save the settings: {error}")
    })
}

/// Changes one setting. The loader writes these files itself while the game runs, so a change
/// made then would be lost and is refused.
pub fn set_setting(
    game_dir: &Path,
    file: &str,
    section: &str,
    key: &str,
    value: &CfgValue,
    game_running: bool,
) -> Result<(), String> {
    if game_running {
        return Err(RUNNING.to_string());
    }
    let path = settings_path(game_dir, file)?;
    if !is_offered(file, section, key) {
        return Err("Redline does not change that setting.".to_string());
    }
    let text = read_cfg(&path).ok_or_else(|| "Could not read the settings file.".to_string())?;
    let mut next = cfg::replace(&text, section, key, value)?;
    if file == OVERLAY_MODULE && key == OVERLAY_KEY {
        next = cfg::upsert(&next, section, OVERLAY_KEY_CHOSEN, &CfgValue::Bool(true))?;
    }
    write_cfg(&path, &next)
}

/// Puts a mod's settings back to normal: its file is moved aside, and the loader starts with the
/// mod's own values. It writes a new file when the game closes or a setting is changed in it. The overlay's file holds more than settings, and
/// the loader's are not a mod's, so those are refused.
pub fn reset_settings(game_dir: &Path, file: &str, game_running: bool) -> Result<(), String> {
    if game_running {
        return Err(RUNNING.to_string());
    }
    if !is_module_id(file) || file == OVERLAY_MODULE {
        return Err("Redline does not reset those settings.".to_string());
    }
    let path = settings_path(game_dir, file)?;
    if is_reparse_point(&modules_dir(game_dir)) || is_reparse_point(&path) || !path.is_file() {
        return Err("Could not find the settings file.".to_string());
    }
    fs::rename(
        &path,
        path.with_file_name(format!("{file}.cfg.before-reset")),
    )
    .map_err(|error| format!("Could not reset the settings: {error}"))
}

/// Text of a file Redline may have to start: empty when there is none yet, an error when there
/// is one that cannot be read, so that nothing is ever written over it.
fn read_or_empty(path: &Path) -> Result<String, String> {
    if !path.exists() {
        return Ok(String::new());
    }
    read_cfg(path).ok_or_else(|| "Could not read the settings file.".to_string())
}

/// Whether the loader opens its own black window beside the game. Also allowed while the game
/// runs: the loader and OpenRH touch this file only while the game starts, and keep this value.
pub fn set_console_window(game_dir: &Path, shown: bool) -> Result<(), String> {
    let path = loader_cfg(game_dir);
    let text = read_or_empty(&path)?;
    let next = cfg::upsert(&text, "console", "hide_console", &CfgValue::Bool(!shown))?;
    write_cfg(&path, &next)
}

/// Switches one patch off for good, or lets it run again.
pub fn set_patch_enabled(
    game_dir: &Path,
    patch_id: &str,
    enabled: bool,
    game_running: bool,
) -> Result<(), String> {
    if game_running {
        return Err(RUNNING.to_string());
    }
    if patch_id.is_empty()
        || patch_id.len() > 200
        || !patch_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '_'))
    {
        return Err("That is not a patch.".to_string());
    }
    let path = core_cfg(game_dir);
    let text = read_or_empty(&path)?;
    let mut ids = disabled_patches(game_dir);
    ids.retain(|id| !id.trim().eq_ignore_ascii_case(patch_id));
    if !enabled {
        ids.push(patch_id.to_string());
    }
    let next = cfg::upsert(&text, "OpenRH", "DisabledPatches", &CfgValue::List(ids))?;
    write_cfg(&path, &next)
}

/// The folder behind one of the page's menu entries. The two for the player's own files are
/// made when they are missing, since OpenRH only makes them at its first start.
pub fn folder_path(game_dir: &Path, folder: Folder) -> Result<PathBuf, String> {
    let path = match folder {
        Folder::Logs => log::logs_folder(game_dir),
        Folder::Mods => game_dir.join("Mods").join("OpenRH"),
        Folder::Settings => modules_dir(game_dir),
        Folder::Sounds => modules_dir(game_dir).join("Sounds"),
        Folder::LoadingScreens => modules_dir(game_dir).join("LoadingScreens"),
    };
    if matches!(folder, Folder::Sounds | Folder::LoadingScreens) {
        fs::create_dir_all(&path)
            .map_err(|error| format!("Could not create the folder: {error}"))?;
    }
    if !path.is_dir() || !game_dir.join(game::GAME_EXE_NAME).is_file() {
        return Err("That folder is not there yet. Start the game with OpenRH once.".to_string());
    }
    Ok(path)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static COUNTER: AtomicU64 = AtomicU64::new(1);

    pub(crate) struct TempDir(PathBuf);

    impl TempDir {
        pub(crate) fn new(label: &str) -> Self {
            let id = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "redline-openrh-{label}-{}-{id}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const MELON: &[u8] = b"MZ....M.MelonLoader....";

    fn put(dir: &TempDir, rel: &str, bytes: &[u8]) {
        let path = dir.path().join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn text(dir: &TempDir, rel: &str) -> String {
        fs::read_to_string(dir.path().join(rel)).unwrap()
    }

    #[test]
    fn the_switch_renames_the_loader_file_and_back() {
        let dir = TempDir::new("switch");
        assert_eq!(switch_state(dir.path()), SwitchState::Missing);
        assert!(set_enabled(dir.path(), true, false).is_err());

        put(&dir, PROXY, MELON);
        assert_eq!(switch_state(dir.path()), SwitchState::On);
        assert_eq!(
            set_enabled(dir.path(), false, true),
            Err(RUNNING.to_string())
        );
        assert_eq!(switch_state(dir.path()), SwitchState::On);

        set_enabled(dir.path(), false, false).unwrap();
        assert_eq!(switch_state(dir.path()), SwitchState::Off);
        set_enabled(dir.path(), false, false).unwrap();
        set_enabled(dir.path(), true, false).unwrap();
        assert_eq!(fs::read(dir.path().join(PROXY)).unwrap(), MELON);
        assert!(!dir.path().join(PROXY_OFF).exists());
    }

    #[test]
    fn a_strange_or_double_loader_file_is_left_alone() {
        let dir = TempDir::new("switch-odd");
        put(&dir, PROXY, b"MZ another tool");
        assert_eq!(switch_state(dir.path()), SwitchState::Missing);
        assert!(set_enabled(dir.path(), false, false).is_err());

        put(&dir, PROXY, MELON);
        put(&dir, PROXY_OFF, MELON);
        assert_eq!(switch_state(dir.path()), SwitchState::Conflict);
        for enabled in [true, false] {
            assert!(set_enabled(dir.path(), enabled, false).is_err());
        }
        assert!(dir.path().join(PROXY).exists() && dir.path().join(PROXY_OFF).exists());
    }

    #[test]
    fn it_does_not_go_on_beside_another_melonloader() {
        let dir = TempDir::new("switch-two");
        put(&dir, PROXY_OFF, MELON);
        let wide: Vec<u8> = "MelonLoader"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        put(&dir, "version.dll", &wide);
        put(&dir, "dinput8.dll", b"MZ something else");
        assert!(
            set_enabled(dir.path(), true, false)
                .unwrap_err()
                .contains("version.dll")
        );
        let seen = status(dir.path(), None, None, false);
        assert_eq!(seen.other_loaders, vec!["version.dll"]);
        assert_eq!(seen.switch, SwitchState::Off);
    }

    #[test]
    fn the_name_is_put_back_only_when_it_was_switched_off() {
        let dir = TempDir::new("restore");
        assert_eq!(restore_proxy_name(dir.path()), Ok(false));
        put(&dir, PROXY_OFF, MELON);
        assert_eq!(restore_proxy_name(dir.path()), Ok(true));
        assert_eq!(switch_state(dir.path()), SwitchState::On);
        assert_eq!(restore_proxy_name(dir.path()), Ok(false));
    }

    #[test]
    fn status_reads_the_manifest_and_the_last_run() {
        let dir = TempDir::new("status");
        put(&dir, "Plugins/OpenRH.Core.dll", b"x");
        put(
            &dir,
            "OpenRH/openrh-manifest.json",
            br#"{"id":"openrh","version":"0.3.0","checkedGameBuilds":[1,2]}"#,
        );
        put(
            &dir,
            "OpenRH/last-session.json",
            br#"{"startedAtUtc":"2026-12-26T21:18:18.9711021Z","steamBuildId":2,"openRhModules":[{"id":"a.b","name":"A","version":"1","author":"x","status":"Dormant","note":"n","dllSha256":"s"}],"legacyMelonMods":[],"patches":[{"id":"a.b.p","moduleId":"a.b","state":"Applied","targetType":"T","reason":null}]}"#,
        );
        let seen = status(dir.path(), Some(2), None, false);
        assert!(seen.found && seen.console_window);
        assert_eq!(seen.version.as_deref(), Some("0.3.0"));
        assert_eq!(seen.checked_builds, vec![1, 2]);
        let run = seen.last_run.expect("last run");
        assert_eq!(run.modules[0].status, "Dormant");
        assert_eq!(run.patches[0].module_id, "a.b");
        let json = serde_json::to_value(&run).unwrap();
        assert_eq!(json["modules"][0]["name"], "A");
        assert_eq!(json["patches"][0]["moduleId"], "a.b");

        put(&dir, "OpenRH/last-session.json", b"{ half a fi");
        assert_eq!(status(dir.path(), None, None, false).last_run, None);
    }

    #[test]
    fn settings_show_what_can_be_set_and_change_one_value() {
        let dir = TempDir::new("settings");
        put(
            &dir,
            "UserData/Loader.cfg",
            b"[loader]\ndisable = false\ndebug_mode = false\n[logs]\nmax_logs = 10\n",
        );
        put(
            &dir,
            "UserData/OpenRH.cfg",
            b"[OpenRH]\nAllowUncheckedBuildPatches = true\nDisabledPatches = [ ]\n",
        );
        put(
            &dir,
            "UserData/OpenRH/openrh.overlay.cfg",
            b"[OpenRH-openrh_overlay]\nOverlayKey = \"Insert\"\nSoundsSeen = \"\"\n",
        );
        put(
            &dir,
            "UserData/OpenRH/military.pack.cfg",
            b"[M]\n# How fast.\nSpeed = 30.0\n",
        );
        put(&dir, "UserData/OpenRH/bad name.cfg", b"[M]\nSpeed = 30.0\n");

        let files = settings(dir.path());
        let ids: Vec<&str> = files.iter().map(|file| file.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["core", "loader", "military.pack", "openrh.overlay"]
        );
        assert_eq!(files[1].settings.len(), 2, "`disable` is not offered");
        assert_eq!(files[3].settings.len(), 1);
        assert_eq!(files[2].settings[0].description, "How fast.");

        let speed = CfgValue::Float(45.5);
        set_setting(dir.path(), "military.pack", "M", "Speed", &speed, false).unwrap();
        assert_eq!(
            text(&dir, "UserData/OpenRH/military.pack.cfg"),
            "[M]\n# How fast.\nSpeed = 45.5\n"
        );

        for (file, section, key) in [
            ("loader", "loader", "disable"),
            ("openrh.overlay", "OpenRH-openrh_overlay", "SoundsSeen"),
            ("../Loader", "loader", "disable"),
            ("..", "M", "Speed"),
            ("nope", "M", "Speed"),
        ] {
            assert!(
                set_setting(dir.path(), file, section, key, &CfgValue::Bool(true), false).is_err(),
                "{file}"
            );
        }
        assert!(set_setting(dir.path(), "military.pack", "M", "Speed", &speed, true).is_err());
    }

    #[test]
    fn picking_the_overlay_key_answers_the_overlays_question() {
        let dir = TempDir::new("overlay-key");
        let file = "UserData/OpenRH/openrh.overlay.cfg";
        let section = "OpenRH-openrh_overlay";
        for chosen in ["", "OverlayKeyChosen = false\n"] {
            let before = format!("[{section}]\nOverlayKey = \"Insert\"\n{chosen}TextSize = 1.0\n");
            put(&dir, file, before.as_bytes());
            let size = CfgValue::Float(1.5);
            set_setting(
                dir.path(),
                OVERLAY_MODULE,
                section,
                "TextSize",
                &size,
                false,
            )
            .unwrap();
            assert!(!text(&dir, file).contains("OverlayKeyChosen = true"));
            let key = CfgValue::Text("Insert".to_string());
            set_setting(
                dir.path(),
                OVERLAY_MODULE,
                section,
                OVERLAY_KEY,
                &key,
                false,
            )
            .unwrap();
            let after = text(&dir, file);
            assert_eq!(after.matches("OverlayKeyChosen").count(), 1);
            assert!(after.contains("OverlayKeyChosen = true"));
            assert!(after.contains("OverlayKey = \"Insert\"") && after.contains("TextSize = 1.5"));
        }
    }

    #[test]
    fn a_reset_moves_only_a_mods_settings_aside() {
        let dir = TempDir::new("reset");
        put(&dir, "UserData/Loader.cfg", b"[logs]\nmax_logs = 10\n");
        put(&dir, "UserData/OpenRH/a.b.cfg", b"[M]\nSpeed = 1.0\n");
        put(&dir, "UserData/OpenRH/openrh.overlay.cfg", b"[M]\n");
        for file in ["loader", "core", "openrh.overlay", "../Loader", "nope"] {
            assert!(reset_settings(dir.path(), file, false).is_err(), "{file}");
        }
        assert!(reset_settings(dir.path(), "a.b", true).is_err());
        for speed in ["1.0", "2.0"] {
            put(
                &dir,
                "UserData/OpenRH/a.b.cfg",
                format!("[M]\nSpeed = {speed}\n").as_bytes(),
            );
            reset_settings(dir.path(), "a.b", false).unwrap();
        }
        assert!(!dir.path().join("UserData/OpenRH/a.b.cfg").exists());
        assert_eq!(
            text(&dir, "UserData/OpenRH/a.b.cfg.before-reset"),
            "[M]\nSpeed = 2.0\n"
        );
        assert!(settings(dir.path()).iter().all(|file| file.id != "a.b"));
    }

    #[test]
    fn the_console_window_and_patches_work_before_the_first_start() {
        let dir = TempDir::new("first-start");
        set_console_window(dir.path(), false).unwrap();
        assert_eq!(
            text(&dir, "UserData/Loader.cfg"),
            "[console]\nhide_console = true\n"
        );
        assert!(!status(dir.path(), None, None, false).console_window);
        set_console_window(dir.path(), true).unwrap();
        assert!(status(dir.path(), None, None, false).console_window);

        set_patch_enabled(dir.path(), "a.b.One", false, false).unwrap();
        set_patch_enabled(dir.path(), "a.b.two", false, false).unwrap();
        set_patch_enabled(dir.path(), "A.B.one", false, false).unwrap();
        assert_eq!(disabled_patches(dir.path()), vec!["a.b.two", "A.B.one"]);
        set_patch_enabled(dir.path(), "a.b.two", true, false).unwrap();
        assert_eq!(disabled_patches(dir.path()), vec!["A.B.one"]);
        assert!(set_patch_enabled(dir.path(), "x\"]", false, false).is_err());
    }

    #[test]
    fn a_settings_file_that_cannot_be_read_is_never_overwritten() {
        let dir = TempDir::new("unreadable");
        put(&dir, "UserData/OpenRH.cfg", &[0xff, 0xfe, 0x00]);
        assert!(set_patch_enabled(dir.path(), "a.b", false, false).is_err());
        assert_eq!(
            fs::read(dir.path().join("UserData/OpenRH.cfg")).unwrap(),
            [0xff, 0xfe, 0x00]
        );
    }

    #[test]
    fn only_the_loaders_own_file_counts_as_rewritten() {
        assert!(is_loader_rewritten(
            "MelonLoader/Dependencies/Il2CppAssemblyGenerator/Config.cfg"
        ));
        assert!(!is_loader_rewritten("UserData/OpenRH.cfg"));
    }
}
