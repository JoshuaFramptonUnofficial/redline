//! Isolated unit and integration tests for `mods/`.
//!
//! Every test runs strictly inside a temporary directory and never touches the
//! user's real `LocalLow\FlipSwitch Games\War of the Worlds` folder.

use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::net::TcpListener;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::thread;

use sha2::Digest as _;
use sha2::Sha256;
use zip::CompressionMethod;
use zip::write::SimpleFileOptions;

use crate::catalogue::Catalogue;
use crate::catalogue::GameBuild;
use crate::catalogue::Listing;
use crate::catalogue::ListingKind;
use crate::catalogue::Version;
use crate::state;
use crate::state::LauncherState;

use super::CloseGameResult;
use super::DefenderPreference;
use super::InstallModResult;
use super::InstallProgressEvent;
use super::InstallStage;
use super::InstalledModInfo;
use super::InstalledModsSnapshot;
use super::MANUAL_LAUNCH_MESSAGE;
use super::ModActionResult;
use super::build_installed_snapshot;
use super::defender::DEFENDER_THREAT_MESSAGE;
use super::defender::DEFENDER_UNAVAILABLE_NOTICE;
use super::defender::DefenderOutcome;
use super::defender::interpret_exit_code;
use super::installer::BLOCKED_HASH_MESSAGE;
use super::installer::DefenderScannerFn;
use super::installer::HostPolicy;
use super::installer::InstallPipelineOutcome;
use super::installer::LISTING_MISMATCH_MESSAGE;
use super::installer::NEWER_BUILD_MESSAGE;
use super::installer::RECORD_MISMATCH_MESSAGE;
use super::installer::STALE_CATALOGUE_MESSAGE;
use super::installer::install_mod_into_dirs;
use super::installer::is_catalogue_within_30_days;
use super::installer::validate_download_url;
use super::launch_steam_game;
use super::profile::ModProfile;
use super::profile::UNKNOWN_PROFILE_ERROR;
use super::profile::apply_set_enabled;
use super::profile::read_profile;
use super::profile::write_profile;
use super::remove_mod_in_dir;
use super::scanner::ModManifest;
use super::scanner::collect_duplicate_ids;
use super::scanner::ensure_not_reparse_point;
use super::scanner::is_reparse_point;
use super::scanner::mods_dir_for;
use super::scanner::profile_path_for;
use super::scanner::read_manifest_from_archive;
use super::scanner::read_manifest_from_folder;
use super::scanner::scan_mods_dir;
use super::set_mod_enabled_in_dir;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("redline-mods-test-{label}-{pid}-{seq}"));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create isolated temp dir");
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

fn manifest(id: &str, format_version: u32, slot: &str, content_profile_id: &str) -> ModManifest {
    ModManifest {
        format_version,
        id: id.to_string(),
        display_name: format!("Display {id}"),
        version: "1.0.0".to_string(),
        author: "Tester".to_string(),
        slot: slot.to_string(),
        content_profile_id: content_profile_id.to_string(),
        unity_version: "2022.3.0f1".to_string(),
        bundle_sha256: String::new(),
        game_build: Some(27_174_492),
    }
}

fn build_wotwmod_bytes(manifest_json: &str, extra_payload: &[u8]) -> Vec<u8> {
    let cursor = std::io::Cursor::new(Vec::new());
    let mut writer = zip::ZipWriter::new(cursor);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer
        .start_file("mod.json", options)
        .expect("start mod.json");
    writer
        .write_all(manifest_json.as_bytes())
        .expect("write mod.json");
    writer
        .start_file("content.wotw", options)
        .expect("start content.wotw");
    writer.write_all(extra_payload).expect("write content.wotw");
    writer.finish().expect("finish zip").into_inner()
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn run_async<F: std::future::Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build test tokio runtime")
        .block_on(future)
}

#[derive(Clone)]
struct MockResponse {
    status_line: &'static str,
    body: Vec<u8>,
}

/// Spawns a single-purpose loopback HTTP server that routes by request path.
fn spawn_mock_http_server(
    routes: Vec<(String, MockResponse)>,
    max_requests: usize,
) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test server");
    let addr = listener.local_addr().expect("server local addr");
    let base_url = format!("http://{addr}");

    let handle = thread::spawn(move || {
        for _ in 0..max_requests {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut req_buf = [0u8; 4096];
            let read_len = stream.read(&mut req_buf).unwrap_or(0);
            let req_str = String::from_utf8_lossy(&req_buf[..read_len]);
            let req_path = req_str
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");

            let response = routes
                .iter()
                .find(|(path, _)| path == req_path)
                .map(|(_, resp)| resp.clone())
                .unwrap_or(MockResponse {
                    status_line: "404 Not Found",
                    body: b"not found".to_vec(),
                });

            let header = format!(
                "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                response.status_line,
                response.body.len()
            );
            let _ = stream.write_all(header.as_bytes());
            let _ = stream.write_all(&response.body);
            let _ = stream.flush();
        }
    });

    (base_url, handle)
}

fn test_catalogue(generated_at: &str, mod_id: &str, version: Version) -> Catalogue {
    Catalogue {
        schema_version: 1,
        generated_at: generated_at.to_string(),
        number: 1,
        status: Vec::new(),
        news: Vec::new(),
        builds: vec![GameBuild {
            build: 27_174_492,
            date: "2026-11-30".to_string(),
            label: Some("current".to_string()),
        }],
        listings: vec![Listing {
            id: mod_id.to_string(),
            kind: ListingKind::Mod,
            category: "creature".to_string(),
            title: "Test Mod".to_string(),
            creator: "Tester".to_string(),
            co_owners: Vec::new(),
            description: "Test description".to_string(),
            screenshots: Vec::new(),
            parts: Vec::new(),
            addons: Vec::new(),
            donation_link: None,
            broken_for_builds: Vec::new(),
            versions: vec![version],
        }],
    }
}

