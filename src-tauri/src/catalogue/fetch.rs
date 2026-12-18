//! HTTP client for Redline's signed catalogue and display-only download counts
//! (`docs/SPEC-SERVER.md` B1, B3, B5; `docs/FIRST-BUILD-SPEC.md` F8, F13).
//!
//! All network calls stay strictly inside Rust: release builds talk ONLY to
//! `https://api.wotwmods.download` over HTTPS with no redirects and no env
//! override, and every fetched catalogue is verified against its Ed25519
//! signature and monotonic number BEFORE touching the local cache.

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde::Deserialize;
use serde::Serialize;

use crate::state;

use super::MAX_CATALOGUE_BYTES;
use super::VerificationKey;
use super::cache::CachedCatalogue;
use super::cache::catalogue_age_flags;
use super::cache::load_signed_catalogue_cache_with_keys;
use super::cache::save_signed_catalogue_cache_with_keys;
use super::is_valid_mod_id;

/// Approved production API origin (hardcoded in release builds).
pub const PRODUCTION_API_BASE: &str = "https://api.wotwmods.download";

/// Default local API origin used only in developer builds (`cfg(dev)`).
#[cfg(dev)]
pub const DEV_DEFAULT_API_BASE: &str = "http://127.0.0.1:8787";

/// Maximum accepted response body for `GET /downloads/counts` (2 MiB).
const MAX_COUNTS_BYTES: usize = 2 * 1024 * 1024;

const CATALOGUE_TIMEOUT: Duration = Duration::from_secs(10);
const COUNTS_TIMEOUT: Duration = Duration::from_secs(4);
const REPORT_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(4);

/// Policy controlling which API base URLs are accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApiHostPolicy {
    /// Production policy: ONLY `https://api.wotwmods.download`.
    Strict,
    /// Developer / test policy: loopback `http://127.0.0.1:<port>` or `http://localhost:<port>`.
    #[cfg(any(dev, test))]
    LoopbackOnly,
}

/// Display-only download counts for a single listing (`GET /downloads/counts`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCountSummary {
    pub total: u64,
    pub recent7d: u64,
    #[serde(default)]
    pub by_version: BTreeMap<String, u64>,
}

#[derive(Deserialize)]
struct DownloadCountsResponse {
    counts: BTreeMap<String, DownloadCountSummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecordDownloadBody<'a> {
    mod_id: &'a str,
    version: &'a str,
}

#[derive(Serialize)]
struct ReportBuildSeenBody {
    build: u64,
}

/// Local-only optional file (`%APPDATA%\Redline\admin-token.txt`) holding a narrow
/// `builds:report` token on the admin's own PC (PLAN-10 D8, Q3A). Never bundled in
/// the app and never logged.
pub const LOCAL_ADMIN_TOKEN_FILE: &str = "admin-token.txt";

/// Result of attempting to fetch and verify the signed catalogue from the API.
#[derive(Debug)]
pub enum FetchCatalogueOutcome {
    /// Fetched fresh bytes, verified signature + monotonic number, and updated local cache.
    Live(CachedCatalogue),
    /// Server responded `304 Not Modified` and the existing verified local cache matched.
    NotModified(CachedCatalogue),
    /// Network timeout, DNS failure, or 5xx/503 outage; existing local cache was left untouched.
    Unreachable(String),
    /// Server responded with an untrusted signature, rollback number, or malformed payload.
    /// Existing local cache was NOT overwritten.
    Rejected(String),
}

/// Validates that `api_base` satisfies `policy` and builds `<api_base><path>`.
pub fn build_api_endpoint(
    api_base: &str,
    path: &str,
    policy: ApiHostPolicy,
) -> Result<url::Url, String> {
    let trimmed = api_base.trim().trim_end_matches('/');
    let mut parsed =
        url::Url::parse(trimmed).map_err(|_| "API address is not valid.".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("API address must not include credentials.".to_string());
    }

    match policy {
        ApiHostPolicy::Strict => {
            if parsed.scheme() != "https" {
                return Err("API address must use HTTPS.".to_string());
            }
            if parsed.port().is_some() {
                return Err("API address must not use a custom port.".to_string());
            }
            let Some(host) = parsed.host_str() else {
                return Err("API address is missing a host.".to_string());
            };
            if !host.eq_ignore_ascii_case("api.wotwmods.download") {
                return Err("API host is not approved.".to_string());
            }
        }
        #[cfg(any(dev, test))]
        ApiHostPolicy::LoopbackOnly => {
            if parsed.scheme() != "http" {
                return Err("Local dev API address must use HTTP.".to_string());
            }
            let Some(host) = parsed.host_str() else {
                return Err("Local dev API address is missing a host.".to_string());
            };
            if !host.eq_ignore_ascii_case("127.0.0.1") && !host.eq_ignore_ascii_case("localhost") {
                return Err("Local dev API host must be loopback.".to_string());
            }
        }
    }

    parsed.set_path(path);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed)
}

