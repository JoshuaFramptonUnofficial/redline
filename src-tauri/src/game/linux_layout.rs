//! Where the game, its Wine prefix and its data folder are on Linux (PLAN-16).
//!
//! The game runs through Proton (Steam) or Wine (Lutris, Bottles, Heroic). Redline finds the
//! Steam install, reads `libraryfolders.vdf`, and works out the Wine prefix with one rule: a
//! game path with a `drive_c` folder in it has the prefix before it, otherwise the prefix is
//! Steam's `steamapps/compatdata/5266200/pfx` beside the game's library. Every function takes
//! the home folder or a root as an argument, so the tests use fake trees; none of it reads the
//! environment or writes anything. The code compiles and its tests run on Windows too.

use std::fs;
use std::path::Component;
use std::path::Path;
use std::path::PathBuf;

use super::GAME_EXE_NAME;
use super::steam;
use super::steam::SteamManifestInfo;
use crate::mods::scanner::GAME_COMPANY_DIR;
use crate::mods::scanner::GAME_PRODUCT_DIR;
use crate::state::LauncherState;

/// Steam launch options that let `version.dll` (MelonLoader) and `dxgi.dll` (ReShade) load
/// under Wine. Redline shows it for copying and never edits Steam's `localconfig.vdf`.
pub const LAUNCH_OPTIONS: &str = r#"WINEDLLOVERRIDES="version=n,b;dxgi=n,b" %command%"#;

/// Steam's own folders under the home folder, most usual first: native, the two symlinks Steam
/// keeps, the Flatpak Steam and the Snap Steam.
const STEAM_ROOT_SUFFIXES: [&str; 5] = [
    ".local/share/Steam",
    ".steam/steam",
    ".steam/root",
    ".var/app/com.valvesoftware.Steam/.local/share/Steam",
    "snap/steam/common/.local/share/Steam",
];

/// Folder Wine keeps its fake `C:` drive in.
const DRIVE_C: &str = "drive_c";

/// Wine's user folders live in `drive_c/users`; this one is every user's shared folder.
const PUBLIC_USER: &str = "Public";

/// The account Proton always uses.
const PROTON_USER: &str = "steamuser";

/// Shown when the Wine prefix exists but the game has not made its data folder yet.
pub const GAME_NEVER_RUN_MESSAGE: &str =
    "Start the game once so it can make its data folder, then check again.";

/// Shown when no Wine prefix can be found for the game.
pub const NO_PREFIX_MESSAGE: &str =
    "Redline couldn't find the game's Wine prefix. Choose it in Settings.";

/// A game install found through Steam's own records.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundGame {
    /// `<library>/steamapps/common/<installdir>`, holding `War of the Worlds.exe`.
    pub folder: PathBuf,
    /// The Steam library folder that holds `steamapps`.
    pub library: PathBuf,
    /// What `appmanifest_5266200.acf` says (build and whether an update waits).
    pub info: SteamManifestInfo,
}

/// What a search for the game's data folder inside a Wine prefix found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DataDirLookup {
    /// The data folder exists: `<prefix>/drive_c/users/<name>/AppData/LocalLow/...`.
    Found { prefix: PathBuf, data_dir: PathBuf },
    /// A valid prefix, but the game has never run in it, so its data folder is missing.
    GameNeverRun { prefix: PathBuf },
    /// No usable prefix.
    NothingFound,
}

/// What looking for the game on this PC found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Detection {
    /// The game folder: the saved one, else one found through Steam.
    pub game_folder: Option<PathBuf>,
    pub lookup: DataDirLookup,
}

/// Steam's own folders that exist under `home`, resolved through symlinks and without repeats
/// (`~/.steam/steam` normally points at `~/.local/share/Steam`).
pub fn steam_roots(home: &Path) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for suffix in STEAM_ROOT_SUFFIXES {
        if let Ok(real) = fs::canonicalize(home.join(suffix))
            && real.is_dir()
            && !roots.contains(&real)
        {
            roots.push(real);
        }
    }
    roots
}

/// The Steam libraries one Steam root knows: the root itself, then every folder named in
/// `steamapps/libraryfolders.vdf` that exists and holds a `steamapps` folder. Without repeats.
pub fn library_paths(root: &Path) -> Vec<PathBuf> {
    let mut libraries = vec![fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf())];
    let vdf = root.join("steamapps").join("libraryfolders.vdf");
    for listed in steam::read_library_folders_file(&vdf) {
        if let Ok(real) = fs::canonicalize(&listed)
            && real.join("steamapps").is_dir()
            && !libraries.contains(&real)
        {
            libraries.push(real);
        }
    }
    libraries
}