// ---------------------------------------------------------------------------
// profile.rs tests
// ---------------------------------------------------------------------------

#[test]
fn profile_missing_returns_default() {
    let dir = TempDir::new("profile-missing");
    let profile_path = profile_path_for(dir.path());
    let profile = read_profile(&profile_path).expect("missing profile should return default");
    assert_eq!(profile, ModProfile::default());
    assert_eq!(profile.format_version, 1);
    assert!(profile.enabled_tripod_mod_id.is_empty());
}

#[test]
fn profile_routing_covers_tripod_creature_local_content_and_exclusive_profiles() {
    let tripod_a = manifest("legacy05.module3-active-26369083", 1, "tripod", "");
    let tripod_b = manifest("other.tripod-mod", 1, "tripod", "");
    let creature_z = manifest("z.creature", 4, "creature", "");
    let creature_a = manifest("a.creature", 1, "creature", "");
    let sound_mod = manifest("local.sound", 4, "sound", "sound/bank.v1");
    let content_mod = manifest("gameplay.content", 4, "content", "content/generic.v1");

    let trans_en = manifest("trans.en", 4, "translation", "string-table.v1");
    let trans_fr = manifest("trans.fr", 4, "translation", "string-table.v1");
    let theme_a = manifest("theme.a", 4, "theme", "ui-theme.v1");
    let theme_b = manifest("theme.b", 4, "theme", "ui-theme.v1");
    let rules_a = manifest("rules.a", 4, "rules", "game-rules.v1");
    let rules_b = manifest("rules.b", 4, "rules", "game-rules.v1");
    let char_skin_a = manifest("skin.char-a", 4, "skin", "character-skin.v1");
    let char_skin_b = manifest("skin.char-b", 4, "skin", "character-skin.v1");
    let alien_skin_a = manifest("skin.alien-a", 4, "skin", "alien-skin.v1");
    let alien_skin_b = manifest("skin.alien-b", 4, "skin", "alien-skin.v1");

    let all = vec![
        tripod_a.clone(),
        tripod_b.clone(),
        creature_z.clone(),
        creature_a.clone(),
        sound_mod.clone(),
        content_mod.clone(),
        trans_en.clone(),
        trans_fr.clone(),
        theme_a.clone(),
        theme_b.clone(),
        rules_a.clone(),
        rules_b.clone(),
        char_skin_a.clone(),
        char_skin_b.clone(),
        alien_skin_a.clone(),
        alien_skin_b.clone(),
    ];

    let mut profile = ModProfile::default();

    // Tripod (v1): single slot, second silently replaces first.
    apply_set_enabled(&mut profile, &tripod_a, true, &all);
    assert_eq!(profile.enabled_tripod_mod_id, tripod_a.id);
    apply_set_enabled(&mut profile, &tripod_b, true, &all);
    assert_eq!(profile.enabled_tripod_mod_id, tripod_b.id);

    // Creatures: multiple allowed, ordinal sorted.
    apply_set_enabled(&mut profile, &creature_z, true, &all);
    apply_set_enabled(&mut profile, &creature_a, true, &all);
    assert_eq!(
        profile.enabled_creature_mod_ids,
        vec!["a.creature", "z.creature"]
    );

    // Local non-exclusive (sound) and content.
    apply_set_enabled(&mut profile, &sound_mod, true, &all);
    apply_set_enabled(&mut profile, &content_mod, true, &all);
    assert!(profile.enabled_local_mod_ids.contains(&sound_mod.id));
    assert!(profile.enabled_content_mod_ids.contains(&content_mod.id));

    // Exclusive profiles: each pair replaces its peer while leaving unrelated slots alone.
    for (first, second, in_local) in [
        (&trans_en, &trans_fr, true),
        (&theme_a, &theme_b, true),
        (&rules_a, &rules_b, false),
        (&char_skin_a, &char_skin_b, true),
        (&alien_skin_a, &alien_skin_b, true),
    ] {
        apply_set_enabled(&mut profile, first, true, &all);
        if in_local {
            assert!(profile.enabled_local_mod_ids.contains(&first.id));
        } else {
            assert!(profile.enabled_content_mod_ids.contains(&first.id));
        }
        apply_set_enabled(&mut profile, second, true, &all);
        assert!(!profile.is_enabled(&first.id));
        assert!(profile.is_enabled(&second.id));
    }

    // Character skin and alien skin do NOT exclude each other.
    assert!(profile.is_enabled(&char_skin_b.id));
    assert!(profile.is_enabled(&alien_skin_b.id));
    assert!(profile.is_enabled(&sound_mod.id));
    assert!(profile.is_enabled(&content_mod.id));

    // Disabling clears only target.
    apply_set_enabled(&mut profile, &tripod_b, false, &all);
    assert!(profile.enabled_tripod_mod_id.is_empty());
}

#[test]
fn profile_write_creates_bak_and_uses_4_space_indent() {
    let dir = TempDir::new("profile-bak");
    let profile_path = profile_path_for(dir.path());
    let bak_path = dir.path().join("WotWMods").join("profile.json.bak");

    let first = ModProfile {
        format_version: 1,
        enabled_tripod_mod_id: "first.tripod".to_string(),
        ..ModProfile::default()
    };
    write_profile(&profile_path, &first).expect("first write");
    assert!(!bak_path.exists());
    let text = fs::read_to_string(&profile_path).expect("read written profile");
    assert!(text.contains("\n    \"formatVersion\": 1"));

    let second = ModProfile {
        format_version: 1,
        enabled_tripod_mod_id: "second.tripod".to_string(),
        ..ModProfile::default()
    };
    write_profile(&profile_path, &second).expect("second write");
    assert!(
        bak_path.is_file(),
        "profile.json.bak should be created on overwrite"
    );
    assert_eq!(read_profile(&profile_path).expect("read second"), second);
    assert_eq!(read_profile(&bak_path).expect("read bak"), first);
    assert!(
        !dir.path()
            .join("WotWMods")
            .join("profile.json.tmp")
            .exists()
    );
}

