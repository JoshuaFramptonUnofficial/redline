//! Privacy-friendly launcher metrics pings (`POST /metrics/ping`).
//!
//! Sends anonymous, fire-and-forget usage pings without any persistent user ID:
//! - `launcher_open` uses an ephemeral 32-character hex token rotated every UTC day
//!   in `state.json`, so the server can count daily active launchers without tracking
//!   individuals across days.
//! - `mod_view` sends only the validated catalogue `listingId` when a player opens a
//!   catalogue listing's page.
//! - `feature_use` sends only the name of a part of Redline, from the fixed list below, and
//!   each at most once per UTC day. No token goes with it, so two features of one launcher
//!   can't be put together.
//!
//! Nothing is sent before the current terms are accepted or while "Usage counts" is off.
//!
//! All network calls run on detached background tasks with a short timeout, strictly
//! obey [`ApiHostPolicy`] (HTTPS-only `api.wotwmods.download` in release builds with no
//! redirects), and silently ignore all failures.

use std::collections::hash_map::RandomState;
use std::hash::BuildHasher as _;
use std::path::Path;
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::catalogue::fetch::build_api_endpoint;
use crate::catalogue::is_valid_mod_id;
use crate::mods::installer::current_unix_secs;
use crate::state;

const METRICS_PING_TIMEOUT: Duration = Duration::from_secs(5);
const DAILY_TOKEN_LEN: usize = 32;

/// Everything `feature_use` may name. The same keys as `src/count-use.ts` and the server's
/// `metrics-features.ts`.
pub const FEATURES: &[&str] = &[
    "play",
    "play_kept",
    "versions_plus",
    "version_kept",
    "version_added",
    "has_kept_version",
    "install",
    "update",
    "remove",
    "with_openrh",
    "without_openrh",
    "loadout",
    "check_files",
    "auto_update_on",
    "openrh_page",
    "openrh_setting",
    "has_openrh",
    "browse_page",
    "my_mods_page",
    "reports_page",
    "settings",
    "search",
    "copy_link",
    "report",
    "signed_in",
];

static TOKEN_ENTROPY_COUNTER: AtomicU64 = AtomicU64::new(1);

/// JSON payload sent to `POST /metrics/ping`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricsPingPayload {
    pub event: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub daily_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listing_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub feature: Option<String>,
}

impl MetricsPingPayload {
    pub fn launcher_open(daily_token: String) -> Self {
        Self {
            event: "launcher_open".to_string(),
            source: "launcher".to_string(),
            daily_token: Some(daily_token),
            listing_id: None,
            feature: None,
        }
    }

    pub fn mod_view(listing_id: String) -> Self {
        Self {
            event: "mod_view".to_string(),
            source: "launcher".to_string(),
            daily_token: None,
            listing_id: Some(listing_id),
            feature: None,
        }
    }

    pub fn feature_use(feature: &str) -> Self {
        Self {
            event: "feature_use".to_string(),
            source: "launcher".to_string(),
            daily_token: None,
            listing_id: None,
            feature: Some(feature.to_string()),
        }
    }
}

