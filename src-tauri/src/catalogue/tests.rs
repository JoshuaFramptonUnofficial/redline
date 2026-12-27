use super::*;
use ed25519_dalek::Signer;
use ed25519_dalek::SigningKey;

fn trusted_key_for(signing: &SigningKey) -> TrustedKey {
    TrustedKey {
        key_id: "dev".to_string(),
        public_key: signing.verifying_key().to_bytes(),
    }
}

/// Builds the envelope exactly the way the server does: one line of string
/// concatenation, no spaces around the payload text.
fn envelope_with_signature_value(
    payload_text: &str,
    key_id: &str,
    signature_value: &str,
) -> String {
    let mut envelope = String::new();
    envelope.push_str("{\"payload\":");
    envelope.push_str(payload_text);
    envelope.push_str(",\"signature\":{\"keyId\":\"");
    envelope.push_str(key_id);
    envelope.push_str("\",\"value\":\"");
    envelope.push_str(signature_value);
    envelope.push_str("\"}}");
    envelope
}

fn signed_envelope(signing: &SigningKey, payload_text: &str, key_id: &str) -> String {
    let signature = signing.sign(payload_text.as_bytes());
    envelope_with_signature_value(payload_text, key_id, &BASE64.encode(signature.to_bytes()))
}

fn payload_with_number(number: u64) -> String {
    format!(
        r#"{{"schemaVersion":1,"generatedAt":"2026-12-13T12:00:00Z","number":{number},"status":[],"news":[],"builds":[],"listings":[]}}"#
    )
}

/// A catalogue covering every field: all three listing kinds, both pulled
/// reasons, optional parts, start files, and one of each status level.
fn full_payload_text() -> String {
    [
        r#"{"schemaVersion":1,"generatedAt":"2026-12-13T12:00:00Z","number":7,"status":["#,
        r#"{"level":"info","message":"Everything is running normally.","until":null},"#,
        r#"{"level":"warning","message":"The mod server may be slow tonight.","until":"2026-12-14T06:00:00Z"},"#,
        r#"{"level":"critical","message":"Downloads are turned off for now.","until":null}],"news":["#,
        r#"{"id":"winter-update","title":"The winter update is here","date":"2026-12-01","picture":"https://redline.example/winter.png","body":"Eleven mods joined the list."},"#,
        r#"{"id":"retirement","title":"Farewell to an old friend","date":"2026-11-20","picture":null,"body":"One retired mod moved to the archive."}],"builds":["#,
        r#"{"build":26369083,"date":"2024-05-14","label":null},"#,
        r#"{"build":27446070,"date":"2024-11-05","label":null},"#,
        r#"{"build":28593306,"date":"2025-06-10","label":"Current"}],"listings":["#,
        r#"{"id":"legacy05.module3-active-26369083","kind":"mod","category":"Missions","title":"Module 3: The Awakening","creator":"The original team","description":"The classic mission episode, remade.","coOwners":[],"screenshots":["https://redline.example/module-3-a.png","https://redline.example/module-3-b.png"],"parts":[],"addons":[],"donationLink":null,"brokenForBuilds":[27446070],"versions":["#,
        r#"{"version":"2.2.1","gameBuild":26369083,"date":"2025-01-15","notes":"Fixed the crash on load.","bundleSha256":"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef","sizeBytes":18491323,"fileUrl":"https://redline.example/module-3-2.2.1.zip","fallbackUrl":null,"pulled":null,"notWorkingOn":[28593306]},"#,
        r#"{"version":"2.1.0","gameBuild":26369083,"date":"2024-09-02","notes":"The first wide release.","bundleSha256":"fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210","sizeBytes":17744412,"fileUrl":"https://redline.example/module-3-2.1.0.zip","fallbackUrl":"https://mirror.redline.example/module-3-2.1.0.zip","pulled":"removed","notWorkingOn":[]}]},"#,
        r#"{"id":"legacy05.pack-community-favourites","kind":"pack","category":"Collections","title":"Community Favourites","creator":"The Redline packing team","description":"A hand-picked set of favourites.","coOwners":["Pack Curator","Second Curator"],"screenshots":[],"parts":["#,
        r#"{"modId":"legacy05.module3-active-26369083","required":true},"#,
        r#"{"modId":"legacy05.module1-classic-1111","required":false}],"addons":[],"donationLink":"https://redline.example/donate","brokenForBuilds":[],"versions":["#,
        r#"{"version":"1.0.0","gameBuild":28593306,"date":"2025-11-30","notes":"The first pack.","bundleSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sizeBytes":900,"fileUrl":"https://redline.example/pack-1.0.0.zip","fallbackUrl":null,"pulled":"unsafe","notWorkingOn":[]}]},"#,
        r#"{"id":"legacy05.tool-launcher-helper","kind":"tool","category":"Utilities","title":"Launcher Helper","creator":"The helper author","description":"Starts tools with the right files.","coOwners":[],"screenshots":[],"parts":[],"addons":[],"donationLink":null,"brokenForBuilds":[],"versions":["#,
        r#"{"version":"0.4.2","gameBuild":28593306,"date":"2025-12-01","notes":"Starts any tool.","bundleSha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","sizeBytes":42100,"fileUrl":"https://redline.example/helper-0.4.2.zip","fallbackUrl":null,"pulled":null,"notWorkingOn":[],"startFile":"bin/helper.exe"}]},"#,
        r#"{"id":"legacy05.tool-plain-unpacker","kind":"tool","category":"Utilities","title":"Plain Unpacker","creator":"The helper author","description":"Unpacks bundles by hand.","coOwners":[],"screenshots":[],"parts":[],"addons":[],"donationLink":null,"brokenForBuilds":[],"versions":["#,
        r#"{"version":"1.1.0","gameBuild":28593306,"date":"2025-10-19","notes":"Simple unpacking.","bundleSha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","sizeBytes":30011,"fileUrl":"https://redline.example/unpacker-1.1.0.zip","fallbackUrl":null,"pulled":null,"notWorkingOn":[]}]}]}"#,
    ]
    .concat()
}