#[test]
fn profile_refuses_unknown_field_or_future_version_without_modifying_file() {
    let dir = TempDir::new("profile-unknown");
    let profile_path = profile_path_for(dir.path());
    fs::create_dir_all(profile_path.parent().expect("parent")).expect("create WotWMods");

    let unknown_field_json = r#"{
    "formatVersion": 1,
    "enabledTripodModId": "",
    "enabledCreatureModIds": [],
    "enabledContentModIds": [],
    "enabledLocalModIds": [],
    "futureGameField": true
}"#;
    fs::write(&profile_path, unknown_field_json).expect("write unknown-field profile");
    let err = read_profile(&profile_path).expect_err("unknown field must be rejected");
    assert_eq!(err, UNKNOWN_PROFILE_ERROR);
    assert_eq!(
        fs::read_to_string(&profile_path).expect("file untouched"),
        unknown_field_json
    );

    let future_version_json = r#"{
    "formatVersion": 2,
    "enabledTripodModId": ""
}"#;
    fs::write(&profile_path, future_version_json).expect("write v2 profile");
    let err2 = read_profile(&profile_path).expect_err("formatVersion != 1 must be rejected");
    assert_eq!(err2, UNKNOWN_PROFILE_ERROR);
    assert_eq!(
        fs::read_to_string(&profile_path).expect("file untouched"),
        future_version_json
    );
}

// ---------------------------------------------------------------------------
// scanner.rs tests
// ---------------------------------------------------------------------------

#[test]
fn scanner_reads_custom_named_archive_and_unpacked_folder() {
    let dir = TempDir::new("scanner-basic");
    let mods_dir = mods_dir_for(dir.path());
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let archive_manifest = r#"{
        "formatVersion": 1,
        "id": "legacy05.module3-active-26369083",
        "displayName": "Project 05 Revive",
        "version": "2.2.1",
        "author": "Joshua Frampton",
        "slot": "tripod"
    }"#;
    let archive_bytes = build_wotwmod_bytes(archive_manifest, b"bundle-data");
    let custom_file = mods_dir.join("Project-05-Revive-v2.2.1.wotwmod");
    fs::write(&custom_file, &archive_bytes).expect("write archive");

    let unpacked_dir = mods_dir.join("unpacked-sound-mod");
    fs::create_dir_all(&unpacked_dir).expect("create unpacked dir");
    fs::write(
        unpacked_dir.join("mod.json"),
        r#"{
            "formatVersion": 4,
            "id": "community.sound-pack",
            "displayName": "Classic Horn",
            "version": "1.1.0",
            "author": "Sound Author",
            "slot": "sound",
            "contentProfileId": "sound/bank.v1"
        }"#,
    )
    .expect("write unpacked mod.json");

    // Non-mod junk file should be skipped gracefully.
    fs::write(mods_dir.join("notes.txt"), b"hello").expect("write junk");

    let scanned = scan_mods_dir(&mods_dir).expect("scan_mods_dir");
    assert_eq!(scanned.len(), 2);
    assert_eq!(scanned[0].manifest.id, "community.sound-pack");
    assert!(scanned[0].is_folder);
    assert_eq!(scanned[0].size_bytes, 0);
    assert_eq!(scanned[1].manifest.id, "legacy05.module3-active-26369083");
    assert!(!scanned[1].is_folder);
    assert_eq!(scanned[1].size_bytes, archive_bytes.len() as u64);
    assert_eq!(scanned[1].manifest.slot, "tripod");
    assert_eq!(scanned[1].manifest.format_version, 1);

    // Ensure archive was not extracted anywhere inside Mods\.
    assert!(!mods_dir.join("content.wotw").exists());
    assert!(!mods_dir.join("mod.json").exists());
}