/// A folder name that is exactly one plain path component (no separators, no `..`).
fn is_plain_folder_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    matches!(
        (parts.next(), parts.next()),
        (Some(Component::Normal(_)), None)
    )
}

/// Looks in each library for Steam's `appmanifest_5266200.acf` and the game folder it names;
/// the folder must hold `War of the Worlds.exe`. The first library that has the game wins.
pub fn find_game(libraries: &[PathBuf]) -> Option<FoundGame> {
    for library in libraries {
        let steamapps = library.join("steamapps");
        let Some(info) = steam::read_app_manifest_file(&steamapps.join(steam::MANIFEST_FILE_NAME))
        else {
            continue;
        };
        if !is_plain_folder_name(&info.install_dir) {
            continue;
        }
        let folder = steamapps.join("common").join(&info.install_dir);
        if folder.join(GAME_EXE_NAME).is_file() {
            return Some(FoundGame {
                folder,
                library: library.clone(),
                info,
            });
        }
    }
    None
}

/// Searches every Steam root under `home`, and every library each one lists, for the game.
pub fn find_game_under_home(home: &Path) -> Option<FoundGame> {
    steam_roots(home)
        .iter()
        .find_map(|root| find_game(&library_paths(root)))
}

fn is_drive_c(component: &Component<'_>) -> bool {
    matches!(component, Component::Normal(name) if name.to_str() == Some(DRIVE_C))
}

/// A Wine prefix has `drive_c` and `system.reg`.
fn is_wine_prefix(prefix: &Path) -> bool {
    prefix.join(DRIVE_C).is_dir() && prefix.join("system.reg").is_file()
}

/// The Wine prefix for a game folder. A path with a `drive_c` component (Bottles, Lutris,
/// Heroic, a Windows Steam in Wine) has the prefix before it; otherwise the folder must sit in
/// `<library>/steamapps/common/` and the prefix is `<library>/steamapps/compatdata/5266200/pfx`.
/// `None` when the prefix does not exist.
pub fn derive_prefix(game_folder: &Path) -> Option<PathBuf> {
    let prefix = if game_folder.components().any(|part| is_drive_c(&part)) {
        prefix_before_drive_c(game_folder)?
    } else {
        let common = game_folder.parent()?;
        if !common.file_name()?.to_str()?.eq_ignore_ascii_case("common") {
            return None;
        }
        let steamapps = common.parent()?;
        if !steamapps
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case("steamapps")
        {
            return None;
        }
        steamapps
            .join("compatdata")
            .join(steam::STEAM_APP_ID)
            .join("pfx")
    };
    is_wine_prefix(&prefix).then_some(prefix)
}

/// Finds `users/<name>/AppData/LocalLow/FlipSwitch Games/War of the Worlds` in a prefix.
///
/// Names are matched exactly (Linux is case-sensitive). `Public` is skipped; `steamuser` is
/// preferred, else the first other user (by name) whose folder exists.
pub fn find_data_dir(prefix: &Path) -> DataDirLookup {
    if !is_wine_prefix(prefix) {
        return DataDirLookup::NothingFound;
    }
    let users = prefix.join(DRIVE_C).join("users");
    let mut names: Vec<String> = fs::read_dir(&users)
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .filter_map(|entry| entry.file_name().into_string().ok())
                .filter(|name| name != PUBLIC_USER)
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    if let Some(position) = names.iter().position(|name| name == PROTON_USER) {
        let proton = names.remove(position);
        names.insert(0, proton);
    }
    for name in names {
        let data_dir = users
            .join(name)
            .join("AppData")
            .join("LocalLow")
            .join(GAME_COMPANY_DIR)
            .join(GAME_PRODUCT_DIR);
        if data_dir.is_dir() {
            return DataDirLookup::Found {
                prefix: prefix.to_path_buf(),
                data_dir,
            };
        }
    }
    DataDirLookup::GameNeverRun {
        prefix: prefix.to_path_buf(),
    }
}

/// Wine prefix and data folder for a game folder.
pub fn lookup_for_game_folder(game_folder: &Path) -> DataDirLookup {
    match derive_prefix(game_folder) {
        Some(prefix) => find_data_dir(&prefix),
        None => DataDirLookup::NothingFound,
    }
}

/// How Windows would write a data folder inside a prefix, for the player to recognise:
/// `C:\users\<name>\AppData\LocalLow\FlipSwitch Games\War of the Worlds`. `None` when the path
/// has no `drive_c` component.
pub fn windows_style_path(data_dir: &Path) -> Option<String> {
    let parts: Vec<Component<'_>> = data_dir.components().collect();
    let drive = parts.iter().rposition(is_drive_c)?;
    let mut shown = String::from("C:");
    for part in &parts[drive + 1..] {
        let Component::Normal(name) = part else {
            return None;
        };
        shown.push('\\');
        shown.push_str(&name.to_string_lossy());
    }
    Some(shown)
}