/// Resolves the runtime API base URL and host policy.
///
/// Release builds ALWAYS use `https://api.wotwmods.download` with [`ApiHostPolicy::Strict`].
/// Developer builds default to `http://127.0.0.1:8787` (or a loopback `REDLINE_API_URL`).
pub fn resolve_runtime_api() -> (String, ApiHostPolicy) {
    #[cfg(dev)]
    {
        if let Ok(raw) = std::env::var("REDLINE_API_URL") {
            let trimmed = raw.trim();
            if !trimmed.is_empty()
                && build_api_endpoint(trimmed, "/health", ApiHostPolicy::LoopbackOnly).is_ok()
            {
                return (trimmed.to_string(), ApiHostPolicy::LoopbackOnly);
            }
        }
        (
            DEV_DEFAULT_API_BASE.to_string(),
            ApiHostPolicy::LoopbackOnly,
        )
    }
    #[cfg(not(dev))]
    {
        (PRODUCTION_API_BASE.to_string(), ApiHostPolicy::Strict)
    }
}

/// Resolves the trusted verification keys for the current build.
///
/// Developer builds accept a local `REDLINE_DEV_MASTER_PUB` (if provided) and the
/// bundled public `dev` test key (`fixtures/catalogue/dev.pub`). Release builds
/// never include the dev key; they trust only the embedded closed-beta master public key
/// (`catalogue/trust.rs`).
pub fn resolve_verification_keys() -> Vec<VerificationKey> {
    #[cfg(dev)]
    {
        use base64::Engine as _;
        let mut keys = Vec::new();
        if let Ok(master_b64) = std::env::var("REDLINE_DEV_MASTER_PUB")
            && let Ok(bytes) = super::BASE64.decode(master_b64.trim())
            && let Ok(public_key) = <[u8; 32]>::try_from(bytes)
        {
            keys.push(VerificationKey::Master(super::MasterTrustedKey {
                public_key,
            }));
        }
        if let Ok(dev_key) = super::dev_catalogue::dev_trusted_key() {
            keys.push(VerificationKey::Single(dev_key));
        }
        keys
    }
    #[cfg(not(dev))]
    {
        super::trust::release_verification_keys()
    }
}

fn build_http_client(timeout: Duration) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Redline/0.1")
        .build()
        .map_err(|error| format!("Could not prepare network client: {error}"))
}

async fn read_capped_bytes(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length()
        && len > max_bytes as u64
    {
        return Err(format!("Response exceeded the {max_bytes}-byte limit."));
    }

    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Network read failed: {error}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("Response exceeded the {max_bytes}-byte limit."));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Fetches `GET /catalogue`, verifies its Ed25519 signature and monotonic number,