#[test]
fn scanner_rejects_oversized_manifest_and_invalid_mod_id() {
    let dir = TempDir::new("scanner-reject");
    let big_padding = "a".repeat(70_000);
    let oversized_json =
        format!(r#"{{"formatVersion":1,"id":"valid.mod-id","displayName":"{big_padding}"}}"#);
    let oversized_archive = dir.path().join("oversized.wotwmod");
    fs::write(
        &oversized_archive,
        build_wotwmod_bytes(&oversized_json, b"x"),
    )
    .expect("write oversized archive");
    assert!(
        read_manifest_from_archive(&oversized_archive).is_err(),
        "mod.json > 64 KiB must be rejected"
    );

    let bad_id_archive = dir.path().join("bad-id.wotwmod");
    fs::write(
        &bad_id_archive,
        build_wotwmod_bytes(r#"{"formatVersion":1,"id":"../escape"}"#, b"x"),
    )
    .expect("write bad id archive");
    assert!(
        read_manifest_from_archive(&bad_id_archive).is_err(),
        "invalid mod id must be rejected"
    );

    let bad_folder = dir.path().join("reserved");
    fs::create_dir_all(&bad_folder).expect("create bad folder");
    fs::write(
        bad_folder.join("mod.json"),
        r#"{"formatVersion":1,"id":"con.mod"}"#,
    )
    .expect("write reserved id");
    assert!(
        read_manifest_from_folder(&bad_folder).is_err(),
        "Windows reserved device name mod id must be rejected"
    );
}

#[test]
fn scanner_flags_duplicates_across_user_and_game_mods() {
    let dir = TempDir::new("scanner-dups");
    let user_mods_dir = dir.path().join("user").join("Mods");
    let game_mods_dir = dir.path().join("game").join("Mods");
    fs::create_dir_all(&user_mods_dir).expect("create user Mods");
    fs::create_dir_all(&game_mods_dir).expect("create game Mods");

    let bytes = build_wotwmod_bytes(
        r#"{"formatVersion":1,"id":"dup.mod-id","displayName":"Dup","version":"1.0.0"}"#,
        b"payload",
    );
    fs::write(user_mods_dir.join("dup.mod-id.wotwmod"), &bytes).expect("write user mod");
    fs::write(game_mods_dir.join("dup-copy.wotwmod"), &bytes).expect("write game mod");

    let user_mods = scan_mods_dir(&user_mods_dir).expect("scan user");
    let duplicates = collect_duplicate_ids(&user_mods, Some(&game_mods_dir));
    assert_eq!(duplicates, vec!["dup.mod-id"]);
}

#[cfg(windows)]
#[test]
fn scanner_refuses_ntfs_junction() {
    let dir = TempDir::new("scanner-junction");
    let real_target = dir.path().join("real-target");
    let junction = dir.path().join("junction-mods");
    fs::create_dir_all(&real_target).expect("create real target");

    let status = std::process::Command::new("cmd.exe")
        .args(["/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&real_target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .expect("run mklink /J");
    assert!(status.success(), "mklink /J should succeed in temp dir");

    assert!(is_reparse_point(&junction));
    assert!(ensure_not_reparse_point(&junction).is_err());
    assert!(scan_mods_dir(&junction).is_err());

    // Remove junction directory entry cleanly before TempDir drops.
    let _ = fs::remove_dir(&junction);
}

// ---------------------------------------------------------------------------
// defender.rs tests
// ---------------------------------------------------------------------------

#[test]
fn defender_exit_code_interpretation() {
    assert_eq!(interpret_exit_code(Some(0)), DefenderOutcome::Clean);
    assert_eq!(
        interpret_exit_code(Some(2)),
        DefenderOutcome::ThreatDetected
    );
    assert!(matches!(
        interpret_exit_code(Some(1)),
        DefenderOutcome::Unavailable(_)
    ));
    assert!(matches!(
        interpret_exit_code(None),
        DefenderOutcome::Unavailable(_)
    ));
}

// ---------------------------------------------------------------------------
// installer.rs unit tests (URL allowlist & catalogue freshness)
// ---------------------------------------------------------------------------

#[test]
fn download_url_allowlist_rules() {
    assert!(
        validate_download_url(
            "https://files.wotwmods.download/mods/test.mod/1.0.0/test.wotwmod",
            false
        )
        .is_ok()
    );
    assert!(
        validate_download_url(
            "http://files.wotwmods.download/mods/test.mod/1.0.0/test.wotwmod",
            false
        )
        .is_err()
    );
    assert!(
        validate_download_url(
            "https://user:pass@files.wotwmods.download/mods/test.wotwmod",
            false
        )
        .is_err()
    );
    assert!(
        validate_download_url(
            "https://files.wotwmods.download:8443/mods/test.wotwmod",
            false
        )
        .is_err()
    );
    assert!(validate_download_url("https://evil.example.com/test.wotwmod", true).is_err());
    assert!(
        validate_download_url(
            "https://github.com/JoshuaFramptonUnofficial/05-revive/releases/download/v2.2.1/file.wotwmod",
            false
        )
        .is_err()
    );
    assert!(
        validate_download_url(
            "https://github.com/JoshuaFramptonUnofficial/05-revive/releases/download/v2.2.1/file.wotwmod",
            true
        )
        .is_ok()
    );
    assert!(
        validate_download_url(
            "https://github.com/someone-else/repo/releases/download/v1/file.wotwmod",
            true
        )
        .is_err()
    );
    assert!(
        validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123",
            true
        )
        .is_ok()
    );
    assert!(
        validate_download_url(
            "https://release-assets.githubusercontent.com/asset/123",
            true
        )
        .is_ok()
    );
}

#[test]
fn catalogue_30_day_freshness_check() {
    // 2026-12-14T12:00:00Z in Unix seconds:
    // Days from 1970-01-01 to 2026-12-14 = 20801; 20801*86400 + 43200 = 1_797_249_600.
    let dec14_noon: u64 = 1_797_249_600;
    assert!(is_catalogue_within_30_days(
        "2026-12-13T12:00:00Z",
        dec14_noon
    ));
    assert!(is_catalogue_within_30_days(
        "2026-11-14T12:00:00Z",
        dec14_noon
    ));
    assert!(!is_catalogue_within_30_days(
        "2026-11-13T11:59:59Z",
        dec14_noon
    ));
    assert!(!is_catalogue_within_30_days("not-a-timestamp", dec14_noon));
}

// ---------------------------------------------------------------------------
// installer.rs local loopback HTTP integration tests
// ---------------------------------------------------------------------------

#[test]
fn installer_happy_path_replaces_custom_name_stays_off_and_saves_scan_record() {
    let dir = TempDir::new("install-happy");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let mod_id = "legacy05.module3-active-26369083";
    let old_archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"2.2.0","slot":"tripod"}}"#),
        b"old-content",
    );
    let old_custom_path = mods_dir.join("Project-05-Revive-v2.2.0.wotwmod");
    fs::write(&old_custom_path, &old_archive).expect("write old custom archive");

    let new_archive = build_wotwmod_bytes(
        &format!(
            r#"{{"formatVersion":1,"id":"{mod_id}","displayName":"Project 05 Revive","version":"2.2.1","author":"Joshua Frampton","slot":"tripod"}}"#
        ),
        b"new-bundle-bytes-0123456789",
    );
    let expected_sha = sha256_hex(&new_archive);

    let (base_url, server) = spawn_mock_http_server(
        vec![(
            "/mod.wotwmod".to_string(),
            MockResponse {
                status_line: "200 OK",
                body: new_archive.clone(),
            },
        )],
        1,
    );

    let catalogue = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "2.2.1".to_string(),
            game_build: 27_174_492,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: expected_sha.clone(),
            size_bytes: new_archive.len() as u64,
            file_url: format!("{base_url}/mod.wotwmod"),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );

    let clean_scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);
    let mut stages = Vec::new();
    let outcome = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        true,
        HostPolicy::LoopbackOnly,
        || false,
        clean_scanner,
        |event| stages.push(event.stage),
    ));
    server.join().expect("server thread");

    assert_eq!(
        outcome,
        InstallPipelineOutcome::Installed {
            scanned: true,
            defender_notice: None,
        }
    );
    assert!(stages.contains(&InstallStage::Downloading));
    assert!(stages.contains(&InstallStage::Verifying));
    assert!(stages.contains(&InstallStage::Scanning));
    assert!(stages.contains(&InstallStage::Installing));

    let installed_path = mods_dir.join(format!("{mod_id}.wotwmod"));
    assert!(installed_path.is_file());
    assert!(
        !old_custom_path.exists(),
        "differently-named previous copy must be removed"
    );

    // Fresh install must never switch the mod on in profile.json.
    let profile = read_profile(&profile_path_for(&data_dir)).expect("read profile");
    assert!(!profile.is_enabled(mod_id));

    // Scan record saved and snapshot reports scanned == true, enabled == false.
    let saved = state::load_state(&state_dir);
    let record = saved.scanned_mods.get(mod_id).expect("scan record saved");
    assert_eq!(record.sha256, expected_sha);
    assert_eq!(record.size_bytes, new_archive.len() as u64);

    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    assert_eq!(snapshot.mods.len(), 1);
    assert!(snapshot.mods[0].scanned);
    assert!(!snapshot.mods[0].enabled);

    // No temp files remain.
    let entries: Vec<_> = fs::read_dir(&mods_dir)
        .expect("read Mods")
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec![format!("{mod_id}.wotwmod")]);
}