/// The part of a path before its `drive_c` folder: the Wine prefix a game or data folder is in.
pub fn prefix_before_drive_c(data_dir: &Path) -> Option<PathBuf> {
    if !data_dir.components().any(|part| is_drive_c(&part)) {
        return None;
    }
    let before: PathBuf = data_dir
        .components()
        .take_while(|part| !is_drive_c(part))
        .collect();
    (!before.as_os_str().is_empty()).then_some(before)
}

/// The Wine prefix behind a folder the player chose: the folder itself, its `pfx` folder (what
/// Steam's `compatdata/5266200` holds), or the part before a `drive_c` inside the path.
pub fn resolve_chosen_prefix(chosen: &Path) -> Option<PathBuf> {
    if is_wine_prefix(chosen) {
        return Some(chosen.to_path_buf());
    }
    let inner = chosen.join("pfx");
    if is_wine_prefix(&inner) {
        return Some(inner);
    }
    prefix_before_drive_c(chosen).filter(|prefix| is_wine_prefix(prefix))
}

/// Where the Wine-prefix picker starts: Steam's `compatdata` folder when there is one, else
/// the home folder.
pub fn prefix_picker_start_dir(home: &Path) -> PathBuf {
    for root in steam_roots(home) {
        let compatdata = root.join("steamapps").join("compatdata");
        if compatdata.is_dir() {
            return compatdata;
        }
    }
    home.to_path_buf()
}

/// Looks for the game: in `game_folder` when one is saved, else through Steam under `home`.
pub fn detect(home: &Path, game_folder: Option<&Path>) -> Detection {
    let folder = game_folder
        .map(Path::to_path_buf)
        .or_else(|| find_game_under_home(home).map(|found| found.folder));
    let lookup = folder
        .as_deref()
        .map_or(DataDirLookup::NothingFound, lookup_for_game_folder);
    Detection {
        game_folder: folder,
        lookup,
    }
}

/// Where the game-folder picker starts: the `steamapps/common` folder of the library that has
/// the game, else of the first Steam library, else the home folder.
pub fn picker_start_dir(home: &Path) -> PathBuf {
    if let Some(found) = find_game_under_home(home) {
        return found.library.join("steamapps").join("common");
    }
    for root in steam_roots(home) {
        let common = root.join("steamapps").join("common");
        if common.is_dir() {
            return common;
        }
    }
    home.to_path_buf()
}