/// atomically updates `catalogue-cache.json` and `state.last_seen_catalogue_number`,
/// and returns the verified catalogue with age flags.
pub async fn fetch_and_cache_catalogue(
    api_base: &str,
    policy: ApiHostPolicy,
    state_dir: &Path,
    keys: &[VerificationKey],
    now_unix_secs: u64,
) -> FetchCatalogueOutcome {
    if keys.is_empty() {
        return FetchCatalogueOutcome::Unreachable(
            "No production catalogue signing key is configured in this build yet.".to_string(),
        );
    }

    let endpoint = match build_api_endpoint(api_base, "/catalogue", policy) {
        Ok(url) => url,
        Err(reason) => return FetchCatalogueOutcome::Unreachable(reason),
    };

    let client = match build_http_client(CATALOGUE_TIMEOUT) {
        Ok(client) => client,
        Err(reason) => return FetchCatalogueOutcome::Unreachable(reason),
    };

    let mut saved_state = state::load_state(state_dir);
    let min_number = saved_state.last_seen_catalogue_number;

    // Load any existing valid cache so we can send If-None-Match for 304 Not Modified.
    let existing_cache =
        load_signed_catalogue_cache_with_keys(state_dir, keys, min_number, now_unix_secs)
            .ok()
            .flatten();

    let mut request = client.get(endpoint);
    if let Some(cached) = existing_cache.as_ref() {
        request = request.header(
            reqwest::header::IF_NONE_MATCH,
            format!("\"cat-{}\"", cached.catalogue.number),
        );
    }

    let response = match request.send().await {
        Ok(resp) => resp,
        Err(_) => {
            return FetchCatalogueOutcome::Unreachable("Can't reach the mods list.".to_string());
        }
    };

    let status = response.status();
    if status == reqwest::StatusCode::NOT_MODIFIED {
        if let Some(cached) = existing_cache {
            return FetchCatalogueOutcome::NotModified(cached);
        }
        return FetchCatalogueOutcome::Unreachable("Can't reach the mods list.".to_string());
    }

    if !status.is_success() {
        return FetchCatalogueOutcome::Unreachable("Can't reach the mods list.".to_string());
    }

    let bytes = match read_capped_bytes(response, MAX_CATALOGUE_BYTES as usize).await {
        Ok(bytes) => bytes,
        Err(reason) => return FetchCatalogueOutcome::Rejected(reason),
    };

    // Verify signature, key chain, schema version, and monotonic number BEFORE writing cache.
    let catalogue = match save_signed_catalogue_cache_with_keys(
        state_dir,
        &bytes,
        keys,
        min_number,
        now_unix_secs,
    ) {
        Ok(catalogue) => catalogue,
        Err(error) => return FetchCatalogueOutcome::Rejected(error.to_string()),
    };

    if saved_state
        .last_seen_catalogue_number
        .is_none_or(|seen| catalogue.number > seen)
    {
        saved_state.last_seen_catalogue_number = Some(catalogue.number);
        let _ = state::save_state(state_dir, &saved_state);
    }

    let (stale, expired_for_downloads) =
        catalogue_age_flags(&catalogue.generated_at, now_unix_secs);
    FetchCatalogueOutcome::Live(CachedCatalogue {
        catalogue,
        stale,
        expired_for_downloads,
    })
}

/// Fetches display-only download counts from `GET /downloads/counts`.
/// Returns an empty map gracefully when offline or if the server is unavailable.
pub async fn fetch_download_counts(
    api_base: &str,
    policy: ApiHostPolicy,
) -> BTreeMap<String, DownloadCountSummary> {
    let Ok(endpoint) = build_api_endpoint(api_base, "/downloads/counts", policy) else {
        return BTreeMap::new();
    };
    let Ok(client) = build_http_client(COUNTS_TIMEOUT) else {
        return BTreeMap::new();
    };
    let Ok(response) = client.get(endpoint).send().await else {
        return BTreeMap::new();
    };
    if !response.status().is_success() {
        return BTreeMap::new();
    }
    let Ok(bytes) = read_capped_bytes(response, MAX_COUNTS_BYTES).await else {
        return BTreeMap::new();
    };
    serde_json::from_slice::<DownloadCountsResponse>(&bytes)
        .map(|parsed| parsed.counts)
        .unwrap_or_default()
}