#[test]
fn installer_falls_back_when_primary_returns_500() {
    let dir = TempDir::new("install-fallback");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");

    let mod_id = "fallback.test-mod";
    let archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{mod_id}","version":"1.0.0","slot":"sound"}}"#),
        b"fallback-payload",
    );
    let expected_sha = sha256_hex(&archive);

    let (base_url, server) = spawn_mock_http_server(
        vec![
            (
                "/primary.wotwmod".to_string(),
                MockResponse {
                    status_line: "500 Internal Server Error",
                    body: b"oops".to_vec(),
                },
            ),
            (
                "/fallback.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: archive.clone(),
                },
            ),
        ],
        2,
    );

    let catalogue = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: expected_sha,
            size_bytes: archive.len() as u64,
            file_url: format!("{base_url}/primary.wotwmod"),
            fallback_url: Some(format!("{base_url}/fallback.wotwmod")),
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );

    let scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);
    let outcome = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        true,
        HostPolicy::LoopbackOnly,
        || false,
        scanner,
        |_| {},
    ));
    server.join().expect("server thread");

    assert_eq!(
        outcome,
        InstallPipelineOutcome::Installed {
            scanned: true,
            defender_notice: None,
        }
    );
    assert!(
        mods_dir_for(&data_dir)
            .join(format!("{mod_id}.wotwmod"))
            .is_file()
    );
}

#[test]
fn installer_rejects_wrong_size_wrong_sha_and_manifest_id_mismatch_and_deletes_temp() {
    let mod_id = "verify.test-mod";
    let valid_archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0"}}"#),
        b"good-data",
    );

    // 1. Wrong size
    {
        let dir = TempDir::new("install-wrong-size");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let (base_url, server) = spawn_mock_http_server(
            vec![(
                "/mod.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: b"too-short".to_vec(),
                },
            )],
            1,
        );
        let catalogue = test_catalogue(
            "2026-12-13T12:00:00Z",
            mod_id,
            Version {
                version: "1.0.0".to_string(),
                game_build: 27_174_492,
                date: "2026-12-07".to_string(),
                notes: String::new(),
                bundle_sha256: sha256_hex(&valid_archive),
                size_bytes: valid_archive.len() as u64,
                file_url: format!("{base_url}/mod.wotwmod"),
                fallback_url: None,
                pulled: None,
                not_working_on: Vec::new(),
                start_file: None,
            },
        );
        let outcome = run_async(install_mod_into_dirs(
            &data_dir,
            &state_dir,
            &catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            None,
            false,
            HostPolicy::LoopbackOnly,
            || false,
            Arc::new(|_| DefenderOutcome::Clean),
            |_| {},
        ));
        server.join().expect("server");
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string())
        );
        assert_eq!(
            fs::read_dir(mods_dir_for(&data_dir)).expect("dir").count(),
            0
        );
    }

    // 2. Wrong SHA-256 (matching size)
    {
        let dir = TempDir::new("install-wrong-sha");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let tampered = vec![b'X'; valid_archive.len()];
        let (base_url, server) = spawn_mock_http_server(
            vec![(
                "/mod.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: tampered,
                },
            )],
            1,
        );
        let catalogue = test_catalogue(
            "2026-12-13T12:00:00Z",
            mod_id,
            Version {
                version: "1.0.0".to_string(),
                game_build: 27_174_492,
                date: "2026-12-07".to_string(),
                notes: String::new(),
                bundle_sha256: sha256_hex(&valid_archive),
                size_bytes: valid_archive.len() as u64,
                file_url: format!("{base_url}/mod.wotwmod"),
                fallback_url: None,
                pulled: None,
                not_working_on: Vec::new(),
                start_file: None,
            },
        );
        let outcome = run_async(install_mod_into_dirs(
            &data_dir,
            &state_dir,
            &catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            None,
            false,
            HostPolicy::LoopbackOnly,
            || false,
            Arc::new(|_| DefenderOutcome::Clean),
            |_| {},
        ));
        server.join().expect("server");
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string())
        );
        assert_eq!(
            fs::read_dir(mods_dir_for(&data_dir)).expect("dir").count(),
            0
        );
    }

    // 3. mod.json ID mismatch
    {
        let dir = TempDir::new("install-id-mismatch");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let wrong_id_archive = build_wotwmod_bytes(
            r#"{"formatVersion":1,"id":"some.other-mod","version":"1.0.0"}"#,
            b"payload",
        );
        let (base_url, server) = spawn_mock_http_server(
            vec![(
                "/mod.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: wrong_id_archive.clone(),
                },
            )],
            1,
        );
        let catalogue = test_catalogue(
            "2026-12-13T12:00:00Z",
            mod_id,
            Version {
                version: "1.0.0".to_string(),
                game_build: 27_174_492,
                date: "2026-12-07".to_string(),
                notes: String::new(),
                bundle_sha256: sha256_hex(&wrong_id_archive),
                size_bytes: wrong_id_archive.len() as u64,
                file_url: format!("{base_url}/mod.wotwmod"),
                fallback_url: None,
                pulled: None,
                not_working_on: Vec::new(),
                start_file: None,
            },
        );
        let outcome = run_async(install_mod_into_dirs(
            &data_dir,
            &state_dir,
            &catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            None,
            false,
            HostPolicy::LoopbackOnly,
            || false,
            Arc::new(|_| DefenderOutcome::Clean),
            |_| {},
        ));
        server.join().expect("server");
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Failed(LISTING_MISMATCH_MESSAGE.to_string())
        );
        assert_eq!(
            fs::read_dir(mods_dir_for(&data_dir)).expect("dir").count(),
            0
        );
    }
}