#[test]
fn good_signature_accepts_every_field() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let payload_text = full_payload_text();
    let envelope = signed_envelope(&signing, &payload_text, "dev");

    let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();

    assert_eq!(catalogue.schema_version, 1);
    assert_eq!(catalogue.generated_at, "2026-12-13T12:00:00Z");
    assert_eq!(catalogue.number, 7);

    assert_eq!(catalogue.status.len(), 3);
    assert_eq!(catalogue.status[0].level, StatusLevel::Info);
    assert_eq!(catalogue.status[0].until, None);
    assert_eq!(catalogue.status[1].level, StatusLevel::Warning);
    assert_eq!(
        catalogue.status[1].until,
        Some("2026-12-14T06:00:00Z".to_string())
    );
    assert_eq!(catalogue.status[2].level, StatusLevel::Critical);

    assert_eq!(catalogue.news.len(), 2);
    assert_eq!(
        catalogue.news[0].picture.as_deref(),
        Some("https://redline.example/winter.png")
    );
    assert_eq!(catalogue.news[1].picture, None);
    assert_eq!(catalogue.news[1].date, "2026-11-20");

    assert_eq!(catalogue.builds.len(), 3);
    assert_eq!(catalogue.builds[0].build, 26369083);
    assert_eq!(catalogue.builds[2].label.as_deref(), Some("Current"));

    assert_eq!(catalogue.listings.len(), 4);

    let module3 = &catalogue.listings[0];
    assert_eq!(module3.id, "legacy05.module3-active-26369083");
    assert_eq!(module3.kind, ListingKind::Mod);
    assert!(module3.co_owners.is_empty());
    assert_eq!(module3.screenshots.len(), 2);
    assert!(module3.parts.is_empty());
    assert!(module3.addons.is_empty());
    assert_eq!(module3.donation_link, None);
    assert_eq!(module3.broken_for_builds, vec![27446070]);
    assert_eq!(module3.versions.len(), 2);
    assert_eq!(module3.versions[0].version, "2.2.1");
    assert_eq!(module3.versions[0].size_bytes, 18491323);
    assert_eq!(module3.versions[0].fallback_url, None);
    assert_eq!(module3.versions[0].pulled, None);
    assert_eq!(module3.versions[0].not_working_on, vec![28593306]);
    assert!(module3.versions[0].is_broken_on(28593306));
    assert!(!module3.versions[0].is_broken_on(28593307));
    assert_eq!(module3.versions[0].start_file, None);
    assert_eq!(module3.versions[1].pulled, Some(PulledReason::Removed));
    assert_eq!(
        module3.versions[1].fallback_url.as_deref(),
        Some("https://mirror.redline.example/module-3-2.1.0.zip")
    );

    let pack = &catalogue.listings[1];
    assert_eq!(pack.kind, ListingKind::Pack);
    assert_eq!(
        pack.co_owners,
        vec!["Pack Curator".to_string(), "Second Curator".to_string()]
    );
    assert_eq!(pack.parts.len(), 2);
    assert_eq!(pack.parts[0].mod_id, "legacy05.module3-active-26369083");
    assert!(pack.parts[0].required);
    assert!(!pack.parts[1].required);
    assert_eq!(
        pack.donation_link.as_deref(),
        Some("https://redline.example/donate")
    );
    assert_eq!(pack.versions[0].pulled, Some(PulledReason::Unsafe));

    let helper = &catalogue.listings[2];
    assert_eq!(helper.kind, ListingKind::Tool);
    assert_eq!(
        helper.versions[0].start_file.as_deref(),
        Some("bin/helper.exe")
    );

    let unpacker = &catalogue.listings[3];
    assert_eq!(unpacker.kind, ListingKind::Tool);
    assert_eq!(unpacker.versions[0].start_file, None);

    // Serialising back gives the same JSON value as the payload went in with.
    let payload_value: serde_json::Value = serde_json::from_str(&payload_text).unwrap();
    let round_trip = serde_json::to_value(&catalogue).unwrap();
    assert_eq!(round_trip, payload_value);
}

