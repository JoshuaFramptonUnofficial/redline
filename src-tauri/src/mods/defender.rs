//! On-demand Windows Defender file scanning via `MpCmdRun.exe`, and the folders a player can
//! exclude by hand (FIRST-BUILD-SPEC F14). Redline never adds an exclusion itself.

use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;

/// Standard Windows Defender CLI path on Windows 10/11.
pub const DEFENDER_EXE_PATH: &str = r"C:\Program Files\Windows Defender\MpCmdRun.exe";

/// Error returned when Windows Defender detects a threat.
pub const DEFENDER_THREAT_MESSAGE: &str =
    "Windows Defender flagged this file. It hasn't been installed.";

/// Defender's live protection took the file or refused access to it.
pub const DEFENDER_BLOCKED_MESSAGE: &str =
    "Windows Defender blocked this file. It hasn't been installed.";

/// The same for a Tool or overlay, which can be installed once its folder is excluded in Windows Security.
pub const DEFENDER_BLOCKED_ADDON_MESSAGE: &str = "Windows Defender blocked this file. It hasn't been installed. If you trust it, add an exclusion for its folder in Windows Security and try again.";

/// `ERROR_VIRUS_INFECTED` and `ERROR_VIRUS_DELETED`.
const ANTIVIRUS_OS_ERRORS: [i32; 2] = [225, 226];

pub fn is_antivirus_os_error(code: i32) -> bool {
    ANTIVIRUS_OS_ERRORS.contains(&code)
}

/// `blocked` when `reason` holds one of Windows's antivirus errors (Rust ends an I/O error's text
/// with "(os error N)"). What Redline put back after a failed overlay update is still told.
pub fn blocked_sentence(reason: &str, blocked: &str) -> Option<String> {
    let rest = ANTIVIRUS_OS_ERRORS
        .iter()
        .find_map(|code| reason.split_once(&format!("(os error {code})")))?
        .1;
    let put_back = rest.starts_with(" The version you had");
    Some(format!("{blocked}{}", if put_back { rest } else { "" }))
}

/// Said when Defender started but could not check the file, and the player has to decide.
pub const DEFENDER_SCAN_FAILED_MESSAGE: &str =
    "Windows Defender couldn't check this file. It hasn't been installed.";

/// Non-blocking notice when Defender cannot run and the file installs without a shield.
pub const DEFENDER_UNAVAILABLE_NOTICE: &str =
    "Windows Defender couldn't scan this file. Installed without a shield.";

/// Reason given when a scan is asked for on a system without Windows Defender.
pub const DEFENDER_NOT_ON_LINUX_REASON: &str = "Windows Defender is not available on this system.";

/// Result of running Windows Defender against a downloaded `.wotwmod` file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DefenderOutcome {
    Clean,
    ThreatDetected,
    /// Defender is there but did not finish the check: nobody knows whether the file is clean.
    ScanFailed(String),
    /// There is no Windows Defender on this system.
    Unavailable(String),
}

/// What "Scan a file…" (Settings) says about a file the player picked themselves.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "outcome"
)]
pub enum PickedFileScan {
    /// The player closed the picker.
    Cancelled,
    /// Defender found nothing known in the file. Never a promise of safety.
    Clean { file_name: String },
    /// Defender found something known. Nothing was removed, installed or changed.
    Threat { file_name: String },
    /// Defender could not run, so the file was not checked.
    Unavailable { file_name: String, reason: String },
}

/// Pure mapping of one scan's outcome to what the Settings row shows.
pub fn picked_file_scan(outcome: DefenderOutcome, file_name: String) -> PickedFileScan {
    match outcome {
        DefenderOutcome::Clean => PickedFileScan::Clean { file_name },
        DefenderOutcome::ThreatDetected => PickedFileScan::Threat { file_name },
        DefenderOutcome::ScanFailed(reason) | DefenderOutcome::Unavailable(reason) => {
            PickedFileScan::Unavailable { file_name, reason }
        }
    }
}

