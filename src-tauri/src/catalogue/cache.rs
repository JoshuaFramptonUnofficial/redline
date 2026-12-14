//! Signed local catalogue cache stored in `%APPDATA%\Redline\catalogue-cache.json`.
//!
//! Verifies the Ed25519 signature and monotonic catalogue `number` via
//! [`super::parse_and_verify`] before saving or using a cached catalogue, writes
//! atomically through a sibling `.tmp` file, and computes the 24-hour staleness
//! and 30-day download-expiry flags (FIRST-BUILD-SPEC F8).

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::path::Path;

use super::Catalogue;
use super::CatalogueError;
use super::MAX_CATALOGUE_BYTES;
use super::TrustedKey;
use super::VerificationKey;
use super::parse_and_verify_any;

/// Name of the signed catalogue cache file inside Redline's local config folder.
pub const CATALOGUE_CACHE_FILE_NAME: &str = "catalogue-cache.json";

/// Sibling temp file used for atomic replacement of [`CATALOGUE_CACHE_FILE_NAME`].
const CATALOGUE_CACHE_TEMP_FILE_NAME: &str = "catalogue-cache.json.tmp";

/// Age threshold after which the cached catalogue is considered stale (24 hours).
pub const STALE_CATALOGUE_SECS: u64 = 24 * 60 * 60;

/// Age threshold after which new downloads must wait for a fresh catalogue (30 days).
pub const EXPIRED_CATALOGUE_SECS: u64 = 30 * 24 * 60 * 60;

/// Allowed future clock skew before a timestamp is treated as invalid/expired (24 hours).
const FUTURE_CLOCK_SKEW_SECS: i64 = 24 * 60 * 60;

/// A verified cached catalogue together with its age flags relative to `now_unix_secs`.
#[derive(Debug)]
pub struct CachedCatalogue {
    pub catalogue: Catalogue,
    pub stale: bool,
    pub expired_for_downloads: bool,
}

/// Parses an RFC 3339 timestamp into whole seconds since Unix epoch.
pub fn parse_rfc3339_unix_secs(input: &str) -> Option<i64> {
    let bytes = input.trim().as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }

    let year = parse_digits(&bytes[0..4])? as i64;
    let month = parse_digits(&bytes[5..7])?;
    let day = parse_digits(&bytes[8..10])?;
    let hour = parse_digits(&bytes[11..13])? as i64;
    let minute = parse_digits(&bytes[14..16])? as i64;
    let second = parse_digits(&bytes[17..19])? as i64;

    if !(1..=12).contains(&month) {
        return None;
    }
    if day < 1 || day > days_in_month(year, month) {
        return None;
    }
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) || !(0..=60).contains(&second) {
        return None;
    }
    let clamped_second = second.min(59);

    let mut pos = 19;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        if pos == frac_start {
            return None;
        }
    }

    if pos >= bytes.len() {
        return None;
    }

    let offset_secs: i64 = match bytes[pos] {
        b'Z' | b'z' => {
            if pos + 1 != bytes.len() {
                return None;
            }
            0
        }
        b'+' | b'-' => {
            if pos + 6 != bytes.len() || bytes[pos + 3] != b':' {
                return None;
            }
            let sign: i64 = if bytes[pos] == b'+' { 1 } else { -1 };
            let off_h = parse_digits(&bytes[pos + 1..pos + 3])? as i64;
            let off_m = parse_digits(&bytes[pos + 4..pos + 6])? as i64;
            if off_h > 23 || off_m > 59 {
                return None;
            }
            sign * (off_h * 3600 + off_m * 60)
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + hour * 3600 + minute * 60 + clamped_second - offset_secs)
}