#[test]
fn installer_prechecks_refuse_never_install_newer_build_stale_catalogue_and_running_game() {
    let dir = TempDir::new("install-prechecks");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mod_id = "precheck.mod";
    let blocked_sha = "1111111111111111111111111111111111111111111111111111111111111111";

    let saved = LauncherState {
        never_install_hashes: vec![blocked_sha.to_string()],
        ..LauncherState::default()
    };
    state::save_state(&state_dir, &saved).expect("save state");

    // 1. Blocked hash
    let blocked_cat = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: blocked_sha.to_string(),
            size_bytes: 100,
            file_url: "https://files.wotwmods.download/mods/precheck.mod/1.0.0/m.wotwmod"
                .to_string(),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );
    let blocked_out = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &blocked_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        false,
        HostPolicy::Strict,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert_eq!(
        blocked_out,
        InstallPipelineOutcome::Failed(BLOCKED_HASH_MESSAGE.to_string())
    );

    // 2. Newer gameBuild
    let newer_cat = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 28_000_000,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: "2222222222222222222222222222222222222222222222222222222222222222"
                .to_string(),
            size_bytes: 100,
            file_url: "https://files.wotwmods.download/mods/precheck.mod/1.0.0/m.wotwmod"
                .to_string(),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );
    let newer_out = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &newer_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        false,
        HostPolicy::Strict,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert_eq!(
        newer_out,
        InstallPipelineOutcome::Failed(NEWER_BUILD_MESSAGE.to_string())
    );

    // 3. Stale >30-day catalogue
    let stale_cat = test_catalogue(
        "2026-10-01T00:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-10-01".to_string(),
            notes: String::new(),
            bundle_sha256: "3333333333333333333333333333333333333333333333333333333333333333"
                .to_string(),
            size_bytes: 100,
            file_url: "https://files.wotwmods.download/mods/precheck.mod/1.0.0/m.wotwmod"
                .to_string(),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );
    let stale_out = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &stale_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        false,
        HostPolicy::Strict,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert_eq!(
        stale_out,
        InstallPipelineOutcome::Failed(STALE_CATALOGUE_MESSAGE.to_string())
    );

    // 4. Game running
    let valid_cat = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: "4444444444444444444444444444444444444444444444444444444444444444"
                .to_string(),
            size_bytes: 100,
            file_url: "https://files.wotwmods.download/mods/precheck.mod/1.0.0/m.wotwmod"
                .to_string(),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );
    let running_out = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &valid_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        false,
        HostPolicy::Strict,
        || true,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert_eq!(running_out, InstallPipelineOutcome::GameRunning);
}

