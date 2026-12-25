//! Per-OS places and helpers: Redline's own folders on Linux (XDG) and opening things
//! with the desktop's default handler (`xdg-open`).
//!
//! Windows keeps `%APPDATA%\Redline` and `%LOCALAPPDATA%\Redline`; Linux uses
//! `~/.config/redline` and `~/.local/share/redline` (or `$XDG_CONFIG_HOME` / `$XDG_DATA_HOME`).

use std::ffi::OsString;
use std::path::Path;
use std::path::PathBuf;

/// Name of Redline's own folder under the config and data base folders.
pub const APP_DIR_NAME: &str = if cfg!(windows) { "Redline" } else { "redline" };

/// `N` unpredictable bytes from the operating system, for secrets.
#[cfg(windows)]
pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    use windows_sys::Win32::Security::Cryptography::BCRYPT_USE_SYSTEM_PREFERRED_RNG;
    use windows_sys::Win32::Security::Cryptography::BCryptGenRandom;

    let mut bytes = [0u8; N];
    let len = u32::try_from(N).map_err(|_| "Too many random bytes at once.".to_string())?;
    // SAFETY: the pointer and length describe `bytes`, and no algorithm handle is needed with
    // BCRYPT_USE_SYSTEM_PREFERRED_RNG.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            bytes.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(bytes)
    } else {
        Err("Windows could not make a random number.".to_string())
    }
}

/// `N` unpredictable bytes from the operating system, for secrets.
#[cfg(not(windows))]
pub fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    use std::io::Read as _;

    let mut bytes = [0u8; N];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut source| source.read_exact(&mut bytes))
        .map_err(|_| "Your system could not make a random number.".to_string())?;
    Ok(bytes)
}

/// Encrypts `bytes` so that only this Windows account on this PC can read them. `None` when
/// Windows refuses.
#[cfg(windows)]
pub fn protect(bytes: &[u8]) -> Option<Vec<u8>> {
    use std::ptr::null;
    use windows_sys::Win32::Security::Cryptography::CRYPTPROTECT_UI_FORBIDDEN;
    use windows_sys::Win32::Security::Cryptography::CryptProtectData;
    dpapi(bytes, |input, output| {
        // SAFETY: both blobs are valid for the call and every optional pointer may be null.
        unsafe {
            CryptProtectData(
                input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                output,
            )
        }
    })
}

/// Reads what [`protect`] made. `None` for anything else, or from another account or PC.
#[cfg(windows)]
pub fn unprotect(bytes: &[u8]) -> Option<Vec<u8>> {
    use std::ptr::null;
    use std::ptr::null_mut;
    use windows_sys::Win32::Security::Cryptography::CRYPTPROTECT_UI_FORBIDDEN;
    use windows_sys::Win32::Security::Cryptography::CryptUnprotectData;
    dpapi(bytes, |input, output| {
        // SAFETY: as in `protect`.
        unsafe {
            CryptUnprotectData(
                input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                output,
            )
        }
    })
}

#[cfg(windows)]
fn dpapi(
    bytes: &[u8],
    call: impl FnOnce(
        *const windows_sys::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB,
        *mut windows_sys::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB,
    ) -> i32,
) -> Option<Vec<u8>> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB;

    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).ok()?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    if call(&input, &mut output) == 0 || output.pbData.is_null() {
        return None;
    }
    // SAFETY: on success Windows filled `output` with `cbData` readable bytes, which are ours to
    // free with LocalFree once.
    unsafe {
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Some(result)
    }
}

/// There is nothing like it here that works on every desktop.
#[cfg(not(windows))]
pub fn protect(_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

#[cfg(not(windows))]
pub fn unprotect(_bytes: &[u8]) -> Option<Vec<u8>> {
    None
}

/// The player's home folder from `HOME`; only an absolute, non-empty value counts.
#[cfg_attr(windows, allow(dead_code))]
pub fn home_dir() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    home.is_absolute().then_some(home)
}

/// An XDG base folder: `value` when it is an absolute path (the spec ignores relative ones),
/// else `<home>/<fallback>`.
#[cfg_attr(windows, allow(dead_code))]
pub fn xdg_base_dir(
    value: Option<OsString>,
    home: Option<&Path>,
    fallback: &str,
) -> Option<PathBuf> {
    if let Some(value) = value {
        let path = PathBuf::from(value);
        if path.is_absolute() {
            return Some(path);
        }
    }
    Some(home?.join(fallback))
}

/// `$XDG_CONFIG_HOME`, else `~/.config`.
#[cfg_attr(windows, allow(dead_code))]
pub fn config_home() -> Option<PathBuf> {
    xdg_base_dir(
        std::env::var_os("XDG_CONFIG_HOME"),
        home_dir().as_deref(),
        ".config",
    )
}