fn parse_digits(slice: &[u8]) -> Option<u32> {
    let mut value = 0u32;
    for &byte in slice {
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value.checked_mul(10)?.checked_add(u32::from(byte - b'0'))?;
    }
    Some(value)
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Howard Hinnant's civil-to-days algorithm (days since 1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Computes `(stale, expired_for_downloads)` for a catalogue's `generatedAt` timestamp.
///
/// - `stale`: older than [`STALE_CATALOGUE_SECS`] (24 hours), or unparseable/far-future.
/// - `expired_for_downloads`: older than [`EXPIRED_CATALOGUE_SECS`] (30 days), or unparseable/far-future.
pub fn catalogue_age_flags(generated_at: &str, now_unix_secs: u64) -> (bool, bool) {
    let Some(generated_secs) = parse_rfc3339_unix_secs(generated_at) else {
        return (true, true);
    };
    let Ok(now_i64) = i64::try_from(now_unix_secs) else {
        return (true, true);
    };
    if generated_secs < 0 {
        return (true, true);
    }
    let delta = now_i64.saturating_sub(generated_secs);
    if delta < -FUTURE_CLOCK_SKEW_SECS {
        return (true, true);
    }
    if delta < 0 {
        return (false, false);
    }
    let age_secs = delta as u64;
    (
        age_secs > STALE_CATALOGUE_SECS,
        age_secs > EXPIRED_CATALOGUE_SECS,
    )
}

/// Verifies `raw_bytes` against `keys` (single key or master->server chain,
/// refusing invalid signatures or numbers lower than `min_number`) and writes
/// them atomically to `dir/catalogue-cache.json`.
pub fn save_signed_catalogue_cache_with_keys(
    dir: &Path,
    raw_bytes: &[u8],
    keys: &[VerificationKey],
    min_number: Option<u64>,
    now_unix_secs: u64,
) -> Result<Catalogue, CatalogueError> {
    if raw_bytes.len() as u64 > MAX_CATALOGUE_BYTES {
        return Err(CatalogueError::Malformed(format!(
            "catalogue exceeds the {MAX_CATALOGUE_BYTES}-byte limit"
        )));
    }

    let catalogue = parse_and_verify_any(raw_bytes, keys, min_number, now_unix_secs)?;

    fs::create_dir_all(dir).map_err(|error| {
        CatalogueError::Malformed(format!("could not create catalogue cache folder: {error}"))
    })?;

    let temp_path = dir.join(CATALOGUE_CACHE_TEMP_FILE_NAME);
    let final_path = dir.join(CATALOGUE_CACHE_FILE_NAME);

    let write_result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&temp_path)?;
        file.write_all(raw_bytes)?;
        file.flush()?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(CatalogueError::Malformed(format!(
            "could not write catalogue cache: {error}"
        )));
    }

    if let Err(error) = fs::rename(&temp_path, &final_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CatalogueError::Malformed(format!(
            "could not save catalogue cache: {error}"
        )));
    }

    Ok(catalogue)
}

/// Verifies `raw_bytes` with a single [`TrustedKey`] and writes them atomically
/// to `dir/catalogue-cache.json`.
pub fn save_signed_catalogue_cache(
    dir: &Path,
    raw_bytes: &[u8],
    trusted: &TrustedKey,
    min_number: Option<u64>,
) -> Result<Catalogue, CatalogueError> {
    let keys = [VerificationKey::Single(trusted.clone())];
    save_signed_catalogue_cache_with_keys(dir, raw_bytes, &keys, min_number, 0)
}

/// Reads and verifies `dir/catalogue-cache.json` against `keys` (capped at [`MAX_CATALOGUE_BYTES`]).
///
/// Returns `Ok(None)` if no cache file exists yet.
pub fn load_signed_catalogue_cache_with_keys(
    dir: &Path,
    keys: &[VerificationKey],
    min_number: Option<u64>,
    now_unix_secs: u64,
) -> Result<Option<CachedCatalogue>, CatalogueError> {
    let path = dir.join(CATALOGUE_CACHE_FILE_NAME);
    let file = match fs::File::open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(CatalogueError::Malformed(format!(
                "could not open cached catalogue: {error}"
            )));
        }
    };

    let metadata = file.metadata().map_err(|error| {
        CatalogueError::Malformed(format!("could not inspect cached catalogue: {error}"))
    })?;
    if !metadata.is_file() {
        return Err(CatalogueError::Malformed(
            "cached catalogue path is not a regular file".to_string(),
        ));
    }
    if metadata.len() > MAX_CATALOGUE_BYTES {
        return Err(CatalogueError::Malformed(format!(
            "cached catalogue exceeds the {MAX_CATALOGUE_BYTES}-byte limit"
        )));
    }

    let mut bytes = Vec::new();
    file.take(MAX_CATALOGUE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            CatalogueError::Malformed(format!("could not read cached catalogue: {error}"))
        })?;
    if bytes.len() as u64 > MAX_CATALOGUE_BYTES {
        return Err(CatalogueError::Malformed(format!(
            "cached catalogue exceeds the {MAX_CATALOGUE_BYTES}-byte limit"
        )));
    }

    let catalogue = parse_and_verify_any(&bytes, keys, min_number, now_unix_secs)?;
    let (stale, expired_for_downloads) =
        catalogue_age_flags(&catalogue.generated_at, now_unix_secs);

    Ok(Some(CachedCatalogue {
        catalogue,
        stale,
        expired_for_downloads,
    }))
}