/// The game's data folder for a saved state: the folder Redline remembers in `wine_data_dir`
/// while it still exists, else the one found from the saved game folder, else (nothing saved
/// yet) the one found through Steam under `home`.
pub fn resolve_data_dir(saved: &LauncherState, home: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(remembered) = saved.wine_data_dir.as_deref() {
        let remembered = PathBuf::from(remembered);
        if remembered.is_dir() {
            return Ok(remembered);
        }
    }
    let lookup = match saved.game_folder.as_deref() {
        Some(folder) => lookup_for_game_folder(Path::new(folder)),
        None => match home {
            Some(home) => detect(home, None).lookup,
            None => DataDirLookup::NothingFound,
        },
    };
    match lookup {
        DataDirLookup::Found { data_dir, .. } => Ok(data_dir),
        DataDirLookup::GameNeverRun { .. } => Err(GAME_NEVER_RUN_MESSAGE.to_string()),
        DataDirLookup::NothingFound => Err(NO_PREFIX_MESSAGE.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
            let path = std::env::temp_dir().join(format!("redline-linux-test-{label}-{pid}-{id}"));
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

    const INSTALL_DIR: &str = "The War of the Worlds Red Horizon";

    fn real(path: &Path) -> PathBuf {
        fs::canonicalize(path).expect("canonicalize")
    }

    /// A Steam root or library with `steamapps/`, the game's manifest and `common/<game>/`.
    fn make_game(library: &Path) -> PathBuf {
        let steamapps = library.join("steamapps");
        let game = steamapps.join("common").join(INSTALL_DIR);
        fs::create_dir_all(&game).expect("create game dir");
        fs::write(game.join(GAME_EXE_NAME), b"stub").expect("write exe");
        fs::write(
            steamapps.join(steam::MANIFEST_FILE_NAME),
            format!(
                "\"AppState\"\n{{\n\t\"appid\"\t\t\"5266200\"\n\t\"installdir\"\t\t\"{INSTALL_DIR}\"\n\t\"buildid\"\t\t\"27174492\"\n}}\n"
            ),
        )
        .expect("write manifest");
        game
    }

    /// A Wine prefix; `data_for` is the user whose data folder the game has made.
    fn make_prefix(prefix: &Path, users: &[&str], data_for: Option<&str>) {
        fs::create_dir_all(prefix.join(DRIVE_C).join("users")).expect("create drive_c");
        fs::write(prefix.join("system.reg"), b"WINE REGISTRY").expect("write system.reg");
        for user in users {
            fs::create_dir_all(prefix.join(DRIVE_C).join("users").join(user)).expect("user dir");
        }
        if let Some(user) = data_for {
            fs::create_dir_all(
                prefix
                    .join(DRIVE_C)
                    .join("users")
                    .join(user)
                    .join("AppData")
                    .join("LocalLow")
                    .join(GAME_COMPANY_DIR)
                    .join(GAME_PRODUCT_DIR),
            )
            .expect("create data dir");
        }
    }

    fn compat_prefix(library: &Path) -> PathBuf {
        library
            .join("steamapps")
            .join("compatdata")
            .join("5266200")
            .join("pfx")
    }

    #[test]
    fn launch_options_line_is_the_documented_one() {
        assert_eq!(
            LAUNCH_OPTIONS,
            "WINEDLLOVERRIDES=\"version=n,b;dxgi=n,b\" %command%"
        );
    }

    #[test]
    fn steam_roots_finds_native_and_flatpak_and_snap() {
        let home = TempDir::new("roots");
        let native = home.path().join(".local/share/Steam");
        let flatpak = home
            .path()
            .join(".var/app/com.valvesoftware.Steam/.local/share/Steam");
        let snap = home.path().join("snap/steam/common/.local/share/Steam");
        for dir in [&native, &flatpak, &snap] {
            fs::create_dir_all(dir).expect("create root");
        }

        assert_eq!(
            steam_roots(home.path()),
            vec![real(&native), real(&flatpak), real(&snap)]
        );
    }

    #[test]
    fn steam_roots_is_empty_without_steam() {
        let home = TempDir::new("no-steam");
        fs::create_dir_all(home.path().join(".config")).expect("create folder");
        assert!(steam_roots(home.path()).is_empty());
    }

    #[test]
    fn steam_roots_keeps_one_folder_even_when_it_is_a_file_or_missing() {
        let home = TempDir::new("roots-file");
        fs::create_dir_all(home.path().join(".steam")).expect("create .steam");
        fs::write(home.path().join(".steam/steam"), b"not a folder").expect("write file");
        assert!(steam_roots(home.path()).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn steam_roots_removes_the_symlinks_steam_keeps() {
        let home = TempDir::new("roots-links");
        let native = home.path().join(".local/share/Steam");
        fs::create_dir_all(&native).expect("create root");
        fs::create_dir_all(home.path().join(".steam")).expect("create .steam");
        std::os::unix::fs::symlink(&native, home.path().join(".steam/steam")).expect("link");
        std::os::unix::fs::symlink(&native, home.path().join(".steam/root")).expect("link");

        assert_eq!(steam_roots(home.path()), vec![real(&native)]);
    }

    #[test]
    fn library_paths_starts_with_the_root_and_adds_listed_libraries() {
        let home = TempDir::new("libs");
        let root = home.path().join("Steam");
        let second = home.path().join("games").join("SteamLibrary");
        fs::create_dir_all(root.join("steamapps")).expect("create root");
        fs::create_dir_all(second.join("steamapps")).expect("create second library");
        let gone = home.path().join("unplugged");
        fs::write(
            root.join("steamapps").join("libraryfolders.vdf"),
            format!(
                "\"libraryfolders\"\n{{\n\t\"0\"\n\t{{\n\t\t\"path\"\t\t\"{root}\"\n\t\t\"apps\"\n\t\t{{\n\t\t\t\"5266200\"\t\t\"1\"\n\t\t}}\n\t}}\n\t\"1\"\n\t{{\n\t\t\"path\"\t\t\"{second}\"\n\t}}\n\t\"2\"\n\t{{\n\t\t\"path\"\t\t\"{gone}\"\n\t}}\n}}\n",
                root = root.display().to_string().replace('\\', "\\\\"),
                second = second.display().to_string().replace('\\', "\\\\"),
                gone = gone.display().to_string().replace('\\', "\\\\"),
            ),
        )
        .expect("write libraryfolders.vdf");

        assert_eq!(library_paths(&root), vec![real(&root), real(&second)]);
    }

    #[test]
    fn library_paths_without_a_vdf_is_just_the_root() {
        let home = TempDir::new("libs-none");
        let root = home.path().join("Steam");
        fs::create_dir_all(root.join("steamapps")).expect("create root");
        assert_eq!(library_paths(&root), vec![real(&root)]);
    }

    #[test]
    fn library_paths_skips_windows_style_paths_that_do_not_exist_here() {
        let home = TempDir::new("libs-win");
        let root = home.path().join("Steam");
        fs::create_dir_all(root.join("steamapps")).expect("create root");
        fs::write(
            root.join("steamapps").join("libraryfolders.vdf"),
            "\"libraryfolders\"\n{\n\t\"0\"\n\t{\n\t\t\"path\"\t\t\"C:\\\\redline-no-such-library\\\\Steam (x86)\"\n\t\t\"apps\"\n\t\t{\n\t\t}\n\t}\n\t\"1\"\n\t{\n\t\t\"path\"\t\t\"D:\\\\Games\\\\Steam Library\"\n\t}\n}\n",
        )
        .expect("write libraryfolders.vdf");
        assert_eq!(library_paths(&root), vec![real(&root)]);
    }

    #[test]
    fn find_game_in_the_native_root() {
        let home = TempDir::new("find-native");
        let root = home.path().join(".local/share/Steam");
        let game = make_game(&root);

        let found = find_game(&library_paths(&root)).expect("game found");
        assert_eq!(
            found.folder,
            real(&root).join("steamapps/common").join(INSTALL_DIR)
        );
        assert_eq!(found.library, real(&root));
        assert_eq!(found.info.build_id, 27_174_492);
        assert!(game.join(GAME_EXE_NAME).is_file());
    }

    #[test]
    fn find_game_in_a_second_library() {
        let home = TempDir::new("find-second");
        let root = home.path().join(".local/share/Steam");
        let second = home.path().join("sdcard").join("SteamLibrary");
        fs::create_dir_all(root.join("steamapps")).expect("create root");
        make_game(&second);
        fs::write(
            root.join("steamapps").join("libraryfolders.vdf"),
            format!(
                "\"libraryfolders\"\n{{\n\t\"1\"\n\t{{\n\t\t\"path\"\t\t\"{}\"\n\t}}\n}}\n",
                second.display().to_string().replace('\\', "\\\\")
            ),
        )
        .expect("write libraryfolders.vdf");

        let found = find_game_under_home(home.path()).expect("game found in the second library");
        assert_eq!(found.library, real(&second));
        assert_eq!(
            found.folder,
            real(&second).join("steamapps/common").join(INSTALL_DIR)
        );
    }

    #[test]
    fn find_game_in_flatpak_steam() {
        let home = TempDir::new("find-flatpak");
        let root = home
            .path()
            .join(".var/app/com.valvesoftware.Steam/.local/share/Steam");
        make_game(&root);
        let found = find_game_under_home(home.path()).expect("game found");
        assert_eq!(found.library, real(&root));
    }

    #[test]
    fn find_game_needs_the_manifest_the_folder_and_the_exe() {
        let home = TempDir::new("find-missing");
        let root = home.path().join("Steam");
        let game = make_game(&root);
        let libraries = vec![real(&root)];

        fs::remove_file(game.join(GAME_EXE_NAME)).expect("remove exe");
        assert_eq!(find_game(&libraries), None);

        fs::write(game.join(GAME_EXE_NAME), b"stub").expect("write exe");
        assert!(find_game(&libraries).is_some());

        fs::remove_file(root.join("steamapps").join(steam::MANIFEST_FILE_NAME))
            .expect("remove manifest");
        assert_eq!(find_game(&libraries), None);
    }

    #[test]
    fn find_game_refuses_an_installdir_that_escapes_common() {
        let home = TempDir::new("find-escape");
        let root = home.path().join("Steam");
        make_game(&root);
        fs::write(
            root.join("steamapps").join(steam::MANIFEST_FILE_NAME),
            "\"AppState\"\n{\n\t\"appid\"\t\t\"5266200\"\n\t\"installdir\"\t\t\"../common/The War of the Worlds Red Horizon\"\n\t\"buildid\"\t\t\"1\"\n}\n",
        )
        .expect("write manifest");
        assert_eq!(find_game(&[real(&root)]), None);
    }

    #[test]
    fn derive_prefix_for_a_proton_install() {
        let home = TempDir::new("prefix-proton");
        let root = home.path().join(".local/share/Steam");
        let game = make_game(&root);
        let prefix = compat_prefix(&root);
        make_prefix(&prefix, &["steamuser"], None);

        assert_eq!(derive_prefix(&game), Some(prefix));
    }

    #[test]
    fn derive_prefix_for_a_game_in_a_second_library_uses_that_librarys_compatdata() {
        let home = TempDir::new("prefix-second");
        let root = home.path().join("Steam");
        let second = home.path().join("SteamLibrary");
        fs::create_dir_all(root.join("steamapps")).expect("create root");
        let game = make_game(&second);
        make_prefix(&compat_prefix(&root), &["steamuser"], None);
        assert_eq!(derive_prefix(&game), None);

        make_prefix(&compat_prefix(&second), &["steamuser"], None);
        assert_eq!(derive_prefix(&game), Some(compat_prefix(&second)));
    }

    #[test]
    fn derive_prefix_for_a_bottles_style_path() {
        let home = TempDir::new("prefix-bottles");
        let prefix = home.path().join("bottles").join("WotW");
        make_prefix(&prefix, &["steamuser"], None);
        let game = prefix
            .join(DRIVE_C)
            .join("Program Files (x86)")
            .join("Steam")
            .join("steamapps")
            .join("common")
            .join(INSTALL_DIR);
        fs::create_dir_all(&game).expect("create game dir");

        assert_eq!(derive_prefix(&game), Some(prefix));
    }

    #[test]
    fn derive_prefix_needs_drive_c_and_system_reg() {
        let home = TempDir::new("prefix-invalid");
        let prefix = home.path().join("prefix");
        let game = prefix.join(DRIVE_C).join("Games").join(INSTALL_DIR);
        fs::create_dir_all(&game).expect("create game dir");
        assert_eq!(derive_prefix(&game), None);

        fs::write(prefix.join("system.reg"), b"WINE REGISTRY").expect("write system.reg");
        assert_eq!(derive_prefix(&game), Some(prefix));
    }

    #[test]
    fn derive_prefix_is_none_without_a_prefix_or_a_steam_layout() {
        let home = TempDir::new("prefix-none");
        let root = home.path().join("Steam");
        let game = make_game(&root);
        assert_eq!(derive_prefix(&game), None);

        let loose = home.path().join("Games").join(INSTALL_DIR);
        fs::create_dir_all(&loose).expect("create loose folder");
        assert_eq!(derive_prefix(&loose), None);
        assert_eq!(derive_prefix(Path::new("")), None);
    }

    #[test]
    fn find_data_dir_found_prefers_steamuser_and_skips_public() {
        let home = TempDir::new("data-found");
        let prefix = home.path().join("pfx");
        make_prefix(
            &prefix,
            &["Public", "alice", "steamuser"],
            Some("steamuser"),
        );
        let alice_data = prefix
            .join("drive_c/users/alice/AppData/LocalLow")
            .join(GAME_COMPANY_DIR)
            .join(GAME_PRODUCT_DIR);
        fs::create_dir_all(&alice_data).expect("create alice data");
        fs::create_dir_all(
            prefix
                .join("drive_c/users/Public/AppData/LocalLow")
                .join(GAME_COMPANY_DIR)
                .join(GAME_PRODUCT_DIR),
        )
        .expect("create public data");

        let expected = prefix
            .join("drive_c/users/steamuser/AppData/LocalLow")
            .join(GAME_COMPANY_DIR)
            .join(GAME_PRODUCT_DIR);
        assert_eq!(
            find_data_dir(&prefix),
            DataDirLookup::Found {
                prefix: prefix.clone(),
                data_dir: expected
            }
        );
    }

    #[test]
    fn find_data_dir_uses_another_user_when_there_is_no_steamuser() {
        let home = TempDir::new("data-other-user");
        let prefix = home.path().join("pfx");
        make_prefix(&prefix, &["Public", "zed", "alice"], Some("zed"));
        match find_data_dir(&prefix) {
            DataDirLookup::Found { data_dir, .. } => {
                assert!(data_dir.starts_with(prefix.join("drive_c/users/zed")));
            }
            other => panic!("expected the data folder, got {other:?}"),
        }
    }

    #[test]
    fn find_data_dir_is_not_fooled_by_public_alone() {
        let home = TempDir::new("data-public-only");
        let prefix = home.path().join("pfx");
        make_prefix(&prefix, &["Public"], Some("Public"));
        assert_eq!(
            find_data_dir(&prefix),
            DataDirLookup::GameNeverRun {
                prefix: prefix.clone()
            }
        );
    }

    #[test]
    fn find_data_dir_reports_a_prefix_where_the_game_never_ran() {
        let home = TempDir::new("data-never-run");
        let prefix = home.path().join("pfx");
        make_prefix(&prefix, &["steamuser"], None);
        assert_eq!(
            find_data_dir(&prefix),
            DataDirLookup::GameNeverRun {
                prefix: prefix.clone()
            }
        );
    }

    #[test]
    fn find_data_dir_matches_names_exactly() {
        let home = TempDir::new("data-case");
        let prefix = home.path().join("pfx");
        make_prefix(&prefix, &["steamuser"], None);
        let wrong_case = prefix
            .join("drive_c/users/steamuser/AppData/LocalLow/flipswitch games/war of the worlds");
        fs::create_dir_all(&wrong_case).expect("create wrong-case folder");
        // On a case-insensitive disk (Windows, macOS) this is the same folder, so only a
        // case-sensitive one can show the difference.
        if !prefix
            .join("drive_c/users/steamuser/AppData/LocalLow")
            .join(GAME_COMPANY_DIR)
            .exists()
        {
            assert!(matches!(
                find_data_dir(&prefix),
                DataDirLookup::GameNeverRun { .. }
            ));
        }
    }

    #[test]
    fn find_data_dir_is_nothing_for_a_folder_that_is_not_a_prefix() {
        let home = TempDir::new("data-nothing");
        assert_eq!(find_data_dir(home.path()), DataDirLookup::NothingFound);
        assert_eq!(
            find_data_dir(&home.path().join("missing")),
            DataDirLookup::NothingFound
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_compatdata_still_finds_the_data_folder() {
        let home = TempDir::new("data-symlink");
        let root = home.path().join(".local/share/Steam");
        let game = make_game(&root);
        let card = home.path().join("sdcard/compatdata");
        make_prefix(&card.join("5266200/pfx"), &["steamuser"], Some("steamuser"));
        fs::create_dir_all(root.join("steamapps")).expect("create steamapps");
        std::os::unix::fs::symlink(&card, root.join("steamapps/compatdata")).expect("link");

        match lookup_for_game_folder(&game) {
            DataDirLookup::Found { data_dir, .. } => {
                assert!(data_dir.is_dir());
                assert!(data_dir.starts_with(root.join("steamapps/compatdata")));
            }
            other => panic!("expected the data folder, got {other:?}"),
        }
    }

    #[test]
    fn windows_style_path_names_the_data_folder_as_windows_does() {
        let data_dir = Path::new("/home/a/pfx/drive_c/users/steamuser/AppData/LocalLow")
            .join(GAME_COMPANY_DIR)
            .join(GAME_PRODUCT_DIR);
        assert_eq!(
            windows_style_path(&data_dir).as_deref(),
            Some(r"C:\users\steamuser\AppData\LocalLow\FlipSwitch Games\War of the Worlds")
        );
        assert_eq!(windows_style_path(Path::new("/home/a/elsewhere")), None);
    }

    #[test]
    fn windows_style_path_of_a_found_folder() {
        let home = TempDir::new("windows-style");
        let prefix = home.path().join("pfx");
        make_prefix(&prefix, &["steamuser"], Some("steamuser"));
        let DataDirLookup::Found { data_dir, .. } = find_data_dir(&prefix) else {
            panic!("expected the data folder");
        };
        assert_eq!(
            windows_style_path(&data_dir).as_deref(),
            Some(r"C:\users\steamuser\AppData\LocalLow\FlipSwitch Games\War of the Worlds")
        );
    }

    #[test]
    fn detect_with_a_saved_folder_ignores_steam_and_reports_each_state() {
        let home = TempDir::new("detect");
        let root = home.path().join(".local/share/Steam");
        let game = make_game(&root);

        let nothing = detect(home.path(), Some(&game));
        assert_eq!(nothing.game_folder.as_deref(), Some(game.as_path()));
        assert_eq!(nothing.lookup, DataDirLookup::NothingFound);

        let prefix = compat_prefix(&root);
        make_prefix(&prefix, &["steamuser"], None);
        assert_eq!(
            detect(home.path(), Some(&game)).lookup,
            DataDirLookup::GameNeverRun {
                prefix: prefix.clone()
            }
        );

        make_prefix(&prefix, &["steamuser"], Some("steamuser"));
        assert!(matches!(
            detect(home.path(), Some(&game)).lookup,
            DataDirLookup::Found { .. }
        ));
    }

    #[test]
    fn detect_without_a_saved_folder_searches_steam() {
        let home = TempDir::new("detect-search");
        assert_eq!(detect(home.path(), None).game_folder, None);

        let root = home.path().join(".local/share/Steam");
        make_game(&root);
        make_prefix(
            &compat_prefix(&real(&root)),
            &["steamuser"],
            Some("steamuser"),
        );
        let detection = detect(home.path(), None);
        assert_eq!(
            detection.game_folder,
            Some(real(&root).join("steamapps/common").join(INSTALL_DIR))
        );
        assert!(matches!(detection.lookup, DataDirLookup::Found { .. }));
    }

    #[test]
    fn picker_starts_at_the_games_common_folder_then_steams_then_home() {
        let home = TempDir::new("picker");
        assert_eq!(picker_start_dir(home.path()), home.path().to_path_buf());

        let root = home.path().join(".local/share/Steam");
        fs::create_dir_all(root.join("steamapps/common")).expect("create common");
        assert_eq!(
            picker_start_dir(home.path()),
            real(&root).join("steamapps").join("common")
        );

        let second = home.path().join("SteamLibrary");
        make_game(&second);
        fs::write(
            root.join("steamapps").join("libraryfolders.vdf"),
            format!(
                "\"libraryfolders\"\n{{\n\t\"1\"\n\t{{\n\t\t\"path\"\t\t\"{}\"\n\t}}\n}}\n",
                second.display().to_string().replace('\\', "\\\\")
            ),
        )
        .expect("write libraryfolders.vdf");
        assert_eq!(
            picker_start_dir(home.path()),
            real(&second).join("steamapps").join("common")
        );
    }

    #[test]
    fn resolve_data_dir_prefers_the_remembered_folder_while_it_exists() {
        let home = TempDir::new("resolve-remembered");
        let remembered = home.path().join("elsewhere/drive_c/users/me/LocalLow/x");
        fs::create_dir_all(&remembered).expect("create remembered folder");
        let saved = LauncherState {
            wine_data_dir: Some(remembered.to_string_lossy().into_owned()),
            ..LauncherState::default()
        };
        assert_eq!(resolve_data_dir(&saved, None), Ok(remembered.clone()));

        fs::remove_dir_all(&remembered).expect("remove folder");
        assert_eq!(
            resolve_data_dir(&saved, None),
            Err(NO_PREFIX_MESSAGE.to_string())
        );
    }

    #[test]
    fn resolve_data_dir_works_from_the_saved_game_folder() {
        let home = TempDir::new("resolve-game");
        let root = home.path().join(".local/share/Steam");
        let game = make_game(&root);
        let saved = LauncherState {
            game_folder: Some(game.to_string_lossy().into_owned()),
            ..LauncherState::default()
        };
        assert_eq!(
            resolve_data_dir(&saved, Some(home.path())),
            Err(NO_PREFIX_MESSAGE.to_string())
        );

        let prefix = compat_prefix(&root);
        make_prefix(&prefix, &["steamuser"], None);
        assert_eq!(
            resolve_data_dir(&saved, Some(home.path())),
            Err(GAME_NEVER_RUN_MESSAGE.to_string())
        );

        make_prefix(&prefix, &["steamuser"], Some("steamuser"));
        let data_dir = resolve_data_dir(&saved, Some(home.path())).expect("data folder");
        assert!(data_dir.ends_with(Path::new(GAME_COMPANY_DIR).join(GAME_PRODUCT_DIR)));
    }

    #[test]
    fn resolve_data_dir_without_anything_saved_searches_steam() {
        let home = TempDir::new("resolve-search");
        let saved = LauncherState::default();
        assert_eq!(
            resolve_data_dir(&saved, Some(home.path())),
            Err(NO_PREFIX_MESSAGE.to_string())
        );
        assert_eq!(
            resolve_data_dir(&saved, None),
            Err(NO_PREFIX_MESSAGE.to_string())
        );

        let root = home.path().join(".local/share/Steam");
        make_game(&root);
        make_prefix(
            &compat_prefix(&real(&root)),
            &["steamuser"],
            Some("steamuser"),
        );
        assert!(resolve_data_dir(&saved, Some(home.path())).is_ok());
    }

    #[test]
    fn resolve_chosen_prefix_accepts_the_prefix_its_pfx_or_a_path_inside() {
        let home = TempDir::new("chosen");
        let compat = home.path().join("compatdata/5266200");
        let prefix = compat.join("pfx");
        make_prefix(&prefix, &["steamuser"], None);

        assert_eq!(resolve_chosen_prefix(&prefix), Some(prefix.clone()));
        assert_eq!(resolve_chosen_prefix(&compat), Some(prefix.clone()));
        assert_eq!(
            resolve_chosen_prefix(&prefix.join("drive_c/users/steamuser")),
            Some(prefix.clone())
        );
        assert_eq!(resolve_chosen_prefix(home.path()), None);
        assert_eq!(resolve_chosen_prefix(&home.path().join("missing")), None);
    }

    #[test]
    fn prefix_picker_starts_at_compatdata_then_home() {
        let home = TempDir::new("prefix-picker");
        assert_eq!(
            prefix_picker_start_dir(home.path()),
            home.path().to_path_buf()
        );

        let root = home.path().join(".local/share/Steam");
        fs::create_dir_all(root.join("steamapps/compatdata")).expect("create compatdata");
        assert_eq!(
            prefix_picker_start_dir(home.path()),
            real(&root).join("steamapps").join("compatdata")
        );
    }
}