/// Best-effort notification to `POST /downloads` once after a verified install finishes.
/// Never fails or blocks the player's install when offline.
pub async fn report_verified_download(
    api_base: &str,
    policy: ApiHostPolicy,
    mod_id: &str,
    version: &str,
) -> bool {
    if !is_valid_mod_id(mod_id) || version.trim().is_empty() || version.len() > 64 {
        return false;
    }
    let Ok(endpoint) = build_api_endpoint(api_base, "/downloads", policy) else {
        return false;
    };
    let Ok(client) = build_http_client(REPORT_DOWNLOAD_TIMEOUT) else {
        return false;
    };
    let Ok(body) = serde_json::to_vec(&RecordDownloadBody { mod_id, version }) else {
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

/// Reads the optional local admin build-reporter token from `%APPDATA%\Redline\admin-token.txt`.
/// Returns `None` if absent, unreadable, or malformed.
pub fn read_local_admin_token(state_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(state_dir.join(LOCAL_ADMIN_TOKEN_FILE)).ok()?;
    let trimmed = raw.trim();
    if trimmed.starts_with("rla_")
        && trimmed.len() >= 24
        && trimmed.len() <= 200
        && !trimmed.chars().any(char::is_whitespace)
    {
        Some(trimmed.to_string())
    } else {
        None
    }
}

/// Best-effort notification to `POST /builds/seen` when Steam reports a strictly newer
/// game build than the highest build in the verified catalogue (PLAN-10 D8).
/// Never fails or blocks the launcher when offline.
pub async fn report_seen_build(
    api_base: &str,
    policy: ApiHostPolicy,
    state_dir: &Path,
    build: u64,
) -> bool {
    if build == 0 || build > 9_999_999_999 {
        return false;
    }
    let Ok(endpoint) = build_api_endpoint(api_base, "/builds/seen", policy) else {
        return false;
    };
    let Ok(client) = build_http_client(REPORT_DOWNLOAD_TIMEOUT) else {
        return false;
    };
    let Ok(body) = serde_json::to_vec(&ReportBuildSeenBody { build }) else {
        return false;
    };

    let mut req = client
        .post(endpoint)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(body);
    if let Some(token) = read_local_admin_token(state_dir) {
        req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
    }

    match req.send().await {
        Ok(response) => response.status().is_success(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalogue::BASE64;
    use crate::catalogue::MasterTrustedKey;
    use crate::catalogue::SERVER_KEY_AUTH_DOMAIN;
    use crate::catalogue::TrustedKey;
    use base64::Engine as _;
    use ed25519_dalek::Signer as _;
    use ed25519_dalek::SigningKey;
    use std::fs;
    use std::io::Read as _;
    use std::io::Write as _;
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;
    use std::thread;

    static FETCH_TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = FETCH_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-fetch-test-{label}-{pid}-{seq}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create isolated fetch temp dir");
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

    fn make_master_signed_envelope(
        master: &SigningKey,
        server: &SigningKey,
        key_id: &str,
        not_before: &str,
        not_after: &str,
        number: u64,
        generated_at: &str,
    ) -> String {
        let server_pub_b64 = BASE64.encode(server.verifying_key().to_bytes());
        let auth_msg = format!(
            "{SERVER_KEY_AUTH_DOMAIN}\n{key_id}\n{server_pub_b64}\n{not_before}\n{not_after}"
        );
        let master_sig = BASE64.encode(master.sign(auth_msg.as_bytes()).to_bytes());
        let payload = format!(
            r#"{{"schemaVersion":1,"generatedAt":"{generated_at}","number":{number},"status":[],"news":[],"builds":[{{"build":27174492,"date":"2026-11-30","label":"current"}}],"listings":[]}}"#
        );
        let sig_val = BASE64.encode(server.sign(payload.as_bytes()).to_bytes());
        format!(
            r#"{{"payload":{payload},"signature":{{"keyId":"{key_id}","value":"{sig_val}","authorization":{{"keyId":"{key_id}","publicKey":"{server_pub_b64}","notBefore":"{not_before}","notAfter":"{not_after}","masterSignature":"{master_sig}"}}}}}}"#
        )
    }

    type MockApiResponse = (u16, String, Vec<(String, String)>);
    type MockApiHandler =
        Arc<dyn Fn(String, String, Option<String>) -> MockApiResponse + Send + Sync>;

    fn spawn_mock_api(handler: MockApiHandler) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test listener");
        let addr = listener.local_addr().expect("local addr");
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let handler = Arc::clone(&handler);
                thread::spawn(move || {
                    let mut socket = stream;
                    let mut buf = vec![0u8; 16384];
                    let Ok(n) = socket.read(&mut buf) else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("GET").to_string();
                    let path = parts.next().unwrap_or("/").to_string();
                    let if_none_match = req
                        .lines()
                        .find(|line| line.to_ascii_lowercase().starts_with("if-none-match:"))
                        .map(|line| {
                            line.split_once(':')
                                .map(|(_, v)| v.trim().to_string())
                                .unwrap_or_default()
                        });

                    let (status, body, extra_headers) = handler(method, path, if_none_match);
                    let status_text = match status {
                        200 => "OK",
                        202 => "Accepted",
                        304 => "Not Modified",
                        404 => "Not Found",
                        _ => "Error",
                    };
                    let mut response = format!(
                        "HTTP/1.1 {status} {status_text}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
                        body.len()
                    );
                    for (k, v) in extra_headers {
                        response.push_str(&format!("{k}: {v}\r\n"));
                    }
                    response.push_str("\r\n");
                    response.push_str(&body);
                    let _ = socket.write_all(response.as_bytes());
                    let _ = socket.flush();
                });
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[test]
    fn strict_api_host_policy_accepts_only_production_https() {
        assert!(
            build_api_endpoint(
                "https://api.wotwmods.download",
                "/catalogue",
                ApiHostPolicy::Strict
            )
            .is_ok()
        );
        assert!(
            build_api_endpoint(
                "http://api.wotwmods.download",
                "/catalogue",
                ApiHostPolicy::Strict
            )
            .is_err()
        );
        assert!(
            build_api_endpoint("http://127.0.0.1:8787", "/catalogue", ApiHostPolicy::Strict)
                .is_err()
        );
        assert!(
            build_api_endpoint("https://evil.example", "/catalogue", ApiHostPolicy::Strict)
                .is_err()
        );
        assert!(
            build_api_endpoint(
                "https://api.wotwmods.download:8443",
                "/catalogue",
                ApiHostPolicy::Strict
            )
            .is_err()
        );
    }

    #[test]
    fn fetches_verifies_caches_handles_304_and_refuses_rollback_or_tamper() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        rt.block_on(async {
        let dir = TempDir::new("e2e");
        let master = SigningKey::from_bytes(&[11u8; 32]);
        let server = SigningKey::from_bytes(&[22u8; 32]);
        let keys = vec![VerificationKey::Master(MasterTrustedKey {
            public_key: master.verifying_key().to_bytes(),
        })];

        // 2026-12-14T12:00:00Z == 1_797_249_600
        let now_secs: u64 = 1_797_249_600;
        let valid_v2 = make_master_signed_envelope(
            &master,
            &server,
            "server-2026q4",
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
            2,
            "2026-12-14T11:30:00Z",
        );
        let rollback_v1 = make_master_signed_envelope(
            &master,
            &server,
            "server-2026q4",
            "2026-12-01T00:00:00Z",
            "2027-03-01T00:00:00Z",
            1,
            "2026-12-13T11:30:00Z",
        );
        let tampered_v3 = valid_v2.replace("\"number\":2", "\"number\":3");

        let mode = Arc::new(Mutex::new("v2".to_string()));
        let mode_clone = Arc::clone(&mode);
        let v2_clone = valid_v2.clone();
        let v1_clone = rollback_v1.clone();
        let v3_clone = tampered_v3.clone();

        let base_url = spawn_mock_api(Arc::new(move |method, path, if_none_match| {
            let current_mode = mode_clone.lock().unwrap().clone();
            match (method.as_str(), path.as_str()) {
                ("GET", "/catalogue") => match current_mode.as_str() {
                    "v2" => {
                        if if_none_match.as_deref() == Some("\"cat-2\"") {
                            (304, String::new(), vec![("ETag".into(), "\"cat-2\"".into())])
                        } else {
                            (
                                200,
                                v2_clone.clone(),
                                vec![("ETag".into(), "\"cat-2\"".into())],
                            )
                        }
                    }
                    "rollback" => (200, v1_clone.clone(), vec![]),
                    "tampered" => (200, v3_clone.clone(), vec![]),
                    _ => (503, r#"{"error":{"code":"UNAVAILABLE"}}"#.into(), vec![]),
                },
                ("GET", "/downloads/counts") => (
                    200,
                    r#"{"counts":{"legacy05.module3-active-26369083":{"total":42,"recent7d":7,"byVersion":{"2.2.1":42}}}}"#
                        .into(),
                    vec![],
                ),
                ("POST", "/downloads") => (202, r#"{"recorded":true}"#.into(), vec![]),
                _ => (404, String::new(), vec![]),
            }
        }));

        // 1. Fresh fetch saves cache and updates last_seen_catalogue_number to 2.
        let outcome = fetch_and_cache_catalogue(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            dir.path(),
            &keys,
            now_secs,
        )
        .await;
        let FetchCatalogueOutcome::Live(cached) = outcome else {
            panic!("expected Live outcome, got {outcome:?}");
        };
        assert_eq!(cached.catalogue.number, 2);
        assert!(!cached.stale);
        assert_eq!(
            state::load_state(dir.path()).last_seen_catalogue_number,
            Some(2)
        );

        // 2. Second fetch sends If-None-Match: "cat-2" and receives 304 Not Modified.
        let second = fetch_and_cache_catalogue(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            dir.path(),
            &keys,
            now_secs,
        )
        .await;
        assert!(matches!(second, FetchCatalogueOutcome::NotModified(c) if c.catalogue.number == 2));

        // 3. Rollback to #1 is refused AND existing valid cache (#2) stays intact.
        *mode.lock().unwrap() = "rollback".to_string();
        let rollback = fetch_and_cache_catalogue(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            dir.path(),
            &keys,
            now_secs,
        )
        .await;
        assert!(matches!(rollback, FetchCatalogueOutcome::Rejected(_)));

        // 4. Tampered payload is refused AND existing valid cache (#2) stays intact.
        *mode.lock().unwrap() = "tampered".to_string();
        let tampered = fetch_and_cache_catalogue(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            dir.path(),
            &keys,
            now_secs,
        )
        .await;
        assert!(matches!(tampered, FetchCatalogueOutcome::Rejected(_)));

        let still_cached =
            load_signed_catalogue_cache_with_keys(dir.path(), &keys, Some(2), now_secs)
                .expect("cache still valid")
                .expect("cache exists");
        assert_eq!(still_cached.catalogue.number, 2);

        // 5. Download counts fetch & verified download report succeed cleanly.
        let counts = fetch_download_counts(&base_url, ApiHostPolicy::LoopbackOnly).await;
        let revive = counts
            .get("legacy05.module3-active-26369083")
            .expect("revive count present");
        assert_eq!(revive.total, 42);
        assert_eq!(revive.recent7d, 7);
        assert_eq!(revive.by_version.get("2.2.1"), Some(&42));

        let reported = report_verified_download(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            "legacy05.module3-active-26369083",
            "2.2.1",
        )
        .await;
        assert!(reported);

        // Unused import sanity check for TrustedKey in test module.
        let _single = VerificationKey::Single(TrustedKey {
            key_id: "dev".into(),
            public_key: [0u8; 32],
        });
        });
    }

    #[test]
    fn reads_local_admin_token_and_reports_seen_build() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        rt.block_on(async {
            let dir = TempDir::new("seen-build");
            assert_eq!(read_local_admin_token(dir.path()), None);

            // Rejects malformed / non-rla_ token.
            std::fs::write(
                dir.path().join(LOCAL_ADMIN_TOKEN_FILE),
                "not-an-admin-token",
            )
            .unwrap();
            assert_eq!(read_local_admin_token(dir.path()), None);

            // Accepts valid rla_ token trimmed of newline.
            let valid_token = "rla_1234567890abcdefghijklmnop";
            std::fs::write(
                dir.path().join(LOCAL_ADMIN_TOKEN_FILE),
                format!("{valid_token}\n"),
            )
            .unwrap();
            assert_eq!(
                read_local_admin_token(dir.path()).as_deref(),
                Some(valid_token)
            );

            // Mock /builds/seen server verifying POST succeeds.
            let base_url = spawn_mock_api(Arc::new(|method, path, _| {
                if method == "POST" && path == "/builds/seen" {
                    (
                        201,
                        r#"{"status":"added","source":"admin","build":27999999}"#.into(),
                        vec![],
                    )
                } else {
                    (404, String::new(), vec![])
                }
            }));

            assert!(
                report_seen_build(&base_url, ApiHostPolicy::LoopbackOnly, dir.path(), 27999999)
                    .await
            );
            assert!(
                !report_seen_build(&base_url, ApiHostPolicy::LoopbackOnly, dir.path(), 0).await
            );
        });
    }
}
