//! On-demand Windows Defender file scanning via `MpCmdRun.exe`.

use std::path::Path;
use std::process::Command;
use std::process::Stdio;

/// Standard Windows Defender CLI path on Windows 10/11.
pub const DEFENDER_EXE_PATH: &str = r"C:\Program Files\Windows Defender\MpCmdRun.exe";

/// Error returned when Windows Defender detects a threat (exit code 2).
pub const DEFENDER_THREAT_MESSAGE: &str =
    "Windows Defender flagged this file. It hasn't been installed.";

/// Non-blocking notice when Defender cannot run and the file installs without a shield.
pub const DEFENDER_UNAVAILABLE_NOTICE: &str =
    "Windows Defender couldn't scan this file. Installed without a shield.";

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
