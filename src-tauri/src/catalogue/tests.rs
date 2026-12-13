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
