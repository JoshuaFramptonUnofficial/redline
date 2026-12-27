//! Follows the loader's log for the terminal on the OpenRH page.
//!
//! MelonLoader writes `MelonLoader/Latest.log` for the current run and keeps a dated copy of
//! each run in `MelonLoader/Logs`. The interface asks again and again with the place it got to;
//! a new run is noticed by the start of the file, since every run's first line has its own time.

use std::fs;
use std::io::Read as _;
use std::io::Seek as _;
use std::io::SeekFrom;
use std::path::Path;
use std::path::PathBuf;

use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::mods::scanner::is_reparse_point;

/// The id of the current (or newest) run.
pub const LATEST: &str = "latest";
/// How much of a file is read in one go; a longer file starts with its last part.
const MAX_CHUNK_BYTES: u64 = 1024 * 1024;
/// The part of a file that tells one run from another.
const HEAD_BYTES: u64 = 64;
/// Longer lines are cut, so that one bad line cannot stall the window.
const MAX_LINE_CHARS: usize = 4000;
/// Most runs offered. The loader keeps 10 unless the player asks for more.
const MAX_RUNS: usize = 50;

/// One older run, newest first in the list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRun {
    /// The file's name, such as `2026-12-26_21-18-15.log`.
    pub id: String,
    pub size_bytes: u64,
}

/// What was written since the last question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogChunk {
    /// Names the run these lines belong to.
    pub head: String,
    /// Where to go on from next time.
    pub offset: u64,
    /// The lines replace what was shown before: another run, or the first question.
    pub fresh: bool,
    /// The file was too long and its beginning was left out.
    pub cut: bool,
    pub lines: Vec<String>,
}

fn latest_path(game_dir: &Path) -> PathBuf {
    game_dir.join("MelonLoader").join("Latest.log")
}

fn runs_dir(game_dir: &Path) -> PathBuf {
    game_dir.join("MelonLoader").join("Logs")
}

/// The folder with the loader's logs, for "Open logs folder".
pub fn logs_folder(game_dir: &Path) -> PathBuf {
    let runs = runs_dir(game_dir);
    if runs.is_dir() {
        runs
    } else {
        game_dir.join("MelonLoader")
    }
}

/// A dated log's name: digits, `-` and `_`, then `.log`. Nothing that could leave the folder.
fn is_run_id(id: &str) -> bool {
    id.strip_suffix(".log").is_some_and(|stem| {
        (8..=40).contains(&stem.len())
            && stem
                .chars()
                .all(|ch| ch.is_ascii_digit() || ch == '-' || ch == '_')
    })
}

