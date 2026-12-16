//! The test catalogue every developer build is developed against has to pass the real
//! check, with the key the developer build trusts, and to keep its whole shape on the
//! way to the interface.

use base64::Engine as _;
use redline_lib::catalogue::{
    CatalogueError, ListingKind, MasterTrustedKey, TrustedKey, parse_and_verify,
    parse_and_verify_with_master,
};
use serde_json::Value;

const ENVELOPE: &str = include_str!("../../fixtures/catalogue/catalogue.json");
const DEV_PUBLIC_KEY: &str = include_str!("../../fixtures/catalogue/dev.pub");

fn dev_key(key_id: &str) -> TrustedKey {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(DEV_PUBLIC_KEY.trim())
        .expect("the test key is standard base64");
    let public_key: [u8; 32] = bytes.try_into().expect("the test key is 32 bytes");
    TrustedKey {
        key_id: key_id.to_string(),
        public_key,
    }
}

/// The payload's exact text, as it stands between the two fixed parts of the envelope.
fn payload_text() -> &'static str {
    let start = ENVELOPE
        .find("{\"payload\":")
        .expect("the envelope starts with its payload")
        + "{\"payload\":".len();
    let end = ENVELOPE
        .rfind(",\"signature\":")
        .expect("the envelope ends with its signature");
    &ENVELOPE[start..end]
}

#[test]
fn the_test_catalogue_passes_the_real_check_with_the_dev_key() {
    let catalogue = parse_and_verify(ENVELOPE.as_bytes(), &dev_key("dev"), None)
        .expect("the test catalogue is valid");

    assert_eq!(catalogue.schema_version, 1);
    assert_eq!(catalogue.number, 12);
    let current: Vec<u64> = catalogue
        .builds
        .iter()
        .filter(|build| build.label.as_deref() == Some("current"))
        .map(|build| build.build)
        .collect();
    assert_eq!(current, vec![27174492]);

    let pack = catalogue
        .listings
        .iter()
        .find(|listing| listing.kind == ListingKind::Pack)
        .expect("there is a pack");
    assert!(pack.parts.iter().any(|part| part.required));
    assert!(pack.parts.iter().any(|part| !part.required));
    // Some parts are pack-only and one is not; the flag reaches the interface (the whole-shape
    // test below proves the key survives).
    let part_flags: Vec<bool> = pack
        .parts
        .iter()
        .map(|part| {
            catalogue
                .listings
                .iter()
                .find(|listing| listing.id == part.mod_id)
                .expect("a part is a listing")
                .pack_only
        })
        .collect();
    assert!(part_flags.contains(&true));
    assert!(part_flags.contains(&false));

    let tools: Vec<_> = catalogue
        .listings
        .iter()
        .filter(|listing| listing.kind == ListingKind::Tool)
        .collect();
    assert!(tools.iter().any(|tool| {
        tool.versions
            .iter()
            .any(|version| version.start_file.is_some())
    }));
    assert!(tools.iter().any(|tool| {
        tool.versions
            .iter()
            .any(|version| version.start_file.is_none())
    }));

    for listing in &catalogue.listings {
        if listing.kind != ListingKind::Tool {
            assert!(
                listing
                    .versions
                    .iter()
                    .all(|version| version.start_file.is_none()),
                "{} is not a tool and must not name a start file",
                listing.id
            );
        }
    }
}

#[test]
fn the_test_catalogue_keeps_its_whole_shape_on_the_way_to_the_interface() {
    let catalogue = parse_and_verify(ENVELOPE.as_bytes(), &dev_key("dev"), None)
        .expect("the test catalogue is valid");
    let mut as_read: Value = serde_json::from_str(payload_text()).expect("the payload is JSON");
    let as_handed_on = serde_json::to_value(&catalogue).expect("the catalogue serialises");
    // The one allowed difference: a tool whose creator named no start file has
    // `"startFile": null` in the file, and the shell leaves the key out instead.
    // The interface tells a tool by its kind, so nothing is lost.
    drop_empty_start_files(&mut as_read);
    assert_eq!(as_read, as_handed_on);
}

/// Takes `"startFile": null` out of every object in `value`.
fn drop_empty_start_files(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            if fields.get("startFile").is_some_and(Value::is_null) {
                fields.remove("startFile");
            }
            for field in fields.values_mut() {
                drop_empty_start_files(field);
            }
        }
        Value::Array(items) => {
            for item in items {
                drop_empty_start_files(item);
            }
        }
        _ => {}
    }
}