/// `$XDG_DATA_HOME`, else `~/.local/share`.
#[cfg_attr(windows, allow(dead_code))]
pub fn data_home() -> Option<PathBuf> {
    xdg_base_dir(
        std::env::var_os("XDG_DATA_HOME"),
        home_dir().as_deref(),
        ".local/share",
    )
}

/// Redline's settings and log folder without a Tauri handle: `<config home>/redline`.
#[cfg_attr(windows, allow(dead_code))]
pub fn state_dir_without_app() -> Result<PathBuf, String> {
    config_home()
        .map(|dir| dir.join(APP_DIR_NAME))
        .ok_or_else(|| "Could not locate Redline's settings folder.".to_string())
}

/// The OS user name the log scrubbers hide: `USERNAME`; on Linux, `USER` too when `USERNAME` is
/// not set (Linux sets `USER`, Windows sets `USERNAME`).
pub fn user_name_hint() -> Option<String> {
    env_hint(
        std::env::var("USERNAME").ok(),
        std::env::var("USER").ok(),
        !cfg!(windows),
    )
}

/// The profile folder the log scrubbers hide: `USERPROFILE`; on Linux, `HOME` too when
/// `USERPROFILE` is not set.
pub fn user_profile_hint() -> Option<String> {
    env_hint(
        std::env::var("USERPROFILE").ok(),
        std::env::var("HOME").ok(),
        !cfg!(windows),
    )
}

/// `primary` when it holds something, else `fallback` when `use_fallback` (Linux only).
fn env_hint(
    primary: Option<String>,
    fallback: Option<String>,
    use_fallback: bool,
) -> Option<String> {
    primary
        .filter(|value| !value.trim().is_empty())
        .or_else(|| fallback.filter(|value| use_fallback && !value.trim().is_empty()))
}

/// Hands a folder, file or `scheme://` address to the desktop's default handler with
/// `xdg-open` and checks that it started. Never waits for the opened program: a handler that
/// is still running after a moment counts as opened.
#[cfg(not(windows))]
pub fn xdg_open(target: &std::ffi::OsStr) -> Result<(), String> {
    spawn_checked("xdg-open", &[target])
}

/// Runs `program args...` detached. Fails when it cannot start or exits with an error
/// within a moment; a program still running after that is left to run.
#[cfg(not(windows))]
pub fn spawn_checked(program: &str, args: &[&std::ffi::OsStr]) -> Result<(), String> {
    use std::process::Command;
    use std::process::Stdio;
    use std::time::Duration;
    use std::time::Instant;

    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("Could not run {program}: {error}"))?;

    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(format!("{program} stopped with {status}."));
            }
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Ok(None) => {
                // Still running: collect it later so it never lingers as a zombie.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Err(error) => return Err(format!("Could not check {program}: {error}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xdg_base_dir_prefers_an_absolute_value() {
        let absolute = std::env::temp_dir().join("xdg-config");
        let got = xdg_base_dir(
            Some(absolute.clone().into_os_string()),
            Some(Path::new("/home/someone")),
            ".config",
        );
        assert_eq!(got, Some(absolute));
    }

    #[test]
    fn xdg_base_dir_ignores_relative_and_missing_values() {
        let home = Path::new("/home/someone");
        assert_eq!(
            xdg_base_dir(Some(OsString::from("relative/dir")), Some(home), ".config"),
            Some(home.join(".config"))
        );
        assert_eq!(
            xdg_base_dir(Some(OsString::new()), Some(home), ".local/share"),
            Some(home.join(".local/share"))
        );
        assert_eq!(
            xdg_base_dir(None, Some(home), ".local/share"),
            Some(home.join(".local/share"))
        );
        assert_eq!(xdg_base_dir(None, None, ".config"), None);
    }

    #[test]
    fn env_hint_falls_back_only_where_allowed() {
        let some = |text: &str| Some(text.to_string());
        assert_eq!(env_hint(some("Alice"), some("alice"), true), some("Alice"));
        assert_eq!(env_hint(None, some("alice"), true), some("alice"));
        assert_eq!(env_hint(some(" "), some("alice"), true), some("alice"));
        assert_eq!(env_hint(None, some("alice"), false), None);
        assert_eq!(env_hint(None, some(""), true), None);
    }

    #[test]
    fn app_dir_name_follows_the_platform() {
        if cfg!(windows) {
            assert_eq!(APP_DIR_NAME, "Redline");
        } else {
            assert_eq!(APP_DIR_NAME, "redline");
        }
    }
}