/// The error code of a scan that broke off, when `output` says so and names no threat.
///
/// `MpCmdRun.exe` ends with 2 both for a threat and for an "error in scanning" (its own help);
/// only its text tells them apart: `CmdTool: Failed with hr = 0x80070002. Check ...`. Anything
/// that is not clearly a broken scan counts as a threat.
fn broken_scan_code(output: &str) -> Option<String> {
    const MARK: &str = "failed with hr = ";
    let lower = output.replace('\0', "").to_ascii_lowercase();
    if lower.contains("threat") {
        return None;
    }
    let code: String = lower
        .split_once(MARK)?
        .1
        .chars()
        .take_while(char::is_ascii_alphanumeric)
        .collect();
    // ERROR_VIRUS_INFECTED and ERROR_VIRUS_DELETED: the file could not be read because it was
    // taken for a virus.
    let hex = code.strip_prefix("0x")?;
    (!hex.is_empty() && !["800700e1", "800700e2"].contains(&hex)).then_some(code)
}

/// Pure mapping from `MpCmdRun.exe`'s exit status and text to [`DefenderOutcome`].
pub fn interpret_scan(code: Option<i32>, output: &str) -> DefenderOutcome {
    match code {
        Some(0) => DefenderOutcome::Clean,
        Some(2) => match broken_scan_code(output) {
            Some(hr) => DefenderOutcome::ScanFailed(format!("Windows Defender error {hr}.")),
            None => DefenderOutcome::ThreatDetected,
        },
        Some(other) => {
            DefenderOutcome::ScanFailed(format!("Windows Defender returned exit code {other}."))
        }
        None => {
            DefenderOutcome::ScanFailed("Windows Defender did not report an exit code.".to_string())
        }
    }
}

/// Scans `file_path` with `MpCmdRun.exe -Scan -ScanType 3 -File <path> -DisableRemediation`.
///
/// Spawns with `CREATE_NO_WINDOW` on Windows so no console window flashes.
pub fn scan_file_with_defender(file_path: &Path) -> DefenderOutcome {
    // Linux has no Defender: the install carries on without a shield.
    if !cfg!(windows) {
        return DefenderOutcome::Unavailable(DEFENDER_NOT_ON_LINUX_REASON.to_string());
    }
    let exe = Path::new(DEFENDER_EXE_PATH);
    if !exe.is_file() {
        return DefenderOutcome::Unavailable(
            "Windows Defender scanner was not found on this PC.".to_string(),
        );
    }

    let mut command = Command::new(exe);
    command
        .arg("-Scan")
        .arg("-ScanType")
        .arg("3")
        .arg("-File")
        .arg(file_path)
        .arg("-DisableRemediation")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    match command.output() {
        Ok(done) => interpret_scan(
            done.status.code(),
            &format!(
                "{}\n{}",
                String::from_utf8_lossy(&done.stdout),
                String::from_utf8_lossy(&done.stderr)
            ),
        ),
        Err(error) => {
            DefenderOutcome::ScanFailed(format!("Could not run Windows Defender: {error}"))
        }
    }
}

/// Player's explicit choice in the Tool / Overlay Defender dialog (F14).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DefenderAction {
    /// "Scan & install": download, verify, then scan the archive with `MpCmdRun.exe`.
    #[serde(rename = "scan", alias = "scanAnyway")]
    ScanAnyway,
    /// "Install without scan": download and verify without running `MpCmdRun.exe`.
    #[serde(rename = "withoutScan", alias = "skipScan")]
    WithoutScan,
}

/// What the by-hand exception steps are about. The interface names only the kind and a catalogue
/// id; Rust derives the folders itself (F13).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DefenderExceptionTarget {
    /// The game's `Mods` folder and the folder mods are downloaded to. The same for every mod.
    Mod,
    /// `%LOCALAPPDATA%\Redline\Tools\<id>`.
    Tool { id: String },
    /// The saved `<GameFolder>` and `%LOCALAPPDATA%\Redline\Overlays\<id>`.
    Overlay { id: String },
}