/// Reads and verifies `dir/catalogue-cache.json` with a single [`TrustedKey`].
pub fn load_signed_catalogue_cache(
    dir: &Path,
    trusted: &TrustedKey,
    min_number: Option<u64>,
    now_unix_secs: u64,
) -> Result<Option<CachedCatalogue>, CatalogueError> {
    let keys = [VerificationKey::Single(trusted.clone())];
    load_signed_catalogue_cache_with_keys(dir, &keys, min_number, now_unix_secs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalogue::BASE64;
    use base64::Engine as _;
    use ed25519_dalek::Signer as _;
    use ed25519_dalek::SigningKey;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::sync::atomic::Ordering;

    static CACHE_TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let seq = CACHE_TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let pid = std::process::id();
            let path = std::env::temp_dir().join(format!("redline-cache-test-{label}-{pid}-{seq}"));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create isolated cache temp dir");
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

    fn trusted_key(signing: &SigningKey) -> TrustedKey {
        TrustedKey {
            key_id: "dev".to_string(),
            public_key: signing.verifying_key().to_bytes(),
        }
    }

    fn signed_catalogue(signing: &SigningKey, number: u64, generated_at: &str) -> Vec<u8> {
        let payload = format!(
            r#"{{"schemaVersion":1,"generatedAt":"{generated_at}","number":{number},"status":[],"news":[],"builds":[],"listings":[]}}"#
        );
        let signature = signing.sign(payload.as_bytes());
        let encoded = BASE64.encode(signature.to_bytes());
        format!(r#"{{"payload":{payload},"signature":{{"keyId":"dev","value":"{encoded}"}}}}"#)
            .into_bytes()
    }

    #[test]
    fn save_and_load_signed_catalogue_cache_round_trip() {
        let dir = TempDir::new("roundtrip");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);
        let raw = signed_catalogue(&signing, 10, "2026-12-14T12:00:00Z");

        let saved = save_signed_catalogue_cache(dir.path(), &raw, &trusted, Some(9))
            .expect("valid signed catalogue should save");
        assert_eq!(saved.number, 10);
        assert!(dir.path().join(CATALOGUE_CACHE_FILE_NAME).is_file());
        assert!(!dir.path().join(CATALOGUE_CACHE_TEMP_FILE_NAME).exists());

        // 2026-12-14T12:00:00Z == 1_797_249_600. 1 hour later is neither stale nor expired.
        let loaded =
            load_signed_catalogue_cache(dir.path(), &trusted, Some(10), 1_797_249_600 + 3600)
                .expect("valid cache should load")
                .expect("cache file exists");
        assert_eq!(loaded.catalogue.number, 10);
        assert!(!loaded.stale);
        assert!(!loaded.expired_for_downloads);
    }

    #[test]
    fn load_returns_none_when_missing() {
        let dir = TempDir::new("missing");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);

        let loaded = load_signed_catalogue_cache(dir.path(), &trusted, None, 1_797_249_600)
            .expect("missing cache should return None");
        assert!(loaded.is_none());
    }

    #[test]
    fn rejects_tampered_signature_on_save_and_load() {
        let dir = TempDir::new("tampered");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);
        let valid = signed_catalogue(&signing, 10, "2026-12-14T12:00:00Z");
        save_signed_catalogue_cache(dir.path(), &valid, &trusted, None).expect("save valid");

        let tampered = String::from_utf8(valid)
            .expect("utf8")
            .replace("\"number\":10", "\"number\":11")
            .into_bytes();

        // Saving tampered bytes must fail and preserve the existing valid cache.
        let save_err = save_signed_catalogue_cache(dir.path(), &tampered, &trusted, Some(10))
            .expect_err("tampered save must fail");
        assert!(matches!(save_err, CatalogueError::BadSignature));

        let still_valid =
            load_signed_catalogue_cache(dir.path(), &trusted, Some(10), 1_797_249_600)
                .expect("existing valid cache untouched")
                .expect("cache exists");
        assert_eq!(still_valid.catalogue.number, 10);

        // Tampering the file directly on disk must be refused on load.
        fs::write(dir.path().join(CATALOGUE_CACHE_FILE_NAME), &tampered).expect("tamper on disk");
        let load_err = load_signed_catalogue_cache(dir.path(), &trusted, None, 1_797_249_600)
            .expect_err("tampered cache must fail on load");
        assert!(matches!(load_err, CatalogueError::BadSignature));
    }

    #[test]
    fn rejects_lower_catalogue_number_on_save_and_load() {
        let dir = TempDir::new("rollback");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);

        let newer = signed_catalogue(&signing, 15, "2026-12-14T12:00:00Z");
        save_signed_catalogue_cache(dir.path(), &newer, &trusted, None).expect("save #15");

        let older = signed_catalogue(&signing, 14, "2026-12-13T12:00:00Z");
        let save_err = save_signed_catalogue_cache(dir.path(), &older, &trusted, Some(15))
            .expect_err("lower number save must fail");
        assert!(matches!(
            save_err,
            CatalogueError::OldCatalogue { seen: 15, got: 14 }
        ));

        // Existing cache must still be #15.
        let loaded = load_signed_catalogue_cache(dir.path(), &trusted, Some(15), 1_797_249_600)
            .expect("load #15")
            .expect("cache exists");
        assert_eq!(loaded.catalogue.number, 15);

        // Even if an older valid signed file is placed on disk, loading with min_number 15 refuses it.
        fs::write(dir.path().join(CATALOGUE_CACHE_FILE_NAME), &older).expect("write #14");
        let load_err = load_signed_catalogue_cache(dir.path(), &trusted, Some(15), 1_797_249_600)
            .expect_err("lower number load must fail");
        assert!(matches!(
            load_err,
            CatalogueError::OldCatalogue { seen: 15, got: 14 }
        ));
    }

    #[test]
    fn reports_stale_after_24h_and_expired_after_30d() {
        let dir = TempDir::new("age-flags");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);
        let generated_at = "2026-12-14T12:00:00Z";
        let generated_secs: u64 = 1_797_249_600;
        let raw = signed_catalogue(&signing, 1, generated_at);
        save_signed_catalogue_cache(dir.path(), &raw, &trusted, None).expect("save");

        // Exactly 24h old -> not stale, not expired.
        let at_24h = load_signed_catalogue_cache(
            dir.path(),
            &trusted,
            None,
            generated_secs + STALE_CATALOGUE_SECS,
        )
        .expect("load at 24h")
        .expect("exists");
        assert!(!at_24h.stale);
        assert!(!at_24h.expired_for_downloads);

        // 24h + 1s -> stale, still valid for downloads.
        let past_24h = load_signed_catalogue_cache(
            dir.path(),
            &trusted,
            None,
            generated_secs + STALE_CATALOGUE_SECS + 1,
        )
        .expect("load past 24h")
        .expect("exists");
        assert!(past_24h.stale);
        assert!(!past_24h.expired_for_downloads);

        // Exactly 30d old -> stale, still valid for downloads.
        let at_30d = load_signed_catalogue_cache(
            dir.path(),
            &trusted,
            None,
            generated_secs + EXPIRED_CATALOGUE_SECS,
        )
        .expect("load at 30d")
        .expect("exists");
        assert!(at_30d.stale);
        assert!(!at_30d.expired_for_downloads);

        // 30d + 1s -> stale AND expired for downloads.
        let past_30d = load_signed_catalogue_cache(
            dir.path(),
            &trusted,
            None,
            generated_secs + EXPIRED_CATALOGUE_SECS + 1,
        )
        .expect("load past 30d")
        .expect("exists");
        assert!(past_30d.stale);
        assert!(past_30d.expired_for_downloads);

        // Unparseable timestamp is treated as both stale and expired.
        assert_eq!(
            catalogue_age_flags("not-a-date", generated_secs),
            (true, true)
        );
    }

    #[test]
    fn rejects_oversized_cache_file() {
        let dir = TempDir::new("oversized");
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let trusted = trusted_key(&signing);
        let file = fs::File::create(dir.path().join(CATALOGUE_CACHE_FILE_NAME))
            .expect("create oversized file");
        file.set_len(MAX_CATALOGUE_BYTES + 1)
            .expect("set oversized length");

        let err = load_signed_catalogue_cache(dir.path(), &trusted, None, 1_797_249_600)
            .expect_err("oversized cache must fail");
        assert!(matches!(err, CatalogueError::Malformed(_)));
    }
}