#[test]
fn one_changed_byte_is_refused() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(7), "dev");
    let tampered = envelope.replace("\"number\":7", "\"number\":8");
    assert_ne!(tampered, envelope);

    let error = parse_and_verify(tampered.as_bytes(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::BadSignature));
}

#[test]
fn another_key_is_refused() {
    let trusted_signing = SigningKey::from_bytes(&[1u8; 32]);
    let impostor = SigningKey::from_bytes(&[2u8; 32]);
    let trusted = trusted_key_for(&trusted_signing);
    let envelope = signed_envelope(&impostor, &payload_with_number(7), "dev");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::BadSignature));
}

#[test]
fn another_key_id_is_refused() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(7), "someone-else");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    match error {
        CatalogueError::UntrustedKey { expected, got } => {
            assert_eq!(expected, "dev");
            assert_eq!(got, "someone-else");
        }
        other => panic!("expected UntrustedKey, got {other:?}"),
    }
}

#[test]
fn an_older_catalogue_is_refused() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(5), "dev");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, Some(6)).unwrap_err();
    match error {
        CatalogueError::OldCatalogue { seen, got } => {
            assert_eq!(seen, 6);
            assert_eq!(got, 5);
        }
        other => panic!("expected OldCatalogue, got {other:?}"),
    }
}

#[test]
fn the_same_catalogue_again_is_accepted() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(5), "dev");

    let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, Some(5)).unwrap();
    assert_eq!(catalogue.number, 5);
}

#[test]
fn a_missing_field_is_malformed() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let payload_text =
        r#"{"schemaVersion":1,"number":7,"status":[],"news":[],"builds":[],"listings":[]}"#;
    let envelope = signed_envelope(&signing, payload_text, "dev");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    match error {
        CatalogueError::Malformed(message) => {
            assert!(message.contains("generatedAt"), "message was: {message}");
        }
        other => panic!("expected Malformed, got {other:?}"),
    }
}

#[test]
fn a_wrong_kind_is_malformed() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let payload_text = r#"{"schemaVersion":1,"generatedAt":"2026-12-13T12:00:00Z","number":"seven","status":[],"news":[],"builds":[],"listings":[]}"#;
    let envelope = signed_envelope(&signing, payload_text, "dev");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::Malformed(_)));
}

#[test]
fn a_newer_schema_is_refused() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let payload_text = r#"{"schemaVersion":2,"generatedAt":"2026-12-13T12:00:00Z","number":7,"status":[],"news":[],"builds":[],"listings":[]}"#;
    let envelope = signed_envelope(&signing, payload_text, "dev");

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    match error {
        CatalogueError::UnsupportedSchema(found) => assert_eq!(found, 2),
        other => panic!("expected UnsupportedSchema, got {other:?}"),
    }
}

#[test]
fn a_signature_of_the_wrong_length_is_refused() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let short_signature = BASE64.encode([0u8; 32]);
    let envelope = envelope_with_signature_value(&payload_with_number(7), "dev", &short_signature);

    let error = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::BadSignature));
}

#[test]
fn mod_id_validation_accepts_valid_ids() {
    assert!(is_valid_mod_id("abc"));
    assert!(is_valid_mod_id("legacy05.module3-active-26369083"));
    assert!(is_valid_mod_id("a_b-c.09"));
    assert!(is_valid_mod_id("com0"));
    assert!(is_valid_mod_id("com10"));
    assert!(is_valid_mod_id("lpt0"));
    assert!(is_valid_mod_id("console"));
    assert!(is_valid_mod_id("mod.con"));
    assert!(is_valid_mod_id(&"a".repeat(96)));
}

#[test]
fn mod_id_validation_rejects_bad_lengths_chars_and_dots() {
    assert!(!is_valid_mod_id(""));
    assert!(!is_valid_mod_id("ab"));
    assert!(!is_valid_mod_id(&"a".repeat(97)));
    assert!(!is_valid_mod_id("Abc"));
    assert!(!is_valid_mod_id("legacy05.Mod"));
    assert!(!is_valid_mod_id("mod id"));
    assert!(!is_valid_mod_id("a/b"));
    assert!(!is_valid_mod_id(r"a\b"));
    assert!(!is_valid_mod_id("a:b"));
    assert!(!is_valid_mod_id("mod-é"));
    assert!(!is_valid_mod_id(".abc"));
    assert!(!is_valid_mod_id("abc."));
    assert!(!is_valid_mod_id("a..b"));
    assert!(!is_valid_mod_id("..."));
}