fn head_of(file: &mut fs::File, size: u64) -> std::io::Result<String> {
    let mut head = Vec::new();
    file.seek(SeekFrom::Start(0))?;
    file.take(HEAD_BYTES.min(size)).read_to_end(&mut head)?;
    let digest = Sha256::digest(&head);
    Ok(digest
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn open_plain(path: &Path) -> Option<(fs::File, u64)> {
    if is_reparse_point(path) {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    meta.is_file().then_some((file, meta.len()))
}

/// The older runs, newest first, without the one `Latest.log` already shows.
pub fn list_runs(game_dir: &Path) -> Vec<LogRun> {
    let latest = open_plain(&latest_path(game_dir))
        .and_then(|(mut file, size)| head_of(&mut file, size).ok());
    let Ok(entries) = fs::read_dir(runs_dir(game_dir)) else {
        return Vec::new();
    };
    let mut ids: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_run_id(name))
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.truncate(MAX_RUNS);
    ids.into_iter()
        .filter_map(|id| {
            let (mut file, size_bytes) = open_plain(&runs_dir(game_dir).join(&id))?;
            let same = latest.is_some() && head_of(&mut file, size_bytes).ok() == latest;
            (!same).then_some(LogRun { id, size_bytes })
        })
        .collect()
}

/// The complete lines written after `offset` in the run `head`; from the start (or the last
/// [`MAX_CHUNK_BYTES`]) when the file is another run by now. `None` when there is no log.
pub fn read(
    game_dir: &Path,
    run: &str,
    offset: u64,
    head: Option<&str>,
) -> Result<Option<LogChunk>, String> {
    let path = if run == LATEST {
        latest_path(game_dir)
    } else if is_run_id(run) {
        runs_dir(game_dir).join(run)
    } else {
        return Err("There is no such log.".to_string());
    };
    let Some((mut file, size)) = open_plain(&path) else {
        return Ok(None);
    };
    read_open(&mut file, size, offset, head)
        .map(Some)
        .map_err(|error| format!("Could not read the log: {error}"))
}

fn read_open(
    file: &mut fs::File,
    size: u64,
    offset: u64,
    head: Option<&str>,
) -> std::io::Result<LogChunk> {
    let current = head_of(file, size)?;
    let goes_on = head == Some(current.as_str()) && offset <= size;
    let start = if goes_on {
        offset
    } else {
        size.saturating_sub(MAX_CHUNK_BYTES)
    };

    let mut bytes = Vec::new();
    file.seek(SeekFrom::Start(start))?;
    file.take(MAX_CHUNK_BYTES).read_to_end(&mut bytes)?;

    let cut = !goes_on && start > 0;
    // Starting in the middle, the first line is only the end of one.
    let from = if cut {
        bytes.iter().position(|&b| b == b'\n').map_or(0, |i| i + 1)
    } else {
        0
    };
    // The last line may still be being written; it comes next time. A line that fills the whole
    // read is passed on as it is, or it would never get past here.
    let to = match bytes.iter().rposition(|&b| b == b'\n') {
        Some(last) => last + 1,
        None if bytes.len() as u64 == MAX_CHUNK_BYTES => bytes.len(),
        None => 0,
    };
    let text = String::from_utf8_lossy(bytes.get(from..to).unwrap_or_default());
    let lines = text
        .trim_start_matches('\u{feff}')
        .lines()
        .map(|line| {
            let short: String = line.chars().take(MAX_LINE_CHARS).collect();
            crate::logging::replace_profile_paths(&short)
        })
        .collect();
    Ok(LogChunk {
        head: current,
        offset: start + to.max(from) as u64,
        fresh: !goes_on,
        cut,
        lines,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::openrh::tests::TempDir;
    use std::io::Write as _;

    fn write(dir: &Path, rel: &str, text: &str) {
        let path = dir.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    const FIRST: &str =
        "[21:18:15.232] [MelonLoader.Bootstrap] Using UnityPlayer: a file somewhere on a drive\r\n";

    #[test]
    fn follows_a_growing_log_line_by_line() {
        let dir = TempDir::new("log-follow");
        assert_eq!(read(dir.path(), LATEST, 0, None).unwrap(), None);
        write(
            dir.path(),
            "MelonLoader/Latest.log",
            &format!("{FIRST}[21:18:16] two\r\n[21:1"),
        );

        let first = read(dir.path(), LATEST, 0, None).unwrap().unwrap();
        assert!(first.fresh && !first.cut);
        assert_eq!(first.lines, vec![FIRST.trim_end(), "[21:18:16] two"]);

        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(latest_path(dir.path()))
            .unwrap();
        file.write_all(b"8:17] three\r\n").unwrap();
        let next = read(dir.path(), LATEST, first.offset, Some(&first.head))
            .unwrap()
            .unwrap();
        assert!(!next.fresh);
        assert_eq!(next.lines, vec!["[21:18:17] three"]);

        let quiet = read(dir.path(), LATEST, next.offset, Some(&next.head))
            .unwrap()
            .unwrap();
        assert!(quiet.lines.is_empty() && !quiet.fresh);
    }

    #[test]
    fn a_new_run_starts_over_even_when_it_is_longer() {
        let dir = TempDir::new("log-new-run");
        write(dir.path(), "MelonLoader/Latest.log", FIRST);
        let old = read(dir.path(), LATEST, 0, None).unwrap().unwrap();
        let longer = format!(
            "{}{}",
            FIRST.replace("21:18", "22:02"),
            "[22:02:16] more\r\n".repeat(20)
        );
        write(dir.path(), "MelonLoader/Latest.log", &longer);
        let new = read(dir.path(), LATEST, old.offset, Some(&old.head))
            .unwrap()
            .unwrap();
        assert!(new.fresh);
        assert_eq!(new.lines.len(), 21);
    }

    #[test]
    fn a_long_log_starts_with_its_last_part() {
        let dir = TempDir::new("log-long");
        let text = "[21:18:15.232] a line of the log that is repeated\n".repeat(40_000);
        write(dir.path(), "MelonLoader/Latest.log", &text);
        let chunk = read(dir.path(), LATEST, 0, None).unwrap().unwrap();
        assert!(chunk.cut);
        assert_eq!(chunk.offset, text.len() as u64);
        assert!(chunk.lines.iter().all(|line| line.starts_with("[21:18")));
    }

    #[test]
    fn the_windows_user_name_never_leaves() {
        let dir = TempDir::new("log-private");
        write(
            dir.path(),
            "MelonLoader/Latest.log",
            "Loading C:\\Users\\somebody\\mods\\x.dll\n",
        );
        let chunk = read(dir.path(), LATEST, 0, None).unwrap().unwrap();
        assert_eq!(chunk.lines, vec!["Loading %USERPROFILE%\\mods\\x.dll"]);
    }

    #[test]
    fn older_runs_are_listed_without_the_current_one() {
        let dir = TempDir::new("log-runs");
        write(dir.path(), "MelonLoader/Latest.log", FIRST);
        write(
            dir.path(),
            "MelonLoader/Logs/2026-12-26_21-18-15.log",
            FIRST,
        );
        write(
            dir.path(),
            "MelonLoader/Logs/2026-12-24_17-26-44.log",
            "[17:26:44] older run\n",
        );
        write(dir.path(), "MelonLoader/Logs/notes.txt", "x");
        let ids: Vec<String> = list_runs(dir.path())
            .into_iter()
            .map(|run| run.id)
            .collect();
        assert_eq!(ids, vec!["2026-12-24_17-26-44.log"]);
        assert!(
            read(dir.path(), "2026-12-24_17-26-44.log", 0, None)
                .unwrap()
                .is_some()
        );
        for bad in ["../Latest.log", "..\\..\\x.log", "notes.txt", "C:.log", ""] {
            assert!(read(dir.path(), bad, 0, None).is_err(), "{bad}");
        }
    }
}
