//! Win32 Toolhelp32 detection and graceful `WM_CLOSE` shutdown for
//! `War of the Worlds.exe`. On Linux the game is found by reading `/proc/*/cmdline` and is
//! never signalled: the player closes it.
//!
//! Never spawns a shell or child process for detection, and never force-kills
//! the game.

use std::time::Duration;

use super::CloseGameResult;

/// Player-facing message when the game does not exit within the graceful timeout.
pub const STILL_RUNNING_REASON: &str =
    "The game didn't close on its own. Save and close it, then try again.";

/// Returns `true` when at least one `War of the Worlds.exe` process is running.
pub fn is_game_running() -> bool {
    !find_game_pids().is_empty()
}

/// Asks `War of the Worlds.exe` to close cleanly via `WM_CLOSE` and polls up to
/// `timeout` for it to exit. Never terminates the process forcefully.
pub fn close_game_gracefully(timeout: Duration) -> CloseGameResult {
    let pids = find_game_pids();
    if pids.is_empty() {
        return CloseGameResult::NotRunning;
    }

    // On Linux the player closes the game: Redline sends no signal to a Wine process.
    if !cfg!(windows) {
        return CloseGameResult::StillRunning {
            reason: STILL_RUNNING_REASON.to_string(),
        };
    }

    post_wm_close_to_pids(&pids);

    let poll_interval = Duration::from_millis(200);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if find_game_pids().is_empty() {
            return CloseGameResult::Closed;
        }
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let remaining = deadline.saturating_duration_since(now);
        std::thread::sleep(poll_interval.min(remaining));
    }

    if find_game_pids().is_empty() {
        CloseGameResult::Closed
    } else {
        CloseGameResult::StillRunning {
            reason: STILL_RUNNING_REASON.to_string(),
        }
    }
}

/// Whether a process with this exe name runs, whatever its folder.
#[cfg(windows)]
pub fn is_process_running(exe_name: &str) -> bool {
    !find_pids(exe_name).is_empty()
}

#[cfg(windows)]
fn find_game_pids() -> Vec<u32> {
    find_pids(crate::game::GAME_EXE_NAME)
}

#[cfg(windows)]
fn find_pids(exe_name: &str) -> Vec<u32> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::CreateToolhelp32Snapshot;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::PROCESSENTRY32W;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::Process32FirstW;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::Process32NextW;
    use windows_sys::Win32::System::Diagnostics::ToolHelp::TH32CS_SNAPPROCESS;

    struct SnapshotGuard(HANDLE);
    impl Drop for SnapshotGuard {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Vec::new();
    }
    let _guard = SnapshotGuard(handle);

    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;

    let mut pids = Vec::new();
    if unsafe { Process32FirstW(handle, &mut entry) } != 0 {
        loop {
            let len = entry
                .szExeFile
                .iter()
                .position(|&ch| ch == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
            if name.eq_ignore_ascii_case(exe_name) {
                pids.push(entry.th32ProcessID);
            }
            if unsafe { Process32NextW(handle, &mut entry) } == 0 {
                break;
            }
        }
    }

    pids
}

/// Linux: scans `/proc/<pid>/cmdline` for the game. Wine and Proton start the game with its
/// Windows path in the command line (arguments separated by NUL bytes), so it shows there as
/// `War of the Worlds.exe`. Reads files only; never signals a process.
#[cfg(not(windows))]
fn find_game_pids() -> Vec<u32> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let own_pid = std::process::id();
    let mut pids = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<u32>().ok())
        else {
            continue;
        };
        if pid == own_pid {
            continue;
        }
        if let Ok(cmdline) = std::fs::read(entry.path().join("cmdline"))
            && cmdline_runs_game(&cmdline)
        {
            pids.push(pid);
        }
    }
    pids
}

/// Whether a `/proc/<pid>/cmdline` (NUL separated) has an argument whose file name is
/// `War of the Worlds.exe`, in either slash style and in any letter case.
#[cfg_attr(windows, allow(dead_code))]
fn cmdline_runs_game(cmdline: &[u8]) -> bool {
    cmdline.split(|&byte| byte == 0).any(|argument| {
        let name = argument
            .rsplit(|&byte| byte == b'/' || byte == b'\\')
            .next()
            .unwrap_or(&[]);
        name.eq_ignore_ascii_case(crate::game::GAME_EXE_NAME.as_bytes())
    })
}

#[cfg(windows)]
fn post_wm_close_to_pids(pids: &[u32]) {
    use windows_sys::Win32::Foundation::BOOL;
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::Foundation::LPARAM;
    use windows_sys::Win32::Foundation::TRUE;
    use windows_sys::Win32::UI::WindowsAndMessaging::EnumWindows;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
    use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;
    use windows_sys::Win32::UI::WindowsAndMessaging::PostMessageW;
    use windows_sys::Win32::UI::WindowsAndMessaging::WM_CLOSE;

    struct EnumContext<'a> {
        pids: &'a [u32],
        visible: Vec<HWND>,
        hidden: Vec<HWND>,
    }

    unsafe extern "system" fn collect_windows(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let context = unsafe { &mut *(lparam as *mut EnumContext<'_>) };
        let mut window_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut window_pid);
        }
        if context.pids.contains(&window_pid) {
            if unsafe { IsWindowVisible(hwnd) } != 0 {
                context.visible.push(hwnd);
            } else {
                context.hidden.push(hwnd);
            }
        }
        TRUE
    }

    let mut context = EnumContext {
        pids,
        visible: Vec::new(),
        hidden: Vec::new(),
    };
    unsafe {
        EnumWindows(
            Some(collect_windows),
            std::ptr::from_mut(&mut context) as LPARAM,
        );
    }

    let targets = if !context.visible.is_empty() {
        &context.visible
    } else {
        &context.hidden
    };
    for &hwnd in targets {
        unsafe {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
}

#[cfg(not(windows))]
fn post_wm_close_to_pids(_pids: &[u32]) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmdline_matches_the_game_by_file_name_in_either_slash_style() {
        assert!(cmdline_runs_game(
            b"Z:\\home\\me\\.steam\\steamapps\\common\\Game\\War of the Worlds.exe\0"
        ));
        assert!(cmdline_runs_game(
            b"/usr/bin/reaper\0/home/me/steamapps/common/Game/War of the Worlds.exe\0-force\0"
        ));
        assert!(cmdline_runs_game(b"war of the worlds.EXE"));
    }

    #[test]
    fn cmdline_ignores_other_programs_and_partial_names() {
        assert!(!cmdline_runs_game(b""));
        assert!(!cmdline_runs_game(b"/usr/bin/redline\0"));
        assert!(!cmdline_runs_game(
            b"/usr/bin/vim\0/notes/about War of the Worlds.exe.txt\0"
        ));
        assert!(!cmdline_runs_game(
            b"/usr/bin/vim\0Not War of the Worlds.exe\0"
        ));
        assert!(!cmdline_runs_game(b"/games/War of the Worlds.exe/readme\0"));
    }
}
