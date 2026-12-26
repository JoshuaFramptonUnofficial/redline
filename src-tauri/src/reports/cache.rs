//! Atomic local cache of recently fetched and submitted bug reports
//! (`<state_dir>/reports-cache.json`) so both the Reports board and "My reports"
//! stay readable offline ("Offline. Showing saved reports.").

use std::collections::HashMap;
use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;

use serde::Deserialize;
use serde::Serialize;

use super::BugReport;
use super::ListReportsFilter;
use super::PagedBugReports;
use super::ReportSort;

const CACHE_FILE_NAME: &str = "reports-cache.json";
const CACHE_TEMP_FILE_NAME: &str = "reports-cache.json.tmp";
const CACHE_SCHEMA_VERSION: u32 = 1;
const MAX_CACHED_REPORTS: usize = 100;
const MAX_CACHE_BYTES: u64 = 4 * 1024 * 1024;

fn default_schema_version() -> u32 {
    CACHE_SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReportsCacheFile {
    #[serde(default = "default_schema_version")]
    schema_version: u32,
    #[serde(default)]
    reports: Vec<BugReport>,
}

impl Default for ReportsCacheFile {
    fn default() -> Self {
        Self {
            schema_version: CACHE_SCHEMA_VERSION,
            reports: Vec::new(),
        }
    }
}

fn load_cache(state_dir: &Path) -> ReportsCacheFile {
    let path = state_dir.join(CACHE_FILE_NAME);
    let Ok(file) = fs::File::open(&path) else {
        return ReportsCacheFile::default();
    };
    let Ok(meta) = file.metadata() else {
        return ReportsCacheFile::default();
    };
    if !meta.is_file() || meta.len() > MAX_CACHE_BYTES {
        return ReportsCacheFile::default();
    }

    let mut bytes = Vec::new();
    if file
        .take(MAX_CACHE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_CACHE_BYTES
    {
        return ReportsCacheFile::default();
    }

    let Ok(parsed) = serde_json::from_slice::<ReportsCacheFile>(&bytes) else {
        return ReportsCacheFile::default();
    };
    if parsed.schema_version != CACHE_SCHEMA_VERSION {
        return ReportsCacheFile::default();
    }
    parsed
}

fn save_cache(state_dir: &Path, cache: &ReportsCacheFile) {
    if fs::create_dir_all(state_dir).is_err() {
        return;
    }
    let Ok(mut json) = serde_json::to_string_pretty(cache) else {
        return;
    };
    json.push('\n');

    let temp_path = state_dir.join(CACHE_TEMP_FILE_NAME);
    let final_path = state_dir.join(CACHE_FILE_NAME);

    let write_ok = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(json.as_bytes())?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })()
    .is_ok();

    if !write_ok || fs::rename(&temp_path, &final_path).is_err() {
        let _ = fs::remove_file(&temp_path);
    }
}

/// Merges fresh reports into `<state_dir>/reports-cache.json`, keeping up to
/// [`MAX_CACHED_REPORTS`] most recently updated entries.
pub fn upsert_reports(state_dir: &Path, incoming: &[BugReport]) {
    if incoming.is_empty() {
        return;
    }
    let mut cache = load_cache(state_dir);
    let mut by_id: HashMap<String, BugReport> = cache
        .reports
        .drain(..)
        .map(|report| (report.id.clone(), report))
        .collect();

    for report in incoming {
        by_id.insert(report.id.clone(), report.clone());
    }

    let mut merged: Vec<BugReport> = by_id.into_values().collect();
    merged.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.created_at.cmp(&a.created_at))
            .then_with(|| b.id.cmp(&a.id))
    });
    merged.truncate(MAX_CACHED_REPORTS);

    cache.reports = merged;
    save_cache(state_dir, &cache);
}

/// Loads cached reports matching `ids` in the requested order (for offline "My reports").
pub fn load_reports_by_ids(state_dir: &Path, ids: &[String]) -> Vec<BugReport> {
    if ids.is_empty() {
        return Vec::new();
    }
    let cache = load_cache(state_dir);
    let by_id: HashMap<&str, &BugReport> = cache
        .reports
        .iter()
        .map(|report| (report.id.as_str(), report))
        .collect();

    ids.iter()
        .filter_map(|id| by_id.get(id.as_str()).map(|report| (*report).clone()))
        .collect()
}

/// Loads cached board reports filtered according to `filter` for offline browsing.
pub fn load_filtered_reports(state_dir: &Path, filter: &ListReportsFilter) -> PagedBugReports {
    let cache = load_cache(state_dir);
    let include_game_bugs = filter.include_game_bugs.unwrap_or(false);
    let single_mod = filter
        .mod_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());

    let mut items: Vec<BugReport> = cache
        .reports
        .into_iter()
        .filter(|report| {
            if !include_game_bugs && report.is_game_bug {
                return false;
            }
            if let Some(subject) = filter.subject
                && report.subject != subject
            {
                return false;
            }
            if filter.suggestions_only == Some(true)
                && report.subject != super::ReportSubject::Suggestion
                && !report.is_suggestion
            {
                return false;
            }
            if let Some(mod_id) = single_mod
                && report.mod_id.as_deref() != Some(mod_id)
            {
                return false;
            }
            if single_mod.is_none()
                && let Some(mod_ids) = filter.mod_ids.as_ref()
                && !report
                    .mod_id
                    .as_deref()
                    .is_some_and(|id| mod_ids.iter().any(|wanted| wanted == id))
            {
                return false;
            }
            if let Some(status) = filter.status
                && report.status != status
            {
                return false;
            }
            true
        })
        .collect();

    match filter.sort.unwrap_or(ReportSort::Newest) {
        ReportSort::Oldest => items.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.id.cmp(&b.id))
        }),
        ReportSort::MeToo => items.sort_by(|a, b| {
            b.me_too_count
                .cmp(&a.me_too_count)
                .then_with(|| b.created_at.cmp(&a.created_at))
                .then_with(|| b.id.cmp(&a.id))
        }),
        ReportSort::Newest => items.sort_by(|a, b| {
            b.created_at
                .cmp(&a.created_at)
                .then_with(|| b.id.cmp(&a.id))
        }),
    }

    let total = items.len() as u64;
    let page = filter.page.unwrap_or(1).max(1);
    let page_size = filter.page_size.unwrap_or(50).clamp(1, 50);
    let start = ((page - 1) as usize).saturating_mul(page_size as usize);
    let paged_items = if start < items.len() {
        items
            .into_iter()
            .skip(start)
            .take(page_size as usize)
            .collect()
    } else {
        Vec::new()
    };

    PagedBugReports {
        items: paged_items,
        total,
        page,
        page_size,
        offline: true,
    }
}
