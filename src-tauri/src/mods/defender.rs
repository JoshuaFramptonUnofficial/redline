//! On-demand Windows Defender file scanning via `MpCmdRun.exe` and
//! UAC-elevated folder exclusion helper (`Add-MpPreference`, FIRST-BUILD-SPEC F14).

use std::path::Path;
use std::path::PathBuf;
use std::process::Command;
use std::process::Stdio;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;

/// Standard Windows Defender CLI path on Windows 10/11.
pub const DEFENDER_EXE_PATH: &str = r"C:\Program Files\Windows Defender\MpCmdRun.exe";

/// Error returned when Windows Defender detects a threat (exit code 2).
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
        DefenderOutcome::Unavailable(reason) => PickedFileScan::Unavailable { file_name, reason },
    }
}

/// Pure mapping from `MpCmdRun.exe` exit status to [`DefenderOutcome`].
pub fn interpret_exit_code(code: Option<i32>) -> DefenderOutcome {
    match code {
        Some(0) => DefenderOutcome::Clean,
        Some(2) => DefenderOutcome::ThreatDetected,
        Some(other) => {
            DefenderOutcome::Unavailable(format!("Windows Defender returned exit code {other}."))
        }
        None => DefenderOutcome::Unavailable(
            "Windows Defender did not report an exit code.".to_string(),
        ),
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
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    match command.status() {
        Ok(status) => interpret_exit_code(status.code()),
        Err(error) => {
            DefenderOutcome::Unavailable(format!("Could not run Windows Defender: {error}"))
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
    /// "Install without scan": download and verify without running `MpCmdRun.exe` or PowerShell.
    #[serde(rename = "withoutScan", alias = "skipScan")]
    WithoutScan,
    /// Legacy "Add exception": elevated Defender exclusion, no `MpCmdRun.exe` scan.
    #[serde(rename = "exception", alias = "addException")]
    AddException,
}

/// What an "Add exception" request is about. The interface names only the kind and a catalogue
/// id; Rust derives the folders itself (F13).
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DefenderExceptionTarget {
    /// `%LOCALAPPDATA%\Redline\Tools\<id>`.
    Tool { id: String },
    /// The saved `<GameFolder>` and `%LOCALAPPDATA%\Redline\Overlays\<id>`.
    Overlay { id: String },
}

/// The folders an exception for `targets` covers, each once: only where the files are downloaded,
/// unpacked, kept and used.
pub fn exclusion_folders(
    targets: &[DefenderExceptionTarget],
    tools_root: &Path,
    overlays_root: &Path,
    game_folder: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    let mut folders: Vec<PathBuf> = Vec::new();
    for target in targets {
        let wanted = match target {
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

/// Outcome of requesting an elevated Windows Defender exclusion via UAC (F14).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(
    tag = "outcome",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DefenderExclusionResult {
    Added,
    /// The player declined Windows's UAC prompt: no exclusion was added.
    #[serde(rename = "uacCancelled")]
    Cancelled,
    Failed {
        reason: String,
        /// The folders, for the by-hand steps the interface shows. Only ever shown, never taken.
        folders: Vec<String>,
    },
}

/// What the elevated script answers through its exit code: the window is hidden and runs as
/// another process, so its error text never reaches Redline.
const EXIT_NO_DEFENDER: u32 = 11;
const EXIT_DEFENDER_OFF: u32 = 12;
const EXIT_BLOCKED: u32 = 13;
const EXIT_NOT_KEPT: u32 = 14;

/// Why Windows did not add the exclusion, in words for the player.
#[cfg(any(windows, test))]
fn exclusion_failure_reason(exit_code: u32) -> String {
    match exit_code {
        EXIT_NO_DEFENDER => "This Windows has no Windows Defender to add it to.".to_string(),
        EXIT_DEFENDER_OFF => {
            "Windows Defender is off, usually because another antivirus program runs. Add the \
             exception in that program."
                .to_string()
        }
        EXIT_BLOCKED => "Windows blocked it. A security setting on this PC doesn't let programs \
             add exceptions."
            .to_string(),
        EXIT_NOT_KEPT => "Windows took it but didn't keep it. A security setting on this PC may \
             remove exceptions."
            .to_string(),
        code => format!("Windows Defender refused it (code {code})."),
    }
}

/// Validates one folder and returns it as a single-quoted PowerShell literal (`'` doubled).
fn quoted_folder(target_dir: &Path) -> Result<String, String> {
    let raw = target_dir
        .to_str()
        .ok_or_else(|| "Exclusion folder path is not valid UTF-8.".to_string())?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Exclusion folder path cannot be empty.".to_string());
    }
    if !target_dir.is_absolute() {
        return Err("Exclusion folder path must be absolute.".to_string());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("Exclusion folder path contains invalid control characters.".to_string());
    }
    Ok(format!("'{}'", trimmed.replace('\'', "''")))
}

/// Validates `target_dirs` and returns the UTF-16LE Base64-encoded PowerShell
/// `-EncodedCommand` payload for `Add-MpPreference -ExclusionPath`.
///
/// Using single-quoted PowerShell literals inside `-EncodedCommand` eliminates shell
/// metacharacter and quoting injection.
pub fn encode_add_exclusion_command(target_dirs: &[PathBuf]) -> Result<String, String> {
    if target_dirs.is_empty() {
        return Err("No folder to exclude.".to_string());
    }
    let quoted = target_dirs
        .iter()
        .map(|dir| quoted_folder(dir))
        .collect::<Result<Vec<_>, _>>()?
        .join(", ");
    // It looks afterwards whether Windows kept the exclusions; when it can't look, they were added.
    let script = format!(
        "$paths = @({quoted})
try {{ Add-MpPreference -ExclusionPath $paths -ErrorAction Stop }}
catch {{
  $id = [string]$_.FullyQualifiedErrorId
  if ($id -like 'CommandNotFoundException*' -or $id -like 'CouldNotAutoLoadModule*') {{ exit {EXIT_NO_DEFENDER} }}
  if ($id -match '0x800106ba|0x800106b5|0x80070422|0x800706ba') {{ exit {EXIT_DEFENDER_OFF} }}
  if ($id -match '0x800704ec|0x80070005|0xc0000022') {{ exit {EXIT_BLOCKED} }}
  exit 10
}}
try {{ $kept = @((Get-MpPreference -ErrorAction Stop).ExclusionPath) }} catch {{ exit 0 }}
$kept = @($kept | Where-Object {{ $_ }} | ForEach-Object {{ $_.TrimEnd('\\') }})
foreach ($path in $paths) {{ if ($kept -notcontains $path.TrimEnd('\\')) {{ exit {EXIT_NOT_KEPT} }} }}
exit 0"
    );
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    Ok(BASE64_STANDARD.encode(utf16le))
}

/// Launches elevated PowerShell via Windows UAC (`ShellExecuteExW` with verb
/// `"runas"`) to add `target_dirs` to Windows Defender's exclusion list, with one prompt.
///
/// Never silently bypasses Defender: if the player cancels UAC (`ERROR_CANCELLED`),
/// returns [`DefenderExclusionResult::Cancelled`].
pub fn add_defender_exclusion(target_dirs: &[PathBuf]) -> DefenderExclusionResult {
    let failed = |reason: String| DefenderExclusionResult::Failed {
        reason,
        folders: target_dirs
            .iter()
            .map(|dir| dir.display().to_string())
            .collect(),
    };
    let encoded = match encode_add_exclusion_command(target_dirs) {
        Ok(encoded) => encoded,
        Err(reason) => return failed(reason),
    };

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt as _;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::Foundation::ERROR_CANCELLED;
        use windows_sys::Win32::Foundation::GetLastError;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::System::Threading::GetExitCodeProcess;
        use windows_sys::Win32::System::Threading::INFINITE;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        use windows_sys::Win32::UI::Shell::SEE_MASK_NOCLOSEPROCESS;
        use windows_sys::Win32::UI::Shell::SHELLEXECUTEINFOW;
        use windows_sys::Win32::UI::Shell::ShellExecuteExW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

        struct HandleGuard(HANDLE);
        impl Drop for HandleGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        CloseHandle(self.0);
                    }
                }
            }
        }

        fn to_wide_null(text: &str) -> Vec<u16> {
            OsStr::new(text)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect()
        }

        let verb = to_wide_null("runas");
        let file = to_wide_null("powershell.exe");
        let params_text =
            format!("-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand {encoded}");
        let params = to_wide_null(&params_text);

        let mut sei: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        sei.fMask = SEE_MASK_NOCLOSEPROCESS;
        sei.lpVerb = verb.as_ptr();
        sei.lpFile = file.as_ptr();
        sei.lpParameters = params.as_ptr();
        sei.nShow = SW_HIDE;

        let launched = unsafe { ShellExecuteExW(&mut sei) };
        if launched == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_CANCELLED {
                return DefenderExclusionResult::Cancelled;
            }
            return failed(format!(
                "Could not request administrator permission (error {err})."
            ));
        }

        if sei.hProcess.is_null() {
            return failed("Windows didn't say whether it was added.".to_string());
        }
        let _guard = HandleGuard(sei.hProcess);

        unsafe {
            WaitForSingleObject(sei.hProcess, INFINITE);
        }

        let mut exit_code: u32 = 1;
        let got_code = unsafe { GetExitCodeProcess(sei.hProcess, &mut exit_code) };
        if got_code != 0 && exit_code == 0 {
            DefenderExclusionResult::Added
        } else {
            failed(exclusion_failure_reason(exit_code))
        }
    }

    #[cfg(not(windows))]
    {
        let _ = encoded;
        failed("Windows Defender exclusions are only supported on Windows.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_utf16le_base64(encoded: &str) -> String {
        let bytes = BASE64_STANDARD.decode(encoded).expect("valid base64");
        assert_eq!(bytes.len() % 2, 0);
        let units: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|pair| u16::from_le_bytes(*pair))
            .collect();
        String::from_utf16(&units).expect("valid utf16")
    }

    #[test]
    fn encode_add_exclusion_command_escapes_single_quotes_and_encodes_utf16le() {
        let path = if cfg!(windows) {
            PathBuf::from(r"C:\Users\O'Connor\AppData\Local\Redline\Tools\my.tool")
        } else {
            PathBuf::from("/tmp/O'Connor/Redline/Tools/my.tool")
        };
        let encoded = encode_add_exclusion_command(&[path, std::env::temp_dir()])
            .expect("encode valid paths");
        let decoded = decode_utf16le_base64(&encoded);
        assert!(decoded.starts_with("$paths = @('"));
        assert!(decoded.contains("Add-MpPreference -ExclusionPath $paths -ErrorAction Stop"));
        assert!(decoded.contains("O''Connor"));
        assert!(decoded.contains("', '"));
        assert!(encode_add_exclusion_command(&[]).is_err());
    }

    #[test]
    fn encode_add_exclusion_command_rejects_relative_and_control_char_paths() {
        assert!(encode_add_exclusion_command(&["relative/folder".into()]).is_err());
        let bad = if cfg!(windows) {
            PathBuf::from("C:\\Games\\Bad\nPath")
        } else {
            PathBuf::from("/tmp/Bad\nPath")
        };
        assert!(encode_add_exclusion_command(&[std::env::temp_dir(), bad]).is_err());
    }

    #[test]
    fn defender_action_and_exclusion_result_serialize_camel_case() {
        let parsed: DefenderAction =
            serde_json::from_str("\"addException\"").expect("parse addException");
        assert_eq!(parsed, DefenderAction::AddException);
        let parsed2: DefenderAction =
            serde_json::from_str("\"scanAnyway\"").expect("parse scanAnyway");
        assert_eq!(parsed2, DefenderAction::ScanAnyway);

        let val = serde_json::to_value(DefenderExclusionResult::Failed {
            reason: "nope".to_string(),
            folders: vec!["C:\\Games".to_string()],
        })
        .expect("serialize exclusion");
        assert_eq!(val["outcome"], "failed");
        assert_eq!(val["reason"], "nope");
        assert_eq!(val["folders"][0], "C:\\Games");
        assert!(exclusion_failure_reason(EXIT_DEFENDER_OFF).contains("another antivirus"));
        assert!(exclusion_failure_reason(10).contains("code 10"));

        // The interface sends "scan" / "withoutScan"; older names still parse.
        assert_eq!(
            serde_json::from_str::<DefenderAction>("\"scan\"").expect("scan"),
            DefenderAction::ScanAnyway
        );
        assert_eq!(
            serde_json::from_str::<DefenderAction>("\"withoutScan\"").expect("withoutScan"),
            DefenderAction::WithoutScan
        );
        assert_eq!(
            serde_json::from_str::<DefenderAction>("\"skipScan\"").expect("skipScan"),
            DefenderAction::WithoutScan
        );
        assert_eq!(
            serde_json::to_value(DefenderAction::WithoutScan).expect("serialize withoutScan"),
            "withoutScan"
        );
        assert_eq!(
            serde_json::from_str::<DefenderAction>("\"exception\"").expect("exception"),
            DefenderAction::AddException
        );
        assert_eq!(
            serde_json::to_value(DefenderAction::AddException).expect("serialize action"),
            "exception"
        );
        assert!(!DEFENDER_BLOCKED_ADDON_MESSAGE.contains("Add exception"));
        assert!(DEFENDER_BLOCKED_ADDON_MESSAGE.contains("Windows Security"));
    }

    #[test]
    fn uac_cancelled_is_a_distinct_recognisable_outcome() {
        let added = serde_json::to_value(DefenderExclusionResult::Added).expect("added");
        assert_eq!(added["outcome"], "added");
        let cancelled = serde_json::to_value(DefenderExclusionResult::Cancelled).expect("cancel");
        assert_eq!(cancelled["outcome"], "uacCancelled");
        assert_ne!(
            DefenderExclusionResult::Cancelled,
            DefenderExclusionResult::Added
        );
    }

    #[test]
    fn exception_target_parses_tool_and_overlay_kinds_only() {
        let tool: DefenderExceptionTarget =
            serde_json::from_str(r#"{"kind":"tool","id":"crow.helper"}"#).expect("tool target");
        assert_eq!(
            tool,
            DefenderExceptionTarget::Tool {
                id: "crow.helper".to_string()
            }
        );
        let overlay: DefenderExceptionTarget =
            serde_json::from_str(r#"{"kind":"overlay","id":"crow.reshade"}"#)
                .expect("overlay target");
        assert_eq!(
            overlay,
            DefenderExceptionTarget::Overlay {
                id: "crow.reshade".to_string()
            }
        );
        // A path is never accepted from the interface.
        assert!(
            serde_json::from_str::<DefenderExceptionTarget>(r#"{"kind":"path","path":"C:/x"}"#)
                .is_err()
        );
    }

    #[test]
    fn exclusion_folders_are_only_the_ones_the_files_go_through_and_each_once() {
        let tools = Path::new("/data/Tools");
        let overlays = Path::new("/data/Overlays");
        let game = Path::new("/games/Red Horizon");
        let tool = |id: &str| DefenderExceptionTarget::Tool { id: id.to_string() };
        let overlay = |id: &str| DefenderExceptionTarget::Overlay { id: id.to_string() };

        assert_eq!(
            exclusion_folders(&[tool("crow.helper")], tools, overlays, None),
            Ok(vec![tools.join("crow.helper")])
        );
        assert_eq!(
            exclusion_folders(
                &[
                    overlay("crow.reshade"),
                    overlay("crow.view"),
                    tool("crow.helper")
                ],
                tools,
                overlays,
                Some(game)
            ),
            Ok(vec![
                game.to_path_buf(),
                overlays.join("crow.reshade"),
                overlays.join("crow.view"),
                tools.join("crow.helper"),
            ])
        );
        // No game folder, or an id that would widen the exception, is refused.
        assert!(exclusion_folders(&[overlay("crow.reshade")], tools, overlays, None).is_err());
        for id in ["", ".", "..", "../x", "a/b", "_kept"] {
            assert!(exclusion_folders(&[overlay(id)], tools, overlays, Some(game)).is_err());
        }
        assert!(exclusion_folders(&[tool("..")], tools, overlays, None).is_err());
    }

    #[test]
    fn antivirus_errors_become_the_blocked_sentence_and_keep_what_was_put_back() {
        let error = std::io::Error::from_raw_os_error(225);
        assert_eq!(
            blocked_sentence(&format!("Could not write file: {error}"), "Blocked."),
            Some("Blocked.".to_string())
        );
        assert_eq!(
            blocked_sentence(
                &format!("Could not copy: {error} The version you had is switched on again."),
                "Blocked."
            ),
            Some("Blocked. The version you had is switched on again.".to_string())
        );
        let other = std::io::Error::from_raw_os_error(5);
        assert_eq!(
            blocked_sentence(&format!("Could not write: {other}"), "Blocked."),
            None
        );
    }
}