#[test]
fn installer_defender_threat_deletes_temp_and_unavailable_installs_without_shield() {
    let mod_id = "defender.test-mod";
    let archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0"}}"#),
        b"defender-payload",
    );
    let sha = sha256_hex(&archive);

    // 1. Threat detected -> delete temp, nothing installed.
    {
        let dir = TempDir::new("install-threat");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let (base_url, server) = spawn_mock_http_server(
            vec![(
                "/mod.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: archive.clone(),
                },
            )],
            1,
        );
        let catalogue = test_catalogue(
            "2026-12-13T12:00:00Z",
            mod_id,
            Version {
                version: "1.0.0".to_string(),
                game_build: 27_174_492,
                date: "2026-12-07".to_string(),
                notes: String::new(),
                bundle_sha256: sha.clone(),
                size_bytes: archive.len() as u64,
                file_url: format!("{base_url}/mod.wotwmod"),
                fallback_url: None,
                pulled: None,
                not_working_on: Vec::new(),
                start_file: None,
            },
        );
        let outcome = run_async(install_mod_into_dirs(
            &data_dir,
            &state_dir,
            &catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            None,
            true,
            HostPolicy::LoopbackOnly,
            || false,
            Arc::new(|_| DefenderOutcome::ThreatDetected),
            |_| {},
        ));
        server.join().expect("server");
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Failed(DEFENDER_THREAT_MESSAGE.to_string())
        );
        assert_eq!(
            fs::read_dir(mods_dir_for(&data_dir)).expect("dir").count(),
            0
        );
    }

    // 2. Defender unavailable -> installs without shield + notice.
    {
        let dir = TempDir::new("install-unavail");
        let data_dir = dir.path().join("data");
        let state_dir = dir.path().join("state");
        let (base_url, server) = spawn_mock_http_server(
            vec![(
                "/mod.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: archive.clone(),
                },
            )],
            1,
        );
        let catalogue = test_catalogue(
            "2026-12-13T12:00:00Z",
            mod_id,
            Version {
                version: "1.0.0".to_string(),
                game_build: 27_174_492,
                date: "2026-12-07".to_string(),
                notes: String::new(),
                bundle_sha256: sha,
                size_bytes: archive.len() as u64,
                file_url: format!("{base_url}/mod.wotwmod"),
                fallback_url: None,
                pulled: None,
                not_working_on: Vec::new(),
                start_file: None,
            },
        );
        let outcome = run_async(install_mod_into_dirs(
            &data_dir,
            &state_dir,
            &catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            None,
            true,
            HostPolicy::LoopbackOnly,
            || false,
            Arc::new(|_| DefenderOutcome::Unavailable("missing".to_string())),
            |_| {},
        ));
        server.join().expect("server");
        assert_eq!(
            outcome,
            InstallPipelineOutcome::Installed {
                scanned: false,
                defender_notice: Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()),
            }
        );
        assert!(
            mods_dir_for(&data_dir)
                .join(format!("{mod_id}.wotwmod"))
                .is_file()
        );
        let saved = state::load_state(&state_dir);
        assert!(!saved.scanned_mods.contains_key(mod_id));
    }
}

// ---------------------------------------------------------------------------
// set_mod_enabled, remove_mod, launch_game, and JSON contract tests
// ---------------------------------------------------------------------------

#[test]
fn toggle_and_remove_mod_update_profile_and_refuse_when_game_running() {
    let dir = TempDir::new("toggle-remove");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let mod_id = "removable.tripod";
    let archive_path = mods_dir.join("Custom-Name.wotwmod");
    fs::write(
        &archive_path,
        build_wotwmod_bytes(
            &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0","slot":"tripod"}}"#),
            b"abc",
        ),
    )
    .expect("write archive");

    let saved = LauncherState::default();

    // Refused while game runs.
    let running_toggle =
        set_mod_enabled_in_dir(&data_dir, &saved, mod_id, true, true).expect("toggle when running");
    assert!(matches!(
        running_toggle,
        ModActionResult::GameRunning { .. }
    ));

    // Enable succeeds while game is closed.
    let enabled =
        set_mod_enabled_in_dir(&data_dir, &saved, mod_id, true, false).expect("enable mod");
    match enabled {
        ModActionResult::Ok { snapshot } => {
            assert_eq!(snapshot.mods.len(), 1);
            assert!(snapshot.mods[0].enabled);
        }
        other => panic!("expected Ok, got {other:?}"),
    }

    // Remove refused while game runs.
    let running_remove =
        remove_mod_in_dir(&data_dir, &state_dir, mod_id, true).expect("remove when running");
    assert!(matches!(
        running_remove,
        ModActionResult::GameRunning { .. }
    ));
    assert!(archive_path.is_file());

    // Remove succeeds when game closed: disables in profile.json and deletes file.
    let removed = remove_mod_in_dir(&data_dir, &state_dir, mod_id, false).expect("remove mod");
    match removed {
        ModActionResult::Ok { snapshot } => {
            assert!(snapshot.mods.is_empty());
        }
        other => panic!("expected Ok, got {other:?}"),
    }
    assert!(!archive_path.exists());
    let profile = read_profile(&profile_path_for(&data_dir)).expect("read profile");
    assert!(!profile.is_enabled(mod_id));
}

#[test]
fn remove_mod_deletes_unpacked_folder() {
    let dir = TempDir::new("remove-folder");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let folder = mods_dir_for(&data_dir).join("unpacked-mod");
    fs::create_dir_all(&folder).expect("create unpacked mod folder");
    fs::write(
        folder.join("mod.json"),
        r#"{"formatVersion":4,"id":"folder.mod-id","slot":"sound"}"#,
    )
    .expect("write mod.json");

    let removed =
        remove_mod_in_dir(&data_dir, &state_dir, "folder.mod-id", false).expect("remove folder");
    assert!(matches!(removed, ModActionResult::Ok { .. }));
    assert!(!folder.exists());
}

#[test]
fn launch_game_refuses_manual_copy() {
    let dir = TempDir::new("launch-manual");
    let game_dir = dir.path().join("ManualGame");
    fs::create_dir_all(&game_dir).expect("create game dir");
    fs::write(game_dir.join(crate::game::GAME_EXE_NAME), b"stub").expect("write exe");

    let saved = LauncherState {
        game_folder: Some(game_dir.to_string_lossy().into_owned()),
        ..LauncherState::default()
    };
    let err = launch_steam_game(&saved).expect_err("manual copy must not launch via Steam");
    assert_eq!(err, MANUAL_LAUNCH_MESSAGE);
}