/// Formats `unix_secs` as a UTC calendar date (`YYYY-MM-DD`).
pub fn utc_day_string(unix_secs: u64) -> String {
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Returns `true` iff `token` is exactly 32 lowercase ASCII hex characters (`[0-9a-f]{32}`).
pub fn is_valid_daily_token(token: &str) -> bool {
    token.len() == DAILY_TOKEN_LEN
        && token
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Generates a fresh random 32-character lowercase hex token seeded from OS randomness.
pub fn generate_daily_token() -> String {
    let mut hasher = Sha256::new();
    for i in 0u64..4 {
        let rs = RandomState::new();
        hasher.update(rs.hash_one(i).to_le_bytes());
        hasher.update(
            rs.hash_one(i.wrapping_add(0x9e37_79b9_7f4a_7c15))
                .to_le_bytes(),
        );
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(
        TOKEN_ENTROPY_COUNTER
            .fetch_add(1, Ordering::Relaxed)
            .to_le_bytes(),
    );

    let digest = hasher.finalize();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(DAILY_TOKEN_LEN);
    for &byte in &digest[..16] {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

/// Loads today's UTC ephemeral daily token from `state.json`, or rotates it to a fresh
/// random 32-char hex token when the UTC day has changed (or no valid token exists).
pub fn get_or_rotate_daily_token(state_dir: &Path, now_unix_secs: u64) -> String {
    let today = utc_day_string(now_unix_secs);
    let _write_guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);

    if saved.metrics_token_day.as_deref() == Some(today.as_str())
        && let Some(existing) = saved.metrics_daily_token.as_deref()
        && is_valid_daily_token(existing)
    {
        return existing.to_string();
    }

    let fresh = generate_daily_token();
    saved.metrics_token_day = Some(today);
    saved.metrics_daily_token = Some(fresh.clone());
    let _ = state::save_state(state_dir, &saved);
    fresh
}

/// Sends a single fire-and-forget `POST /metrics/ping` request. Returns `true` on 2xx.
pub async fn post_metrics_ping(
    api_base: &str,
    policy: ApiHostPolicy,
    payload: &MetricsPingPayload,
) -> bool {
    let Ok(endpoint) = build_api_endpoint(api_base, "/metrics/ping", policy) else {
        return false;
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(METRICS_PING_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Redline/0.1")
        .build()
    else {
        return false;
    };
    let Ok(body) = serde_json::to_vec(payload) else {
        return false;
    };

    match client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

/// Loads/rotates today's UTC token in `state.json` and spawns a detached non-blocking
/// task to POST `{ event: "launcher_open", source: "launcher", dailyToken }`.
pub fn send_launcher_open_ping(state_dir: PathBuf, api_base: String, policy: ApiHostPolicy) {
    tauri::async_runtime::spawn(async move {
        let token = get_or_rotate_daily_token(&state_dir, current_unix_secs());
        let payload = MetricsPingPayload::launcher_open(token);
        let _ = post_metrics_ping(&api_base, policy, &payload).await;
    });
}

/// Validates `listing_id` and spawns a detached non-blocking task to POST
/// `{ event: "mod_view", source: "launcher", listingId }`.
pub fn send_mod_view_ping(listing_id: String, api_base: String, policy: ApiHostPolicy) {
    if !is_valid_mod_id(&listing_id) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        let payload = MetricsPingPayload::mod_view(listing_id);
        let _ = post_metrics_ping(&api_base, policy, &payload).await;
    });
}

/// Notes that `feature` was used today. True the first time on a UTC day, false after that and
/// for a name that is not in [`FEATURES`].
pub fn first_use_today(state_dir: &Path, feature: &str, now_unix_secs: u64) -> bool {
    if !FEATURES.contains(&feature) {
        return false;
    }
    let today = utc_day_string(now_unix_secs);
    let _write_guard = state::lock_state_writes();
    let mut saved = state::load_state(state_dir);
    if saved.metrics_features_day.as_deref() != Some(today.as_str()) {
        saved.metrics_features_day = Some(today);
        saved.metrics_features.clear();
    }
    if saved.metrics_features.iter().any(|known| known == feature) {
        return false;
    }
    saved.metrics_features.push(feature.to_string());
    state::save_state(state_dir, &saved).is_ok()
}

/// Sends `{ event: "feature_use", source: "launcher", feature }` in the background, the first
/// time that day. One that gets lost on the way is not sent again: a count may be low, never high.
pub fn send_feature_ping(
    state_dir: PathBuf,
    feature: &str,
    api_base: String,
    policy: ApiHostPolicy,
) {
    if !first_use_today(&state_dir, feature, current_unix_secs()) {
        return;
    }
    let payload = MetricsPingPayload::feature_use(feature);
    tauri::async_runtime::spawn(async move {
        let _ = post_metrics_ping(&api_base, policy, &payload).await;
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Read as _;
    use std::io::Write as _;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::thread;

    static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path =
                std::env::temp_dir().join(format!("redline-metrics-test-{label}-{pid}-{seq}"));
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

    #[test]
    fn utc_day_string_formats_known_dates_accurately() {
        assert_eq!(utc_day_string(0), "1970-01-01");
        // 2024-02-29T12:00:00Z (leap day)
        assert_eq!(utc_day_string(1_709_208_000), "2024-02-29");
        // 2026-12-24T00:00:00Z = 20811 * 86400 = 1_798_070_400
        assert_eq!(utc_day_string(1_798_070_400), "2026-12-24");
        // 2026-12-24T23:59:59Z
        assert_eq!(utc_day_string(1_798_070_400 + 86_399), "2026-12-24");
        // 2026-12-25T00:00:00Z
        assert_eq!(utc_day_string(1_798_070_400 + 86_400), "2026-12-25");
    }

    #[test]
    fn daily_token_persists_within_same_utc_day_and_rotates_on_next_day() {
        let dir = TempDir::new("rotate");
        let day1_morning = 1_798_070_400 + 3_600; // 2026-12-24T01:00:00Z
        let day1_evening = 1_798_070_400 + 80_000; // 2026-12-24T22:13:20Z
        let day2_start = 1_798_070_400 + 86_400; // 2026-12-25T00:00:00Z

        let token1 = get_or_rotate_daily_token(dir.path(), day1_morning);
        assert!(is_valid_daily_token(&token1));

        let token1_again = get_or_rotate_daily_token(dir.path(), day1_evening);
        assert_eq!(token1_again, token1);

        let saved_day1 = state::load_state(dir.path());
        assert_eq!(saved_day1.metrics_token_day.as_deref(), Some("2026-12-24"));
        assert_eq!(
            saved_day1.metrics_daily_token.as_deref(),
            Some(token1.as_str())
        );

        let token2 = get_or_rotate_daily_token(dir.path(), day2_start);
        assert!(is_valid_daily_token(&token2));
        assert_ne!(token2, token1);

        let saved_day2 = state::load_state(dir.path());
        assert_eq!(saved_day2.metrics_token_day.as_deref(), Some("2026-12-25"));
        assert_eq!(
            saved_day2.metrics_daily_token.as_deref(),
            Some(token2.as_str())
        );
    }

    #[test]
    fn a_feature_counts_once_a_day_and_only_from_the_list() {
        let dir = TempDir::new("features");
        let day1 = 1_798_070_400;
        assert!(first_use_today(dir.path(), "play", day1));
        assert!(!first_use_today(dir.path(), "play", day1 + 3_600));
        assert!(first_use_today(dir.path(), "search", day1 + 3_600));
        assert!(!first_use_today(dir.path(), "C:\\Users\\me", day1));
        assert!(first_use_today(dir.path(), "play", day1 + 86_400));

        let json = serde_json::to_value(MetricsPingPayload::feature_use("play")).expect("json");
        assert_eq!(
            json,
            serde_json::json!({ "event": "feature_use", "source": "launcher", "feature": "play" })
        );
    }

    #[test]
    fn nothing_counts_without_the_terms_or_when_switched_off() {
        let mut saved = state::LauncherState::default();
        assert!(!saved.may_count());
        saved.terms_accepted_version = state::CURRENT_TERMS_VERSION;
        assert!(saved.may_count());
        saved.usage_counts = false;
        assert!(!saved.may_count());
    }

    #[test]
    fn corrupt_stored_daily_token_is_replaced_cleanly() {
        let dir = TempDir::new("corrupt-token");
        let day1 = 1_798_070_400;
        let bad = state::LauncherState {
            metrics_token_day: Some("2026-12-24".to_string()),
            metrics_daily_token: Some("not-a-valid-hex-token".to_string()),
            ..state::LauncherState::default()
        };
        state::save_state(dir.path(), &bad).expect("save bad token");

        let fixed = get_or_rotate_daily_token(dir.path(), day1);
        assert!(is_valid_daily_token(&fixed));
        assert_eq!(
            state::load_state(dir.path()).metrics_daily_token.as_deref(),
            Some(fixed.as_str())
        );
    }

    #[test]
    fn payloads_serialize_with_exact_api_contract() {
        let open_json = serde_json::to_value(MetricsPingPayload::launcher_open(
            "0123456789abcdef0123456789abcdef".to_string(),
        ))
        .expect("serialize launcher_open");
        assert_eq!(
            open_json,
            serde_json::json!({
                "event": "launcher_open",
                "source": "launcher",
                "dailyToken": "0123456789abcdef0123456789abcdef",
            })
        );

        let view_json = serde_json::to_value(MetricsPingPayload::mod_view(
            "legacy05.module3-active-26369083".to_string(),
        ))
        .expect("serialize mod_view");
        assert_eq!(
            view_json,
            serde_json::json!({
                "event": "mod_view",
                "source": "launcher",
                "listingId": "legacy05.module3-active-26369083",
            })
        );
    }

    #[test]
    fn posts_metrics_ping_to_endpoint_and_accepts_204() {
        let received = Arc::new(Mutex::new(Vec::<(String, String)>::new()));
        let received_clone = Arc::clone(&received);

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                let first_line = req.lines().next().unwrap_or("").to_string();
                let body = req
                    .split_once("\r\n\r\n")
                    .map(|(_, b)| b.to_string())
                    .unwrap_or_default();
                received_clone.lock().unwrap().push((first_line, body));
                let _ = stream.write_all(
                    b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                let _ = stream.flush();
            }
        });

        let base_url = format!("http://{addr}");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            let ok_open = post_metrics_ping(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                &MetricsPingPayload::launcher_open("a".repeat(32)),
            )
            .await;
            assert!(ok_open);

            let ok_view = post_metrics_ping(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                &MetricsPingPayload::mod_view("legacy05.module3-active-26369083".to_string()),
            )
            .await;
            assert!(ok_view);
        });
        server.join().expect("server thread");

        let captured = received.lock().unwrap();
        assert_eq!(captured.len(), 2);
        assert!(captured[0].0.starts_with("POST /metrics/ping "));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&captured[0].1).unwrap(),
            serde_json::json!({
                "event": "launcher_open",
                "source": "launcher",
                "dailyToken": "a".repeat(32),
            })
        );
        assert!(captured[1].0.starts_with("POST /metrics/ping "));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&captured[1].1).unwrap(),
            serde_json::json!({
                "event": "mod_view",
                "source": "launcher",
                "listingId": "legacy05.module3-active-26369083",
            })
        );
    }
}