/// The folders an exception for `targets` covers, each once: only where the files are downloaded,
/// unpacked, kept and used.
pub fn exclusion_folders(
    targets: &[DefenderExceptionTarget],
    data_dir: &Path,
    tools_root: &Path,
    overlays_root: &Path,
    game_folder: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    let mut folders: Vec<PathBuf> = Vec::new();
    for target in targets {
        let wanted = match target {
            DefenderExceptionTarget::Mod => vec![
                super::scanner::mods_dir_for(data_dir),
                super::installer::partial_downloads_dir(data_dir),
            ],
            DefenderExceptionTarget::Tool { id } => {
                vec![super::tools::tool_dir_for(tools_root, id)?]
            }
            DefenderExceptionTarget::Overlay { id } => vec![
                game_folder
                    .ok_or_else(|| "Set up your game folder first.".to_string())?
                    .to_path_buf(),
                super::overlays::overlay_dir_for(overlays_root, id)?,
            ],
        };
        for folder in wanted {
            if !folders.contains(&folder) {
                folders.push(folder);
            }
        }
    }
    Ok(folders)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_broken_scan_is_told_apart_from_a_threat() {
        // Real output for a file that could not be opened.
        let broken = "CmdTool: Failed with hr = 0x80070002. Check C:\\Temp\\MpCmdRun.log for more information\r\n";
        assert_eq!(
            interpret_scan(Some(2), broken),
            DefenderOutcome::ScanFailed("Windows Defender error 0x80070002.".to_string())
        );
        let threat = "Scanning C:\\x.zip found 1 threats.\r\n";
        for blocked in [
            threat.to_string(),
            // Nothing clear was said: never taken for a broken scan.
            String::new(),
            "Failed with hr = ".to_string(),
            // A threat was named before the scan broke off.
            format!("{threat}{broken}"),
            // Windows refused to open the file because it takes it for a virus.
            broken.replace("80070002", "800700E1"),
            broken.replace("80070002", "800700e2"),
        ] {
            assert_eq!(
                interpret_scan(Some(2), &blocked),
                DefenderOutcome::ThreatDetected,
                "{blocked}"
            );
        }
    }

    #[test]
    fn the_folders_for_an_exception_by_hand() {
        let folders = exclusion_folders(
            &[
                DefenderExceptionTarget::Mod,
                DefenderExceptionTarget::Overlay {
                    id: "crow.reshade".to_string(),
                },
                DefenderExceptionTarget::Mod,
            ],
            Path::new("data"),
            Path::new("tools"),
            Path::new("overlays"),
            Some(Path::new("game")),
        )
        .expect("folders");
        assert_eq!(
            folders,
            [
                Path::new("data").join("Mods"),
                Path::new("data").join("WotWMods").join("Downloads"),
                PathBuf::from("game"),
                Path::new("overlays").join("crow.reshade"),
            ]
        );
        let parsed: Vec<DefenderExceptionTarget> =
            serde_json::from_str(r#"[{"kind":"mod"},{"kind":"tool","id":"a"}]"#).expect("parse");
        assert_eq!(parsed[0], DefenderExceptionTarget::Mod);
    }

    #[test]
    fn defender_actions_parse_from_the_interface() {
        for (text, action) in [
            ("\"scan\"", DefenderAction::ScanAnyway),
            ("\"scanAnyway\"", DefenderAction::ScanAnyway),
            ("\"withoutScan\"", DefenderAction::WithoutScan),
            ("\"skipScan\"", DefenderAction::WithoutScan),
        ] {
            assert_eq!(
                serde_json::from_str::<DefenderAction>(text).expect("parse"),
                action
            );
        }
        assert!(serde_json::from_str::<DefenderAction>("\"exception\"").is_err());
        assert!(DEFENDER_BLOCKED_ADDON_MESSAGE.contains("Windows Security"));
    }
}
