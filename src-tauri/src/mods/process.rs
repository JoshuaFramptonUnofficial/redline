//! Win32 Toolhelp32 detection and graceful `WM_CLOSE` shutdown for
//! `War of the Worlds.exe`.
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

#[cfg(windows)]
fn find_game_pids() -> Vec<u32> {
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
            if name.eq_ignore_ascii_case(crate::game::GAME_EXE_NAME) {
                pids.push(entry.th32ProcessID);
            }
            if unsafe { Process32NextW(handle, &mut entry) } == 0 {
                break;
            }
        }
    }

    pids
}

#[cfg(not(windows))]
fn find_game_pids() -> Vec<u32> {
    Vec::new()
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