#[test]
fn bridge_types_serialize_matching_typescript_contract() {
    let snapshot = InstalledModsSnapshot {
        mods: vec![InstalledModInfo {
            id: "test.mod".to_string(),
            display_name: "Test Mod".to_string(),
            version: "1.0.0".to_string(),
            author: "Tester".to_string(),
            slot: "tripod".to_string(),
            enabled: true,
            scanned: true,
            size_bytes: 1234,
            is_folder: false,
        }],
        game_running: false,
        profile_error: None,
        duplicate_ids: vec![],
    };

    let installed_json = serde_json::to_value(InstallModResult::Installed {
        snapshot: snapshot.clone(),
        scanned: false,
        defender_notice: Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()),
    })
    .expect("serialize InstallModResult::Installed");
    assert_eq!(installed_json["outcome"], "installed");
    assert_eq!(installed_json["scanned"], false);
    assert_eq!(
        installed_json["defenderNotice"],
        DEFENDER_UNAVAILABLE_NOTICE
    );
    assert_eq!(installed_json["snapshot"]["gameRunning"], false);
    assert_eq!(
        installed_json["snapshot"]["mods"][0]["displayName"],
        "Test Mod"
    );
    assert_eq!(installed_json["snapshot"]["mods"][0]["sizeBytes"], 1234);
    assert_eq!(installed_json["snapshot"]["mods"][0]["isFolder"], false);

    let progress_json = serde_json::to_value(InstallProgressEvent {
        mod_id: "test.mod".to_string(),
        stage: InstallStage::Scanning,
        percent: 100,
    })
    .expect("serialize InstallProgressEvent");
    assert_eq!(progress_json["modId"], "test.mod");
    assert_eq!(progress_json["stage"], "scanning");
    assert_eq!(progress_json["percent"], 100);

    let close_json = serde_json::to_value(CloseGameResult::NotRunning).expect("serialize close");
    assert_eq!(close_json["outcome"], "notRunning");

    let pref_json = serde_json::to_value(DefenderPreference {
        prompted: true,
        enabled: true,
    })
    .expect("serialize pref");
    assert_eq!(pref_json["prompted"], true);
    assert_eq!(pref_json["enabled"], true);

    let cancelled_json = serde_json::to_value(InstallModResult::Cancelled { snapshot })
        .expect("serialize InstallModResult::Cancelled");
    assert_eq!(cancelled_json["outcome"], "cancelled");
}

#[test]
fn scanner_parses_real_project_05_revive_manifest_with_empty_string_game_build() {
    let dir = TempDir::new("real-05-manifest");
    let mods_dir = dir.path().join("Mods");
    fs::create_dir_all(&mods_dir).expect("create Mods");

    // Mirrors the exact mod.json emitted by Unity JsonUtility in Project-05-Revive-v2.2.1.wotwmod.
    let real_manifest = r#"{
    "formatVersion": 1,
    "id": "legacy05.module3-active-26369083",
    "displayName": "Project 05 Revive",
    "version": "2.2.1",
    "author": "@framptonbtw",
    "slot": "tripod",
    "creatureId": "legacy05.module3-active-26369083:tripod",
    "contentProfileId": "",
    "bundleSha256": "eedb631b65c1f911c7bc4021de8b954817b3f105ebbbe58927508c49cfbcccfe",
    "unityVersion": "6000.6.0f1",
    "gameBuild": "",
    "saveCompatibleFrom": ""
}"#;
    let archive_path = mods_dir.join("Project-05-Revive-v2.2.1.wotwmod");
    fs::write(&archive_path, build_wotwmod_bytes(real_manifest, b"bundle"))
        .expect("write real-shaped archive");

    let scanned = scan_mods_dir(&mods_dir).expect("scan_mods_dir");
    assert_eq!(scanned.len(), 1);
    assert_eq!(scanned[0].manifest.id, "legacy05.module3-active-26369083");
    assert_eq!(scanned[0].manifest.display_name, "Project 05 Revive");
    assert_eq!(scanned[0].manifest.version, "2.2.1");
    assert_eq!(scanned[0].manifest.slot, "tripod");
    assert_eq!(scanned[0].manifest.game_build, None);

    // Also accept string-encoded numeric gameBuild.
    let numeric_str_manifest =
        r#"{"formatVersion":4,"id":"string.build-mod","version":"1.0.0","gameBuild":"27174492"}"#;
    let numeric_path = mods_dir.join("string-build.wotwmod");
    fs::write(
        &numeric_path,
        build_wotwmod_bytes(numeric_str_manifest, b"bundle"),
    )
    .expect("write numeric string archive");
    let parsed = read_manifest_from_archive(&numeric_path).expect("parse numeric string gameBuild");
    assert_eq!(parsed.game_build, Some(27_174_492));
}

#[test]
fn installer_cancels_in_progress_download_and_cleans_temp_file() {
    use std::sync::atomic::AtomicBool;

    let dir = TempDir::new("install-cancel");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let mod_id = "cancel.test-mod";
    let archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0","gameBuild":""}}"#),
        &vec![b'x'; 256 * 1024],
    );
    let expected_sha = sha256_hex(&archive);
    let (base_url, server) = spawn_mock_http_server(
        vec![(
            "/mod.wotwmod".to_string(),
            MockResponse {
                status_line: "200 OK",
                body: archive.clone(),
            },
        )],
        1,
    );

    let catalogue = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-07".to_string(),
            notes: String::new(),
            bundle_sha256: expected_sha,
            size_bytes: archive.len() as u64,
            file_url: format!("{base_url}/mod.wotwmod"),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            start_file: None,
        },
    );

    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_on_progress = Arc::clone(&cancel_flag);
    let clean_scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);

    let outcome = run_async(super::installer::install_mod_into_dirs_cancellable(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        true,
        HostPolicy::LoopbackOnly,
        Some(cancel_flag.as_ref()),
        || false,
        clean_scanner,
        move |_| {
            cancel_on_progress.store(true, Ordering::Relaxed);
        },
    ));
    server.join().expect("server thread");

    assert_eq!(outcome, InstallPipelineOutcome::Cancelled);
    assert!(!mods_dir.join(format!("{mod_id}.wotwmod")).exists());
    let leftover_tmps: Vec<_> = fs::read_dir(&mods_dir)
        .expect("read Mods")
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(
        leftover_tmps.is_empty(),
        "cancelled install must delete temp files"
    );
}