#[test]
fn mod_id_validation_rejects_windows_reserved_device_names() {
    let reserved = [
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    for name in reserved {
        assert!(!is_valid_mod_id(name), "should reject {name}");
        let dotted = format!("{name}.mod");
        assert!(!is_valid_mod_id(&dotted), "should reject {dotted}");
        let upper = name.to_ascii_uppercase();
        assert!(!is_valid_mod_id(&upper), "should reject {upper}");
    }
}

struct TempDir {
    path: std::path::PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        use std::sync::atomic::AtomicU64;
        use std::sync::atomic::Ordering;

        static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("redline-catalogue-test-{label}-{pid}-{id}"));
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
fn cached_catalogue_loads_valid_signed_file() {
    let dir = TempDir::new("valid");
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &full_payload_text(), "dev");
    fs::write(dir.path().join(CACHE_FILE_NAME), envelope).expect("write cache");

    let loaded = load_cached_catalogue(dir.path(), &trusted, Some(7))
        .expect("valid cache should verify")
        .expect("cache file exists");
    assert_eq!(loaded.number, 7);
    assert_eq!(loaded.listings.len(), 4);
}

#[test]
fn cached_catalogue_returns_none_when_missing() {
    let dir = TempDir::new("missing");
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);

    let loaded =
        load_cached_catalogue(dir.path(), &trusted, None).expect("missing cache should not error");
    assert!(loaded.is_none());
}

#[test]
fn cached_catalogue_rejects_tampered_file() {
    let dir = TempDir::new("tampered");
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(7), "dev");
    let tampered = envelope.replace("\"number\":7", "\"number\":8");
    fs::write(dir.path().join(CACHE_FILE_NAME), tampered).expect("write tampered cache");

    let error = load_cached_catalogue(dir.path(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::BadSignature));
}

#[test]
fn cached_catalogue_rejects_older_number() {
    let dir = TempDir::new("older");
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let envelope = signed_envelope(&signing, &payload_with_number(5), "dev");
    fs::write(dir.path().join(CACHE_FILE_NAME), envelope).expect("write older cache");

    let error = load_cached_catalogue(dir.path(), &trusted, Some(6)).unwrap_err();
    assert!(matches!(
        error,
        CatalogueError::OldCatalogue { seen: 6, got: 5 }
    ));
}

#[test]
fn cached_catalogue_rejects_oversized_file() {
    let dir = TempDir::new("oversized");
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let file = fs::File::create(dir.path().join(CACHE_FILE_NAME)).expect("create oversized cache");
    file.set_len(MAX_CATALOGUE_BYTES + 1)
        .expect("set oversized length");

    let error = load_cached_catalogue(dir.path(), &trusted, None).unwrap_err();
    assert!(matches!(error, CatalogueError::Malformed(_)));
}

#[cfg(dev)]
#[test]
fn dev_browse_fixture_verifies_and_holds_only_project_05_revive() {
    let catalogue = dev_catalogue::load_dev_catalogue().expect("dev-browse.json should verify");
    assert_eq!(catalogue.schema_version, 1);
    assert_eq!(catalogue.listings.len(), 1);
    assert_eq!(catalogue.listings[0].id, "legacy05.module3-active-26369083");
    assert_eq!(catalogue.listings[0].title, "Project 05 Revive");
    assert!(is_valid_mod_id(&catalogue.listings[0].id));
    let video = catalogue.listings[0]
        .video
        .as_ref()
        .expect("a placeholder video");
    assert!(is_valid_youtube_id(&video.youtube_id));
    assert_eq!(video.thumbnail, None);
    let builds: Vec<u64> = catalogue.builds.iter().map(|entry| entry.build).collect();
    assert_eq!(builds, vec![26_369_083, 26_748_874, 27_174_492]);
}

fn master_signed_envelope(
    master: &SigningKey,
    server: &SigningKey,
    key_id: &str,
    auth_key_id: &str,
    not_before: &str,
    not_after: &str,
    payload_text: &str,
) -> String {
    let server_pub = BASE64.encode(server.verifying_key().to_bytes());
    let auth_msg =
        format!("{SERVER_KEY_AUTH_DOMAIN}\n{auth_key_id}\n{server_pub}\n{not_before}\n{not_after}");
    let master_sig = BASE64.encode(master.sign(auth_msg.as_bytes()).to_bytes());
    let payload_sig = BASE64.encode(server.sign(payload_text.as_bytes()).to_bytes());
    format!(
        r#"{{"payload":{payload_text},"signature":{{"keyId":"{key_id}","value":"{payload_sig}","authorization":{{"keyId":"{auth_key_id}","publicKey":"{server_pub}","notBefore":"{not_before}","notAfter":"{not_after}","masterSignature":"{master_sig}"}}}}}}"#
    )
}