#[test]
fn the_test_catalogue_uses_every_field() {
    for field in [
        "schemaVersion",
        "generatedAt",
        "number",
        "status",
        "news",
        "builds",
        "listings",
        "level",
        "message",
        "until",
        "picture",
        "label",
        "id",
        "kind",
        "category",
        "title",
        "creator",
        "coOwners",
        "description",
        "screenshots",
        "parts",
        "addons",
        "donationLink",
        "brokenForBuilds",
        "versions",
        "version",
        "gameBuild",
        "date",
        "notes",
        "bundleSha256",
        "sizeBytes",
        "fileUrl",
        "fallbackUrl",
        "pulled",
        "notWorkingOn",
        "startFile",
        "modId",
        "required",
        "packOnly",
        "body",
    ] {
        assert!(
            ENVELOPE.contains(&format!("\"{field}\"")),
            "the field {field} is never used"
        );
    }
}

#[test]
fn the_test_catalogue_is_refused_under_another_key_id() {
    let result = parse_and_verify(ENVELOPE.as_bytes(), &dev_key("server-2026q4"), None);
    assert!(
        matches!(result, Err(CatalogueError::UntrustedKey { .. })),
        "a catalogue signed under another key id must be refused"
    );
}

#[test]
fn the_test_catalogue_is_refused_by_another_key() {
    let other = TrustedKey {
        key_id: "dev".to_string(),
        public_key: [7; 32],
    };
    let result = parse_and_verify(ENVELOPE.as_bytes(), &other, None);
    assert!(
        matches!(result, Err(CatalogueError::BadSignature)),
        "another key must not pass"
    );
}

#[test]
fn the_test_catalogue_is_refused_once_a_newer_one_was_seen() {
    let newer = parse_and_verify(ENVELOPE.as_bytes(), &dev_key("dev"), Some(13));
    assert!(matches!(
        newer,
        Err(CatalogueError::OldCatalogue { seen: 13, got: 12 })
    ));
    let same = parse_and_verify(ENVELOPE.as_bytes(), &dev_key("dev"), Some(12));
    assert!(same.is_ok(), "the same catalogue again is accepted");
}

#[test]
fn a_changed_test_catalogue_is_refused() {
    let changed = ENVELOPE.replacen("\"schemaVersion\":1", "\"schemaVersion\":2", 1);
    assert_ne!(changed, ENVELOPE, "the test must change the payload");
    let result = parse_and_verify(changed.as_bytes(), &dev_key("dev"), None);
    assert!(
        matches!(result, Err(CatalogueError::BadSignature)),
        "a changed payload must not pass"
    );
}

#[test]
fn external_signed_catalogue_verifies_unchanged_when_env_provided() {
    let Ok(file_path) = std::env::var("REDLINE_TEST_CATALOGUE_FILE") else {
        return;
    };
    let raw = std::fs::read(&file_path).expect("read external signed catalogue");
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock")
        .as_secs();

    let catalogue = if let Ok(master_b64) = std::env::var("REDLINE_TEST_MASTER_PUB") {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(master_b64.trim())
            .expect("master pub base64");
        let master = MasterTrustedKey {
            public_key: bytes.try_into().expect("master pub 32 bytes"),
        };
        let verified = parse_and_verify_with_master(&raw, &master, None, now_secs)
            .expect("external master-chained catalogue must verify unchanged");

        // Rollback check: a higher seen number must reject it.
        let rollback =
            parse_and_verify_with_master(&raw, &master, Some(verified.number + 1), now_secs);
        assert!(matches!(rollback, Err(CatalogueError::OldCatalogue { .. })));

        // Tamper check: flipping a single byte in the payload must fail signature verification.
        let tampered = String::from_utf8(raw.clone()).expect("utf8").replacen(
            "\"schemaVersion\":1",
            "\"schemaVersion\":2",
            1,
        );
        let tamper_err = parse_and_verify_with_master(tampered.as_bytes(), &master, None, now_secs);
        assert!(matches!(tamper_err, Err(CatalogueError::BadSignature)));

        verified
    } else {
        let verified = parse_and_verify(&raw, &dev_key("dev"), None)
            .expect("external dev-signed catalogue must verify unchanged");

        let rollback = parse_and_verify(&raw, &dev_key("dev"), Some(verified.number + 1));
        assert!(matches!(rollback, Err(CatalogueError::OldCatalogue { .. })));

        let tampered = String::from_utf8(raw.clone()).expect("utf8").replacen(
            "\"schemaVersion\":1",
            "\"schemaVersion\":2",
            1,
        );
        let tamper_err = parse_and_verify(tampered.as_bytes(), &dev_key("dev"), None);
        assert!(matches!(tamper_err, Err(CatalogueError::BadSignature)));

        verified
    };

    assert_eq!(catalogue.schema_version, 1);
    assert!(catalogue.number >= 1);
    let revive = catalogue
        .listings
        .iter()
        .find(|listing| listing.id == "legacy05.module3-active-26369083")
        .expect("Project 05 Revive listing must be present");
    assert_eq!(revive.title, "Project 05 Revive");
    assert_eq!(revive.versions.len(), 1);
    assert_eq!(revive.versions[0].version, "2.2.1");
    assert_eq!(revive.versions[0].size_bytes, 826_446_301);
}