#[test]
fn master_chain_accepts_valid_quarterly_server_key() {
    let master = SigningKey::from_bytes(&[10u8; 32]);
    let server = SigningKey::from_bytes(&[20u8; 32]);
    let trusted_master = MasterTrustedKey {
        public_key: master.verifying_key().to_bytes(),
    };
    let envelope = master_signed_envelope(
        &master,
        &server,
        "server-2026q4",
        "server-2026q4",
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
        &payload_with_number(3),
    );

    // 2026-12-14T12:00:00Z == 1_797_249_600
    let catalogue =
        parse_and_verify_with_master(envelope.as_bytes(), &trusted_master, Some(2), 1_797_249_600)
            .expect("valid quarterly server key chain should pass");
    assert_eq!(catalogue.number, 3);
}

#[test]
fn master_chain_rejects_expired_overlong_mismatched_and_tampered_certs() {
    let master = SigningKey::from_bytes(&[10u8; 32]);
    let other_master = SigningKey::from_bytes(&[99u8; 32]);
    let server = SigningKey::from_bytes(&[20u8; 32]);
    let trusted_master = MasterTrustedKey {
        public_key: master.verifying_key().to_bytes(),
    };
    let now_secs: u64 = 1_797_249_600; // 2026-12-14T12:00:00Z

    // Expired cert (ended 2026-12-10).
    let expired = master_signed_envelope(
        &master,
        &server,
        "server-2026q3",
        "server-2026q3",
        "2026-09-15T00:00:00Z",
        "2026-12-10T00:00:00Z",
        &payload_with_number(1),
    );
    assert!(matches!(
        parse_and_verify_with_master(expired.as_bytes(), &trusted_master, None, now_secs),
        Err(CatalogueError::ExpiredKey { .. })
    ));

    // Over 100-day validity window.
    let overlong = master_signed_envelope(
        &master,
        &server,
        "server-long",
        "server-long",
        "2026-12-01T00:00:00Z",
        "2027-06-01T00:00:00Z",
        &payload_with_number(1),
    );
    assert!(matches!(
        parse_and_verify_with_master(overlong.as_bytes(), &trusted_master, None, now_secs),
        Err(CatalogueError::Malformed(_))
    ));

    // Mismatched keyId between envelope signature and authorization.
    let mismatched = master_signed_envelope(
        &master,
        &server,
        "server-2026q4",
        "server-other",
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
        &payload_with_number(1),
    );
    assert!(matches!(
        parse_and_verify_with_master(mismatched.as_bytes(), &trusted_master, None, now_secs),
        Err(CatalogueError::UntrustedKey { .. })
    ));

    // Signed by a different master key.
    let wrong_master = master_signed_envelope(
        &other_master,
        &server,
        "server-2026q4",
        "server-2026q4",
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
        &payload_with_number(1),
    );
    assert!(matches!(
        parse_and_verify_with_master(wrong_master.as_bytes(), &trusted_master, None, now_secs),
        Err(CatalogueError::BadSignature)
    ));
}

fn overlay_payload_with_signature(signature_json: &str) -> String {
    format!(
        r#"{{"schemaVersion":1,"generatedAt":"2026-12-13T12:00:00Z","number":7,"status":[],"news":[],"builds":[],"listings":[{{"id":"slythixx.melonloader","kind":"overlay","category":"Frameworks","title":"MelonLoader","creator":"A creator","description":"Mod loader.","coOwners":[],"screenshots":[],"parts":[],"addons":[],"donationLink":null,"brokenForBuilds":[],"versions":[{{"version":"0.6.6","gameBuild":28593306,"date":"2025-12-01","notes":"","bundleSha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","sizeBytes":100,"fileUrl":"https://redline.example/ml.zip","fallbackUrl":null,"pulled":null,"notWorkingOn":[]{signature_json}}}]}}]}}"#
    )
}

#[test]
fn an_overlay_version_with_signature_paths_is_accepted_and_round_trips() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let payload_text = overlay_payload_with_signature(
        r#","signaturePaths":["version.dll","melonloader/dependencies/core.dll"]"#,
    );
    let envelope = signed_envelope(&signing, &payload_text, "dev");

    let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(
        catalogue.listings[0].versions[0].signature_paths,
        Some(vec![
            "version.dll".to_string(),
            "melonloader/dependencies/core.dll".to_string()
        ])
    );
    let payload_value: serde_json::Value = serde_json::from_str(&payload_text).unwrap();
    assert_eq!(serde_json::to_value(&catalogue).unwrap(), payload_value);
}

#[test]
fn a_catalogue_without_signature_paths_still_validates() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    for payload_text in [full_payload_text(), overlay_payload_with_signature("")] {
        let envelope = signed_envelope(&signing, &payload_text, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        for listing in &catalogue.listings {
            for version in &listing.versions {
                assert_eq!(version.signature_paths, None);
            }
        }
        // Nothing is written back for a missing field.
        let payload_value: serde_json::Value = serde_json::from_str(&payload_text).unwrap();
        assert_eq!(serde_json::to_value(&catalogue).unwrap(), payload_value);
    }
}

#[test]
fn a_listing_with_signature_paths_over_the_limits_is_left_out() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let too_many: Vec<String> = (0..65).map(|n| format!("\"f{n}.dll\"")).collect();
    let too_long = format!("\"{}\"", "x".repeat(261));
    let cases = [
        format!(r#","signaturePaths":[{}]"#, too_many.join(",")),
        format!(r#","signaturePaths":[{too_long}]"#),
        r#","signaturePaths":["Upper.dll"]"#.to_string(),
        r#","signaturePaths":["a\\b.dll"]"#.to_string(),
        r#","signaturePaths":["../escape.dll"]"#.to_string(),
        r#","signaturePaths":["/abs.dll"]"#.to_string(),
        r#","signaturePaths":["a//b.dll"]"#.to_string(),
        r#","signaturePaths":["c:/x.dll"]"#.to_string(),
        r#","signaturePaths":["dir/"]"#.to_string(),
        r#","signaturePaths":[""]"#.to_string(),
    ];
    for signature_json in cases {
        let payload_text = overlay_payload_with_signature(&signature_json);
        let envelope = signed_envelope(&signing, &payload_text, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert!(
            catalogue.listings.len() < listing_count(&payload_text),
            "{signature_json:.60} should leave its listing out"
        );
    }

    let sixty_four: Vec<String> = (0..64).map(|n| format!("\"f{n}.dll\"")).collect();
    let payload_text =
        overlay_payload_with_signature(&format!(r#","signaturePaths":[{}]"#, sixty_four.join(",")));
    let envelope = signed_envelope(&signing, &payload_text, "dev");
    assert!(parse_and_verify(envelope.as_bytes(), &trusted, None).is_ok());
}

fn payload_with_video(video_json: &str) -> String {
    let base = overlay_payload_with_signature("");
    base.replacen(
        r#""brokenForBuilds":[],"versions""#,
        &format!(r#""brokenForBuilds":[]{video_json},"versions""#),
        1,
    )
}

const FILES_PICS: &str = "https://files.wotwmods.download/pics";

#[test]
fn a_listing_video_is_accepted_and_round_trips() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    for video_json in [
        format!(
            r#","video":{{"youtubeId":"dQw4w9WgXcQ","title":"A trailer","thumbnail":"{FILES_PICS}/slythixx.melonloader/video.webp"}}"#
        ),
        r#","video":{"youtubeId":"a_b-c1D2e3F","title":null,"thumbnail":null}"#.to_string(),
    ] {
        let payload_text = payload_with_video(&video_json);
        assert!(payload_text.contains("youtubeId"));
        let envelope = signed_envelope(&signing, &payload_text, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert!(catalogue.listings[0].video.is_some());
        let payload_value: serde_json::Value = serde_json::from_str(&payload_text).unwrap();
        assert_eq!(serde_json::to_value(&catalogue).unwrap(), payload_value);
    }
}

#[test]
fn a_catalogue_without_a_video_still_validates() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    for payload_text in [full_payload_text(), overlay_payload_with_signature("")] {
        let envelope = signed_envelope(&signing, &payload_text, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert!(
            catalogue
                .listings
                .iter()
                .all(|listing| listing.video.is_none())
        );
        let payload_value: serde_json::Value = serde_json::from_str(&payload_text).unwrap();
        assert_eq!(serde_json::to_value(&catalogue).unwrap(), payload_value);
    }
}

#[test]
fn a_listing_with_a_bad_video_id_or_thumbnail_host_is_left_out() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);
    let cases = [
        r#","video":{"youtubeId":"short","title":null,"thumbnail":null}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXcQx","title":null,"thumbnail":null}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXc!","title":null,"thumbnail":null}"#.to_string(),
        r#","video":{"youtubeId":"","title":null,"thumbnail":null}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXcQ","title":null,"thumbnail":"https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXcQ","title":null,"thumbnail":"https://files.wotwmods.download.evil.example/pics/a/video.webp"}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXcQ","title":null,"thumbnail":"http://files.wotwmods.download/pics/a/video.webp"}"#.to_string(),
        r#","video":{"youtubeId":"dQw4w9WgXcQ","title":null,"thumbnail":"https://files.wotwmods.download/pics/a/video.webp?x=1"}"#.to_string(),
    ];
    for video_json in cases {
        let payload_text = payload_with_video(&video_json);
        let envelope = signed_envelope(&signing, &payload_text, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert!(
            catalogue.listings.len() < listing_count(&payload_text),
            "{video_json:.90} should leave its listing out"
        );
    }
}

#[test]
fn the_video_id_and_thumbnail_rules_stand_alone() {
    assert!(is_valid_youtube_id("dQw4w9WgXcQ"));
    assert!(is_valid_youtube_id("-_-_-_-_-_-"));
    assert!(!is_valid_youtube_id("dQw4w9WgXc"));
    assert!(!is_valid_youtube_id("dQw4w9WgXcQ "));
    assert!(!is_valid_youtube_id("dQw4w9WgX\u{e9}"));
    assert!(is_valid_video_thumbnail(&format!(
        "{FILES_PICS}/x.y/video.webp"
    )));
    assert!(!is_valid_video_thumbnail(&format!("{FILES_PICS}/")));
    assert!(!is_valid_video_thumbnail(&format!(
        "{FILES_PICS}/../x.webp"
    )));
}

fn payload_with_pack_only(pack_only_json: &str) -> String {
    overlay_payload_with_signature("").replacen(
        r#""parts":[],"addons""#,
        &format!(r#""parts":[]{pack_only_json},"addons""#),
        1,
    )
}

#[test]
fn a_pack_only_listing_keeps_its_flag_and_an_ordinary_one_has_none() {
    let signing = SigningKey::from_bytes(&[1u8; 32]);
    let trusted = trusted_key_for(&signing);

    let flagged = payload_with_pack_only(r#","packOnly":true"#);
    assert!(flagged.contains("packOnly"));
    let envelope = signed_envelope(&signing, &flagged, "dev");
    let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
    assert!(catalogue.listings[0].pack_only);
    // It reaches the interface: the key is written back, not dropped.
    let payload_value: serde_json::Value = serde_json::from_str(&flagged).unwrap();
    assert_eq!(serde_json::to_value(&catalogue).unwrap(), payload_value);

    // Without the key, or written false, a listing is not pack-only and no key is written back.
    for plain in [
        overlay_payload_with_signature(""),
        payload_with_pack_only(r#","packOnly":false"#),
    ] {
        let envelope = signed_envelope(&signing, &plain, "dev");
        let catalogue = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert!(!catalogue.listings[0].pack_only);
        let written = serde_json::to_value(&catalogue).unwrap();
        assert!(written["listings"][0].get("packOnly").is_none());
    }
}

#[test]
fn release_key_list_holds_the_embedded_master_key_and_nothing_else() {
    let keys = trust::release_verification_keys();
    assert_eq!(keys.len(), 1, "a release build trusts exactly one key");
    let VerificationKey::Master(master) = &keys[0] else {
        panic!("the release key must be the offline master key");
    };
    let decoded = BASE64
        .decode(trust::CLOSED_BETA_MASTER_PUBLIC_KEY_B64)
        .expect("embedded master key is canonical base64");
    assert_eq!(decoded.len(), 32);
    assert_eq!(master.public_key.as_slice(), decoded.as_slice());
    assert!(master.public_key.iter().any(|&b| b != 0));
}

#[test]
fn release_keys_refuse_a_catalogue_authorised_by_a_different_master() {
    let other_master = SigningKey::from_bytes(&[10u8; 32]);
    let server = SigningKey::from_bytes(&[20u8; 32]);
    let envelope = master_signed_envelope(
        &other_master,
        &server,
        "server-2026q4",
        "server-2026q4",
        "2026-12-01T00:00:00Z",
        "2027-03-01T00:00:00Z",
        &payload_with_number(3),
    );
    // 2026-12-14T12:00:00Z
    let result = parse_and_verify_any(
        envelope.as_bytes(),
        &trust::release_verification_keys(),
        None,
        1_797_249_600,
    );
    assert!(matches!(result, Err(CatalogueError::BadSignature)));
}

#[test]
fn listing_labels_default_to_empty_and_reject_blank_entries() {
    let signing = SigningKey::from_bytes(&[9u8; 32]);
    let trusted = trusted_key_for(&signing);

    // Older catalogues omit `labels` altogether.
    let base_payload = full_payload_text();
    let base_envelope = signed_envelope(&signing, &base_payload, "dev");
    let base = parse_and_verify(base_envelope.as_bytes(), &trusted, None).unwrap();
    assert!(base.listings[0].labels.is_empty());

    // Present `labels` are deserialized cleanly.
    let mut with_labels: serde_json::Value = serde_json::from_str(&base_payload).unwrap();
    with_labels["listings"][0]["labels"] = serde_json::json!(["featured", "testing", "updated"]);
    let with_labels_text = serde_json::to_string(&with_labels).unwrap();
    let envelope = signed_envelope(&signing, &with_labels_text, "dev");
    let parsed = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(
        parsed.listings[0].labels,
        vec![
            "featured".to_string(),
            "testing".to_string(),
            "updated".to_string()
        ]
    );

    // A listing with an empty label is left out; the rest of the list stays.
    with_labels["listings"][0]["labels"] = serde_json::json!(["featured", "   "]);
    let bad_text = serde_json::to_string(&with_labels).unwrap();
    let bad_envelope = signed_envelope(&signing, &bad_text, "dev");
    let rest = parse_and_verify(bad_envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(rest.listings.len(), base.listings.len() - 1);
}

#[test]
fn listing_source_url_accepts_allowlisted_https_hosts_and_rejects_others() {
    let signing = SigningKey::from_bytes(&[11u8; 32]);
    let trusted = trusted_key_for(&signing);
    let base_payload = full_payload_text();

    // Absent sourceUrl defaults to None and is omitted on round-trip.
    let base_envelope = signed_envelope(&signing, &base_payload, "dev");
    let base = parse_and_verify(base_envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(base.listings[0].source_url, None);
    let base_roundtrip = serde_json::to_value(&base).unwrap();
    assert!(base_roundtrip["listings"][0].get("sourceUrl").is_none());

    for valid in [
        "https://github.com/JoshuaFramptonUnofficial/05-revive",
        "https://www.github.com/org/repo",
        "https://gitlab.com/group/subgroup/project",
        "https://www.gitlab.com/user/mod",
        "https://codeberg.org/creator/mod-repo",
    ] {
        assert!(is_valid_source_url(valid), "{valid} should be valid");
        let mut payload: serde_json::Value = serde_json::from_str(&base_payload).unwrap();
        payload["listings"][0]["sourceUrl"] = serde_json::json!(valid);
        let text = serde_json::to_string(&payload).unwrap();
        let envelope = signed_envelope(&signing, &text, "dev");
        let parsed = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert_eq!(parsed.listings[0].source_url.as_deref(), Some(valid));
    }

    for invalid in [
        "",
        "http://github.com/org/repo",
        "https://github.com",
        "https://github.com/",
        "https://evil.example/org/repo",
        "https://github.com.evil.example/org/repo",
        "https://github.com@evil.example/org/repo",
        "https://github.com:8443/org/repo",
        "https://github.com/org/../secret",
        "https://github.com/org/repo with space",
        "javascript:alert(1)",
    ] {
        assert!(!is_valid_source_url(invalid), "{invalid} should be invalid");
        let mut payload: serde_json::Value = serde_json::from_str(&base_payload).unwrap();
        payload["listings"][0]["sourceUrl"] = serde_json::json!(invalid);
        let text = serde_json::to_string(&payload).unwrap();
        let envelope = signed_envelope(&signing, &text, "dev");
        let rest = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
        assert_eq!(rest.listings.len(), base.listings.len() - 1, "{invalid}");
    }
}

/// How many listings the payload has before Redline leaves any out.
fn listing_count(payload: &str) -> usize {
    let value: serde_json::Value = serde_json::from_str(payload).unwrap();
    value["listings"].as_array().unwrap().len()
}

#[test]
fn entries_from_a_newer_server_are_skipped_and_the_rest_stays() {
    let signing = SigningKey::from_bytes(&[12u8; 32]);
    let trusted = trusted_key_for(&signing);
    let base: serde_json::Value = serde_json::from_str(&full_payload_text()).unwrap();
    let count = base["listings"].as_array().unwrap().len();

    // A kind of mod this version has never heard of.
    let mut payload = base.clone();
    let mut unknown = payload["listings"][0].clone();
    unknown["id"] = serde_json::json!("someone.new-thing");
    unknown["kind"] = serde_json::json!("hologram");
    payload["listings"].as_array_mut().unwrap().push(unknown);
    let envelope = signed_envelope(&signing, &payload.to_string(), "dev");
    let parsed = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(parsed.listings.len(), count);

    // An unknown pull reason still means that the version is never offered.
    let mut payload = base;
    payload["listings"][0]["versions"][0]["pulled"] = serde_json::json!("recalled");
    let envelope = signed_envelope(&signing, &payload.to_string(), "dev");
    let parsed = parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap();
    assert_eq!(parsed.listings.len(), count);
    assert!(parsed.listings[0].versions[0].pulled.is_some());
}

#[test]
fn a_listing_can_ask_for_a_newer_redline() {
    let signing = SigningKey::from_bytes(&[13u8; 32]);
    let trusted = trusted_key_for(&signing);
    let base: serde_json::Value = serde_json::from_str(&full_payload_text()).unwrap();
    let with = |needed: &str| {
        let mut payload = base.clone();
        payload["listings"][0]["needsRedline"] = serde_json::json!(needed);
        let envelope = signed_envelope(&signing, &payload.to_string(), "dev");
        parse_and_verify(envelope.as_bytes(), &trusted, None).unwrap()
    };

    let listing = with("0.4.0").listings.remove(0);
    assert!(listing.needs_newer_redline("0.3.1"));
    assert!(listing.needs_newer_redline("0.3.99"));
    assert!(!listing.needs_newer_redline("0.4.0"));
    assert!(!listing.needs_newer_redline("0.10.0"));
    assert!(!listing.needs_newer_redline("1.0.0"));

    let count = base["listings"].as_array().unwrap().len();
    for bad in ["", "0.4", "v0.4.0", "0.4.0-beta", "soon"] {
        assert_eq!(with(bad).listings.len(), count - 1, "{bad}");
    }
}
