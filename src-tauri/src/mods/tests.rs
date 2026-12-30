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
use crate::catalogue::Part;
use crate::catalogue::Version;
use crate::state;
use crate::state::LauncherState;
use crate::state::ScannedModRecord;

use super::CloseGameResult;
use super::DefenderPreference;
use super::InstallModResult;
use super::InstallProgressEvent;
use super::InstallStage;
use super::InstalledModInfo;
use super::InstalledModsSnapshot;
use super::MANUAL_LAUNCH_MESSAGE;
use super::ModActionResult;
use super::UpdatePreferences;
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
use super::installer::install_pack_into_dirs_cancellable;
use super::installer::is_catalogue_within_30_days;
use super::installer::validate_download_url;
use super::launch_steam_game;
use super::profile::ModProfile;
use super::profile::UNKNOWN_PROFILE_ERROR;
use super::profile::apply_set_enabled;
use super::profile::read_profile;
use super::profile::write_profile;
use super::reconcile_keep_enabled_in_dir;
use super::remove_mod_in_dir;
use super::remove_mods_in_dir;
use super::scanner::ModManifest;
use super::scanner::collect_duplicate_ids;
#[cfg(windows)]
use super::scanner::ensure_not_reparse_point;
#[cfg(windows)]
use super::scanner::is_reparse_point;
use super::scanner::mods_dir_for;
use super::scanner::profile_path_for;
use super::scanner::read_manifest_from_archive;
use super::scanner::read_manifest_from_folder;
use super::scanner::scan_mods_dir;
use super::set_mod_enabled_in_dir;
use super::set_mods_enabled_in_dir;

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
        description: String::new(),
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
            dependencies: Vec::new(),
            pack_only: false,
            testing: false,
            labels: Vec::new(),
            addons: Vec::new(),
            donation_link: None,
            source_url: None,
            license: None,
            needs_redline: None,
            broken_for_builds: Vec::new(),
            video: None,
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

#[test]
fn picked_file_scan_names_the_file_and_keeps_the_outcome() {
    use super::defender::PickedFileScan;
    use super::defender::picked_file_scan;

    assert_eq!(
        picked_file_scan(DefenderOutcome::Clean, "Mod.wotwmod".to_string()),
        PickedFileScan::Clean {
            file_name: "Mod.wotwmod".to_string()
        }
    );
    assert_eq!(
        picked_file_scan(DefenderOutcome::ThreatDetected, "Tool.zip".to_string()),
        PickedFileScan::Threat {
            file_name: "Tool.zip".to_string()
        }
    );
    assert_eq!(
        picked_file_scan(
            DefenderOutcome::Unavailable("not found".to_string()),
            "Mod.wotwmod".to_string()
        ),
        PickedFileScan::Unavailable {
            file_name: "Mod.wotwmod".to_string(),
            reason: "not found".to_string()
        }
    );

    // The interface reads the tag and the camelCase names.
    let json = serde_json::to_string(&picked_file_scan(
        DefenderOutcome::Clean,
        "Mod.wotwmod".to_string(),
    ))
    .expect("serialises");
    assert_eq!(json, r#"{"outcome":"clean","fileName":"Mod.wotwmod"}"#);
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
        // The first address and its three retries, then the fallback.
        5,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
                not_working_from: None,
                start_file: None,
                signature_paths: None,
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
                not_working_from: None,
                start_file: None,
                signature_paths: None,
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
                not_working_from: None,
                start_file: None,
                signature_paths: None,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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
                not_working_from: None,
                start_file: None,
                signature_paths: None,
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
                not_working_from: None,
                start_file: None,
                signature_paths: None,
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

    // Refused while game runs.
    let running_toggle = set_mod_enabled_in_dir(&data_dir, &state_dir, mod_id, true, true)
        .expect("toggle when running");
    assert!(matches!(
        running_toggle,
        ModActionResult::GameRunning { .. }
    ));

    // Enable succeeds while game is closed.
    let enabled =
        set_mod_enabled_in_dir(&data_dir, &state_dir, mod_id, true, false).expect("enable mod");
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
            description: String::new(),
            slot: "tripod".to_string(),
            enabled: true,
            scanned: true,
            size_bytes: 1234,
            is_folder: false,
            sha256: Some("ab".repeat(32)),
            hash_pending: false,
        }],
        tools: vec![],
        overlays: vec![],
        game_running: false,
        profile_error: None,
        duplicate_ids: vec![],
        installed_packs: vec!["test.pack".to_string()],
    };

    let installed_json = serde_json::to_value(InstallModResult::Installed {
        snapshot: snapshot.clone(),
        scanned: false,
        defender_notice: Some(DEFENDER_UNAVAILABLE_NOTICE.to_string()),
        kept_files: Vec::new(),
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
    assert_eq!(
        installed_json["snapshot"]["mods"][0]["sha256"],
        "ab".repeat(32)
    );
    assert_eq!(installed_json["snapshot"]["mods"][0]["hashPending"], false);
    assert_eq!(installed_json["snapshot"]["installedPacks"][0], "test.pack");

    let progress_json = serde_json::to_value(InstallProgressEvent {
        mod_id: "test.mod".to_string(),
        stage: InstallStage::Scanning,
        percent: 100,
        bytes_done: None,
        bytes_total: None,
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
            not_working_from: None,
            start_file: None,
            signature_paths: None,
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

// ---------------------------------------------------------------------------
// Plan 6 tests: keep-enabled updates, re-import restore, batch ops, packs
// ---------------------------------------------------------------------------

#[test]
fn update_of_enabled_mod_keeps_it_enabled_and_restores_once_after_reimport_drop() {
    let dir = TempDir::new("keep-enabled-update");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    let profile_path = profile_path_for(&data_dir);
    let mod_id = "legacy05.update-keep-on";

    let v1_archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":1,"id":"{mod_id}","version":"1.0.0","slot":"tripod"}}"#),
        b"v1-bundle-data",
    );
    let v2_archive = build_wotwmod_bytes(
        &format!(
            r#"{{"formatVersion":4,"id":"{mod_id}","version":"2.0.0","slot":"sound","contentProfileId":"sound/bank.v1"}}"#
        ),
        b"v2-bundle-data-with-new-slot",
    );

    let (base_url, server) = spawn_mock_http_server(
        vec![
            (
                "/v1.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: v1_archive.clone(),
                },
            ),
            (
                "/v2.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: v2_archive.clone(),
                },
            ),
        ],
        2,
    );

    let v1_cat = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "1.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-01".to_string(),
            notes: String::new(),
            bundle_sha256: sha256_hex(&v1_archive),
            size_bytes: v1_archive.len() as u64,
            file_url: format!("{base_url}/v1.wotwmod"),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            not_working_from: None,
            start_file: None,
            signature_paths: None,
        },
    );
    let clean_scanner: DefenderScannerFn = Arc::new(|_| DefenderOutcome::Clean);

    // 1. Fresh install stays off and does not record keep_enabled_after_update.
    let fresh = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &v1_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        true,
        HostPolicy::LoopbackOnly,
        || false,
        Arc::clone(&clean_scanner),
        |_| {},
    ));
    assert!(matches!(fresh, InstallPipelineOutcome::Installed { .. }));
    assert!(
        !read_profile(&profile_path)
            .expect("profile")
            .is_enabled(mod_id)
    );
    assert!(
        state::load_state(&state_dir)
            .keep_enabled_after_update
            .is_empty()
    );

    // 2. Player switches the mod on in profile.json (v1 -> tripod slot).
    set_mod_enabled_in_dir(&data_dir, &state_dir, mod_id, true, false).expect("enable v1");
    let before_update = read_profile(&profile_path).expect("profile before update");
    assert_eq!(before_update.enabled_tripod_mod_id, mod_id);

    // 3. Updating an enabled mod keeps it switched on under the NEW archive's slot rules
    //    and records keep_enabled_after_update[mod_id] = "2.0.0".
    let v2_cat = test_catalogue(
        "2026-12-13T12:00:00Z",
        mod_id,
        Version {
            version: "2.0.0".to_string(),
            game_build: 27_174_492,
            date: "2026-12-10".to_string(),
            notes: String::new(),
            bundle_sha256: sha256_hex(&v2_archive),
            size_bytes: v2_archive.len() as u64,
            file_url: format!("{base_url}/v2.wotwmod"),
            fallback_url: None,
            pulled: None,
            not_working_on: Vec::new(),
            not_working_from: None,
            start_file: None,
            signature_paths: None,
        },
    );
    let updated = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &v2_cat,
        1_797_249_600,
        Some(27_174_492),
        mod_id,
        None,
        true,
        HostPolicy::LoopbackOnly,
        || false,
        clean_scanner,
        |_| {},
    ));
    server.join().expect("server thread");
    assert!(matches!(updated, InstallPipelineOutcome::Installed { .. }));

    // The replaced archive's SHA-256 is remembered so auto-clean can keep it for rollback (F10).
    assert_eq!(
        state::load_state(&state_dir)
            .previous_mod_hashes
            .get(mod_id)
            .map(String::as_str),
        Some(sha256_hex(&v1_archive).as_str())
    );

    let after_update = read_profile(&profile_path).expect("profile after update");
    assert!(after_update.enabled_tripod_mod_id.is_empty());
    assert_eq!(after_update.enabled_local_mod_ids, vec![mod_id]);
    assert_eq!(
        state::load_state(&state_dir)
            .keep_enabled_after_update
            .get(mod_id)
            .map(String::as_str),
        Some("2.0.0")
    );

    // 4. Reconciling while still enabled keeps the marker intact until the game runs.
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false).expect("reconcile while enabled");
    assert_eq!(
        state::load_state(&state_dir)
            .keep_enabled_after_update
            .get(mod_id)
            .map(String::as_str),
        Some("2.0.0")
    );

    // 5. Simulate the game re-importing the updated archive and dropping it from profile.json.
    write_profile(&profile_path, &ModProfile::default()).expect("simulate re-import drop");
    assert!(
        !read_profile(&profile_path)
            .expect("dropped")
            .is_enabled(mod_id)
    );

    // Must not touch profile.json while game is still running.
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, true).expect("skip while running");
    assert!(
        !read_profile(&profile_path)
            .expect("still dropped")
            .is_enabled(mod_id)
    );

    // Once game exits, reconcile restores it once and clears the marker.
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false).expect("restore once");
    let restored = read_profile(&profile_path).expect("restored profile");
    assert_eq!(restored.enabled_local_mod_ids, vec![mod_id]);
    assert!(
        !state::load_state(&state_dir)
            .keep_enabled_after_update
            .contains_key(mod_id)
    );

    // 6. If disabled again later, reconcile must never turn it back on.
    write_profile(&profile_path, &ModProfile::default()).expect("disable later");
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false).expect("second reconcile");
    assert!(
        !read_profile(&profile_path)
            .expect("stays off")
            .is_enabled(mod_id)
    );
    assert!(mods_dir.join(format!("{mod_id}.wotwmod")).is_file());
}

#[test]
fn explicit_disable_and_remove_clear_keep_enabled_marker_so_redline_never_fights_player() {
    let dir = TempDir::new("clear-keep-marker");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let mod_a = "explicit.mod-a";
    let mod_b = "explicit.mod-b";
    let mod_c = "explicit.mod-c";
    for mod_id in [mod_a, mod_b, mod_c] {
        fs::write(
            mods_dir.join(format!("{mod_id}.wotwmod")),
            build_wotwmod_bytes(
                &format!(
                    r#"{{"formatVersion":4,"id":"{mod_id}","version":"1.0.0","slot":"sound"}}"#
                ),
                b"payload",
            ),
        )
        .expect("write mod");
    }

    set_mods_enabled_in_dir(
        &data_dir,
        &state_dir,
        &[mod_a.to_string(), mod_b.to_string(), mod_c.to_string()],
        true,
        false,
    )
    .expect("enable all");

    let mut saved = state::load_state(&state_dir);
    saved
        .keep_enabled_after_update
        .insert(mod_a.to_string(), "1.0.0".to_string());
    saved
        .keep_enabled_after_update
        .insert(mod_b.to_string(), "1.0.0".to_string());
    saved
        .keep_enabled_after_update
        .insert(mod_c.to_string(), "1.0.0".to_string());
    state::save_state(&state_dir, &saved).expect("save markers");

    // 1. Single explicit disable clears mod_a marker.
    set_mod_enabled_in_dir(&data_dir, &state_dir, mod_a, false, false).expect("disable a");
    assert!(
        !state::load_state(&state_dir)
            .keep_enabled_after_update
            .contains_key(mod_a)
    );
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false).expect("reconcile after disable");
    assert!(
        !read_profile(&profile_path_for(&data_dir))
            .expect("profile")
            .is_enabled(mod_a)
    );

    // 2. Batch explicit disable clears mod_b marker.
    set_mods_enabled_in_dir(&data_dir, &state_dir, &[mod_b.to_string()], false, false)
        .expect("batch disable b");
    assert!(
        !state::load_state(&state_dir)
            .keep_enabled_after_update
            .contains_key(mod_b)
    );

    // 3. Remove clears mod_c marker.
    remove_mod_in_dir(&data_dir, &state_dir, mod_c, false).expect("remove c");
    assert!(
        !state::load_state(&state_dir)
            .keep_enabled_after_update
            .contains_key(mod_c)
    );
}

#[test]
fn set_mods_enabled_and_remove_mods_write_profile_atomically_once() {
    let dir = TempDir::new("batch-ops");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    let profile_path = profile_path_for(&data_dir);
    let bak_path = data_dir.join("WotWMods").join("profile.json.bak");
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let tripod = "batch.tripod";
    let creature = "batch.creature";
    let sound = "batch.sound";

    fs::write(
        mods_dir.join(format!("{tripod}.wotwmod")),
        build_wotwmod_bytes(
            &format!(r#"{{"formatVersion":1,"id":"{tripod}","version":"1.0.0","slot":"tripod"}}"#),
            b"t",
        ),
    )
    .expect("write tripod");
    fs::write(
        mods_dir.join(format!("{creature}.wotwmod")),
        build_wotwmod_bytes(
            &format!(
                r#"{{"formatVersion":4,"id":"{creature}","version":"1.0.0","slot":"creature"}}"#
            ),
            b"c",
        ),
    )
    .expect("write creature");
    fs::write(
        mods_dir.join(format!("{sound}.wotwmod")),
        build_wotwmod_bytes(
            &format!(r#"{{"formatVersion":4,"id":"{sound}","version":"1.0.0","slot":"sound"}}"#),
            b"s",
        ),
    )
    .expect("write sound");

    // Seed an empty profile so the next write produces profile.json.bak.
    write_profile(&profile_path, &ModProfile::default()).expect("seed empty profile");

    // Refused while game runs.
    let running = set_mods_enabled_in_dir(
        &data_dir,
        &state_dir,
        &[tripod.to_string(), creature.to_string()],
        true,
        true,
    )
    .expect("running batch enable");
    assert!(matches!(running, ModActionResult::GameRunning { .. }));

    // Enable all 3 in ONE atomic write.
    let res = set_mods_enabled_in_dir(
        &data_dir,
        &state_dir,
        &[tripod.to_string(), creature.to_string(), sound.to_string()],
        true,
        false,
    )
    .expect("batch enable");
    match res {
        ModActionResult::Ok { snapshot } => {
            assert_eq!(snapshot.mods.len(), 3);
            assert!(snapshot.mods.iter().all(|m| m.enabled));
        }
        other => panic!("expected Ok, got {other:?}"),
    }
    assert_eq!(
        read_profile(&bak_path).expect("bak before batch enable"),
        ModProfile::default(),
        "bak must equal pre-call empty profile, proving a single atomic write"
    );

    let all_three_enabled = read_profile(&profile_path).expect("all three enabled");

    // Seed scanned_mods so we verify batch remove cleans state too.
    let mut saved = state::load_state(&state_dir);
    for id in [tripod, creature, sound] {
        saved.scanned_mods.insert(
            id.to_string(),
            ScannedModRecord {
                sha256: "a".repeat(64),
                size_bytes: 1,
                modified_secs: 1,
            },
        );
    }
    state::save_state(&state_dir, &saved).expect("save scanned records");

    // Batch remove 2 of 3 mods in one atomic profile.json write.
    let removed = remove_mods_in_dir(
        &data_dir,
        &state_dir,
        &[tripod.to_string(), creature.to_string()],
        false,
    )
    .expect("batch remove");
    match removed {
        ModActionResult::Ok { snapshot } => {
            assert_eq!(snapshot.mods.len(), 1);
            assert_eq!(snapshot.mods[0].id, sound);
            assert!(snapshot.mods[0].enabled);
        }
        other => panic!("expected Ok, got {other:?}"),
    }
    assert_eq!(
        read_profile(&bak_path).expect("bak before batch remove"),
        all_three_enabled,
        "bak must hold all-three-enabled profile, proving a single atomic disable write"
    );
    assert!(!mods_dir.join(format!("{tripod}.wotwmod")).exists());
    assert!(!mods_dir.join(format!("{creature}.wotwmod")).exists());
    assert!(mods_dir.join(format!("{sound}.wotwmod")).is_file());

    let after_state = state::load_state(&state_dir);
    assert!(!after_state.scanned_mods.contains_key(tripod));
    assert!(!after_state.scanned_mods.contains_key(creature));
    assert!(after_state.scanned_mods.contains_key(sound));
}

fn pack_test_catalogue(
    generated_at: &str,
    pack_id: &str,
    parts: Vec<Part>,
    part_listings: Vec<Listing>,
) -> Catalogue {
    let mut listings = vec![Listing {
        id: pack_id.to_string(),
        kind: ListingKind::Pack,
        category: "pack".to_string(),
        title: "Test Pack".to_string(),
        creator: "Tester".to_string(),
        co_owners: Vec::new(),
        description: "Multi-part pack".to_string(),
        screenshots: Vec::new(),
        parts,
        dependencies: Vec::new(),
        pack_only: false,
        testing: false,
        labels: Vec::new(),
        addons: Vec::new(),
        donation_link: None,
        source_url: None,
        license: None,
        needs_redline: None,
        broken_for_builds: Vec::new(),
        video: None,
        versions: Vec::new(),
    }];
    listings.extend(part_listings);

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
        listings,
    }
}

fn mod_listing(mod_id: &str, version: Version) -> Listing {
    Listing {
        id: mod_id.to_string(),
        kind: ListingKind::Mod,
        category: "sound".to_string(),
        title: format!("Title {mod_id}"),
        creator: "Tester".to_string(),
        co_owners: Vec::new(),
        description: String::new(),
        screenshots: Vec::new(),
        parts: Vec::new(),
        dependencies: Vec::new(),
        pack_only: false,
        testing: false,
        labels: Vec::new(),
        addons: Vec::new(),
        donation_link: None,
        source_url: None,
        license: None,
        needs_redline: None,
        broken_for_builds: Vec::new(),
        video: None,
        versions: vec![version],
    }
}

#[test]
fn install_pack_installs_required_and_optional_skips_up_to_date_and_preserves_enabled() {
    let dir = TempDir::new("install-pack-happy");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let pack_id = "community.test-pack";
    let req_a = "pack.req-a";
    let req_b = "pack.req-b";
    let opt_c = "pack.opt-c";

    // Pre-install req_a at v1.0.0 (outdated) and switch it ON.
    let req_a_v1 = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{req_a}","version":"1.0.0","slot":"sound"}}"#),
        b"req-a-v1",
    );
    fs::write(mods_dir.join(format!("{req_a}.wotwmod")), &req_a_v1).expect("write req_a v1");
    set_mod_enabled_in_dir(&data_dir, &state_dir, req_a, true, false).expect("enable req_a");

    // Pre-install req_b at v1.0.0 (already up to date) with clean scan record.
    let req_b_v1 = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{req_b}","version":"1.0.0","slot":"sound"}}"#),
        b"req-b-v1",
    );
    let req_b_path = mods_dir.join(format!("{req_b}.wotwmod"));
    fs::write(&req_b_path, &req_b_v1).expect("write req_b v1");
    let req_b_meta = fs::symlink_metadata(&req_b_path).expect("meta req_b");
    let req_b_mtime = req_b_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let mut saved = state::load_state(&state_dir);
    saved.scanned_mods.insert(
        req_b.to_string(),
        ScannedModRecord {
            sha256: sha256_hex(&req_b_v1),
            size_bytes: req_b_meta.len(),
            modified_secs: req_b_mtime,
        },
    );
    state::save_state(&state_dir, &saved).expect("save req_b scan record");

    // New archives served for req_a v2.0.0 and opt_c v1.0.0 (exact 2 HTTP requests: req_b skipped!).
    let req_a_v2 = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{req_a}","version":"2.0.0","slot":"sound"}}"#),
        b"req-a-v2-updated",
    );
    let opt_c_v1 = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{opt_c}","version":"1.0.0","slot":"creature"}}"#),
        b"opt-c-v1-fresh",
    );

    let (base_url, server) = spawn_mock_http_server(
        vec![
            (
                "/req-a-v2.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: req_a_v2.clone(),
                },
            ),
            (
                "/opt-c-v1.wotwmod".to_string(),
                MockResponse {
                    status_line: "200 OK",
                    body: opt_c_v1.clone(),
                },
            ),
        ],
        2,
    );

    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![
            Part {
                mod_id: req_a.to_string(),
                required: true,
            },
            Part {
                mod_id: req_b.to_string(),
                required: true,
            },
            Part {
                mod_id: opt_c.to_string(),
                required: false,
            },
        ],
        vec![
            mod_listing(
                req_a,
                Version {
                    version: "2.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-10".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_hex(&req_a_v2),
                    size_bytes: req_a_v2.len() as u64,
                    file_url: format!("{base_url}/req-a-v2.wotwmod"),
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                },
            ),
            mod_listing(
                req_b,
                Version {
                    version: "1.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-01".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_hex(&req_b_v1),
                    size_bytes: req_b_v1.len() as u64,
                    file_url: format!("{base_url}/should-not-fetch-req-b.wotwmod"),
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                },
            ),
            mod_listing(
                opt_c,
                Version {
                    version: "1.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-05".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_hex(&opt_c_v1),
                    size_bytes: opt_c_v1.len() as u64,
                    file_url: format!("{base_url}/opt-c-v1.wotwmod"),
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                },
            ),
        ],
    );

    let mut events: Vec<InstallProgressEvent> = Vec::new();
    let outcome = run_async(install_pack_into_dirs_cancellable(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        pack_id,
        &[req_a.to_string(), req_b.to_string(), opt_c.to_string()],
        true,
        HostPolicy::LoopbackOnly,
        None,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |event| events.push(event),
    ));
    server.join().expect("server thread");

    assert_eq!(
        outcome,
        InstallPipelineOutcome::Installed {
            scanned: true,
            defender_notice: None,
        }
    );
    assert!(events.iter().any(|e| e.mod_id == req_a));
    assert!(events.iter().any(|e| e.mod_id == opt_c));
    assert!(
        events.iter().any(|e| e.mod_id == pack_id
            && e.stage == InstallStage::Installing
            && e.percent == 100)
    );

    // Updated req_a stayed enabled; fresh opt_c stayed off.
    let profile = read_profile(&profile_path_for(&data_dir)).expect("read profile");
    assert!(profile.is_enabled(req_a));
    assert!(!profile.is_enabled(opt_c));

    let after_state = state::load_state(&state_dir);
    assert_eq!(
        after_state
            .keep_enabled_after_update
            .get(req_a)
            .map(String::as_str),
        Some("2.0.0")
    );
    assert!(!after_state.keep_enabled_after_update.contains_key(opt_c));

    let snapshot = build_installed_snapshot(&data_dir, &after_state, false).expect("snapshot");
    let req_a_info = snapshot.mods.iter().find(|m| m.id == req_a).expect("req_a");
    assert_eq!(req_a_info.version, "2.0.0");
    assert!(req_a_info.enabled);
    assert!(req_a_info.scanned);
    let opt_c_info = snapshot.mods.iter().find(|m| m.id == opt_c).expect("opt_c");
    assert_eq!(opt_c_info.version, "1.0.0");
    assert!(!opt_c_info.enabled);
    assert!(opt_c_info.scanned);
}

#[test]
fn install_pack_rejects_unknown_or_missing_required_parts_and_cancels_cleanly() {
    use std::sync::atomic::AtomicBool;

    let dir = TempDir::new("install-pack-errors");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);

    let pack_id = "community.error-pack";
    let req_part = "pack.required-one";
    let opt_part = "pack.optional-one";

    let req_archive = build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{req_part}","version":"1.0.0","slot":"sound"}}"#),
        &vec![b'p'; 128 * 1024],
    );
    let (base_url, server) = spawn_mock_http_server(
        vec![(
            "/req.wotwmod".to_string(),
            MockResponse {
                status_line: "200 OK",
                body: req_archive.clone(),
            },
        )],
        1,
    );

    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![
            Part {
                mod_id: req_part.to_string(),
                required: true,
            },
            Part {
                mod_id: opt_part.to_string(),
                required: false,
            },
        ],
        vec![
            mod_listing(
                req_part,
                Version {
                    version: "1.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-01".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_hex(&req_archive),
                    size_bytes: req_archive.len() as u64,
                    file_url: format!("{base_url}/req.wotwmod"),
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                },
            ),
            mod_listing(
                opt_part,
                Version {
                    version: "1.0.0".to_string(),
                    game_build: 27_174_492,
                    date: "2026-12-01".to_string(),
                    notes: String::new(),
                    bundle_sha256: sha256_hex(&req_archive),
                    size_bytes: req_archive.len() as u64,
                    file_url: format!("{base_url}/opt.wotwmod"),
                    fallback_url: None,
                    pulled: None,
                    not_working_on: Vec::new(),
                    not_working_from: None,
                    start_file: None,
                    signature_paths: None,
                },
            ),
        ],
    );

    // 1. Unknown part ID rejected before any download.
    let unknown = run_async(install_pack_into_dirs_cancellable(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        pack_id,
        &[req_part.to_string(), "stranger.mod".to_string()],
        false,
        HostPolicy::LoopbackOnly,
        None,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert!(matches!(unknown, InstallPipelineOutcome::Failed(_)));

    // 2. Missing required part (only optional requested while required not installed) rejected.
    let missing_req = run_async(install_pack_into_dirs_cancellable(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        pack_id,
        &[opt_part.to_string()],
        false,
        HostPolicy::LoopbackOnly,
        None,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert!(matches!(missing_req, InstallPipelineOutcome::Failed(_)));

    // 3. Mid-download cancellation returns Cancelled and leaves no temp files behind.
    let cancel_flag = Arc::new(AtomicBool::new(false));
    let cancel_trigger = Arc::clone(&cancel_flag);
    let cancelled = run_async(install_pack_into_dirs_cancellable(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        pack_id,
        &[req_part.to_string()],
        false,
        HostPolicy::LoopbackOnly,
        Some(cancel_flag.as_ref()),
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        move |_| {
            cancel_trigger.store(true, Ordering::Relaxed);
        },
    ));
    server.join().expect("server thread");

    assert_eq!(cancelled, InstallPipelineOutcome::Cancelled);
    assert!(!mods_dir.join(format!("{req_part}.wotwmod")).exists());
    let leftover_tmps: Vec<_> = fs::read_dir(&mods_dir)
        .expect("read Mods")
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
        .collect();
    assert!(leftover_tmps.is_empty());
}

#[test]
fn update_preferences_serializes_and_deserializes_matching_typescript_contract() {
    let mut overrides = std::collections::BTreeMap::new();
    overrides.insert("legacy05.module3-active-26369083".to_string(), false);
    let prefs = UpdatePreferences {
        auto_update_enabled: true,
        per_mod_overrides: overrides,
        save_version_warning: true,
    };

    let value = serde_json::to_value(&prefs).expect("serialize UpdatePreferences");
    assert_eq!(value["autoUpdateEnabled"], true);
    assert_eq!(
        value["perModOverrides"]["legacy05.module3-active-26369083"],
        false
    );
    assert_eq!(value["saveVersionWarning"], true);

    let round_trip: UpdatePreferences =
        serde_json::from_value(value).expect("deserialize UpdatePreferences");
    assert_eq!(round_trip, prefs);
}

fn write_plain_zip(path: &Path, entries: &[(&str, &[u8])]) {
    let file = fs::File::create(path).expect("create zip");
    let mut writer = zip::ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for &(name, data) in entries {
        writer.start_file(name, opts).expect("start entry");
        writer.write_all(data).expect("write entry");
    }
    writer.finish().expect("finish zip");
}

fn empty_snapshot() -> InstalledModsSnapshot {
    InstalledModsSnapshot {
        mods: vec![],
        tools: vec![],
        overlays: vec![],
        game_running: false,
        profile_error: None,
        duplicate_ids: vec![],
        installed_packs: vec![],
    }
}

#[test]
fn snapshot_lists_installed_tools_and_overlays_from_state() {
    let dir = TempDir::new("snapshot-tools-overlays");
    let data_dir = dir.path().join("data");

    let mut saved = LauncherState::default();
    saved.installed_tools.insert(
        "crow.helper".to_string(),
        state::InstalledToolRecord {
            id: "crow.helper".to_string(),
            version: "1.0.0".to_string(),
            sha256: "a".repeat(64),
            size_bytes: 10,
            start_file: Some("helper.exe".to_string()),
            scanned: true,
            excluded_defender: false,
            installed_at: "2026-12-15T00:00:00Z".to_string(),
        },
    );
    saved.installed_overlays.insert(
        "crow.reshade".to_string(),
        state::InstalledOverlayRecord {
            id: "crow.reshade".to_string(),
            version: "6.9.0".to_string(),
            sha256: "b".repeat(64),
            size_bytes: 20,
            enabled: true,
            scanned: false,
            excluded_defender: true,
            start_file: None,
            file_count: 3,
            installed_at: "2026-12-15T00:00:00Z".to_string(),
        },
    );

    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    assert_eq!(snapshot.tools.len(), 1);
    assert_eq!(snapshot.overlays.len(), 1);

    let json = serde_json::to_value(&snapshot).expect("serialize snapshot");
    assert_eq!(json["tools"][0]["id"], "crow.helper");
    assert_eq!(json["tools"][0]["startFile"], "helper.exe");
    assert_eq!(json["tools"][0]["scanned"], true);
    assert_eq!(json["tools"][0]["excludedDefender"], false);
    assert_eq!(json["tools"][0]["sizeBytes"], 10);
    assert_eq!(json["overlays"][0]["id"], "crow.reshade");
    assert_eq!(json["overlays"][0]["enabled"], true);
    assert_eq!(json["overlays"][0]["excludedDefender"], true);
    assert_eq!(json["overlays"][0]["fileCount"], 3);
    assert!(json["overlays"][0]["startFile"].is_null());
}

#[test]
fn install_results_for_low_space_defender_cancel_and_conflict_serialize_for_the_bridge() {
    let low = serde_json::to_value(InstallModResult::LowDiskSpace {
        available_bytes: 5,
        required_bytes: 10,
        snapshot: empty_snapshot(),
    })
    .expect("serialize low space");
    assert_eq!(low["outcome"], "lowDiskSpace");
    assert_eq!(low["freeBytes"], 5);
    assert_eq!(low["requiredBytes"], 10);
    assert!(low["snapshot"]["tools"].is_array());

    let cancelled = serde_json::to_value(InstallModResult::DefenderCancelled {
        reason: "Administrator permission was cancelled".to_string(),
        uac_cancelled: true,
        snapshot: empty_snapshot(),
    })
    .expect("serialize defender cancelled");
    assert_eq!(cancelled["outcome"], "defenderCancelled");
    assert_eq!(cancelled["uacCancelled"], true);

    let conflict = serde_json::to_value(InstallModResult::Conflict {
        conflict_with: Some("crow.reshade".to_string()),
        reason: "clash".to_string(),
        snapshot: empty_snapshot(),
    })
    .expect("serialize conflict");
    assert_eq!(conflict["outcome"], "conflict");
    assert_eq!(conflict["reason"], "clash");

    let toggled = serde_json::to_value(super::OverlayActionResult::Conflict {
        conflict_with: Some("crow.reshade".to_string()),
        reason: "clash".to_string(),
        snapshot: empty_snapshot(),
    })
    .expect("serialize overlay action");
    assert_eq!(toggled["outcome"], "conflict");
    let game_running = serde_json::to_value(super::OverlayActionResult::GameRunning {
        snapshot: empty_snapshot(),
    })
    .expect("serialize overlay game running");
    assert_eq!(game_running["outcome"], "gameRunning");
}

#[test]
fn removing_a_mod_forgets_its_previous_version_hash() {
    let dir = TempDir::new("remove-forgets-previous");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");
    let archive = build_wotwmod_bytes(
        r#"{"formatVersion":1,"id":"test.prev","version":"1.0.0"}"#,
        b"payload",
    );
    fs::write(mods_dir.join("test.prev.wotwmod"), archive).expect("write mod");

    let mut saved = LauncherState::default();
    saved
        .previous_mod_hashes
        .insert("test.prev".to_string(), "a".repeat(64));
    state::save_state(&state_dir, &saved).expect("save state");

    let res = remove_mod_in_dir(&data_dir, &state_dir, "test.prev", false).expect("remove");
    assert!(matches!(res, ModActionResult::Ok { .. }));
    assert!(state::load_state(&state_dir).previous_mod_hashes.is_empty());
}

#[test]
fn overlay_actions_report_conflict_game_running_and_unknown_overlay() {
    let dir = TempDir::new("overlay-actions");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let overlays_root = dir.path().join("Overlays");
    let game_dir = dir.path().join("Game");
    fs::create_dir_all(&game_dir).expect("create game dir");
    fs::write(game_dir.join(crate::game::GAME_EXE_NAME), b"stub").expect("write exe");

    let saved = LauncherState {
        game_folder: Some(game_dir.to_string_lossy().into_owned()),
        ..LauncherState::default()
    };
    state::save_state(&state_dir, &saved).expect("save state");

    let zip_a = dir.path().join("a.zip");
    write_plain_zip(&zip_a, &[("dxgi.dll", b"a-dxgi")]);
    let zip_b = dir.path().join("b.zip");
    write_plain_zip(&zip_b, &[("dxgi.dll", b"b-dxgi")]);

    for (id, zip, enable_after) in [("crow.a", &zip_a, true), ("other.b", &zip_b, false)] {
        super::overlays::install_overlay_from_verified_zip(
            &overlays_root,
            Some(&game_dir),
            &state_dir,
            id,
            "1.0.0",
            &"c".repeat(64),
            10,
            zip,
            None,
            false,
            false,
            enable_after,
            false,
        )
        .expect("install overlay");
    }

    let toggle = |id: &str, enabled: bool, running: bool| {
        super::set_overlay_enabled_in_dirs(
            &data_dir,
            &overlays_root,
            &state_dir,
            id,
            enabled,
            running,
        )
        .expect("toggle overlay")
    };

    // The game is running: nothing changes.
    assert!(matches!(
        toggle("other.b", true, true),
        super::OverlayActionResult::GameRunning { .. }
    ));

    // A second overlay claiming dxgi.dll is refused with a conflict that names the first.
    match toggle("other.b", true, false) {
        super::OverlayActionResult::Conflict {
            reason, snapshot, ..
        } => {
            assert!(
                reason.contains("crow.a"),
                "reason should name crow.a: {reason}"
            );
            assert!(
                snapshot
                    .overlays
                    .iter()
                    .any(|o| o.id == "crow.a" && o.enabled)
            );
            assert!(
                snapshot
                    .overlays
                    .iter()
                    .any(|o| o.id == "other.b" && !o.enabled)
            );
        }
        other => panic!("expected Conflict, got {other:?}"),
    }

    // Unknown overlay ids are an Error outcome, not a crash.
    assert!(matches!(
        toggle("nope.nope", true, false),
        super::OverlayActionResult::Error { .. }
    ));

    // Switch the first off, then the second can go on.
    assert!(matches!(
        toggle("crow.a", false, false),
        super::OverlayActionResult::Ok { .. }
    ));
    assert!(matches!(
        toggle("other.b", true, false),
        super::OverlayActionResult::Ok { .. }
    ));
    assert_eq!(
        fs::read(game_dir.join("dxgi.dll")).expect("read dxgi"),
        b"b-dxgi"
    );

    // Removing needs the game closed too, then clears the files and the record.
    let blocked =
        super::remove_overlay_in_dirs(&data_dir, &overlays_root, &state_dir, "other.b", true)
            .expect("remove while running");
    assert!(matches!(
        blocked,
        super::OverlayActionResult::GameRunning { .. }
    ));
    let removed =
        super::remove_overlay_in_dirs(&data_dir, &overlays_root, &state_dir, "other.b", false)
            .expect("remove b");
    match removed {
        super::OverlayActionResult::Ok { snapshot, .. } => {
            assert!(!snapshot.overlays.iter().any(|o| o.id == "other.b"));
        }
        other => panic!("expected Ok, got {other:?}"),
    }
    assert!(!game_dir.join("dxgi.dll").exists());
}

#[test]
fn remove_tool_clears_its_folder_and_record() {
    let dir = TempDir::new("remove-tool");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let tools_root = dir.path().join("Tools");

    let zip_path = dir.path().join("t.zip");
    write_plain_zip(&zip_path, &[("helper.exe", b"stub")]);
    super::tools::install_tool_from_verified_zip(
        &tools_root,
        &state_dir,
        "crow.helper",
        "1.0.0",
        &"d".repeat(64),
        10,
        &zip_path,
        Some("helper.exe"),
        true,
        false,
    )
    .expect("install tool");
    assert!(tools_root.join("crow.helper").join("helper.exe").is_file());

    let res = super::remove_tool_in_dirs(&data_dir, &tools_root, &state_dir, "crow.helper")
        .expect("remove tool");
    match res {
        ModActionResult::Ok { snapshot } => assert!(snapshot.tools.is_empty()),
        other => panic!("expected Ok, got {other:?}"),
    }
    assert!(!tools_root.join("crow.helper").exists());

    // An invalid id never reaches the file system.
    assert!(super::remove_tool_in_dirs(&data_dir, &tools_root, &state_dir, "../escape").is_err());
}

// ---------------------------------------------------------------------------
// Hash-only recognition, remembered packs, pack-only parts, the 5 GiB cap
// ---------------------------------------------------------------------------

fn plain_version(version: &str, archive: &[u8], url: String) -> Version {
    Version {
        version: version.to_string(),
        game_build: 27_174_492,
        date: "2026-12-10".to_string(),
        notes: String::new(),
        bundle_sha256: sha256_hex(archive),
        size_bytes: archive.len() as u64,
        file_url: url,
        fallback_url: None,
        pulled: None,
        not_working_on: Vec::new(),
        not_working_from: None,
        start_file: None,
        signature_paths: None,
    }
}

fn part_archive(id: &str, version: &str, payload: &[u8]) -> Vec<u8> {
    build_wotwmod_bytes(
        &format!(r#"{{"formatVersion":4,"id":"{id}","version":"{version}","slot":"sound"}}"#),
        payload,
    )
}

fn pack_part(mod_id: &str, required: bool) -> Part {
    Part {
        mod_id: mod_id.to_string(),
        required,
    }
}

fn pack_only(mut listing: Listing) -> Listing {
    listing.pack_only = true;
    listing
}

fn install_pack_quietly(
    data_dir: &Path,
    state_dir: &Path,
    catalogue: &Catalogue,
    pack_id: &str,
    part_ids: &[&str],
) -> InstallPipelineOutcome {
    let ids: Vec<String> = part_ids.iter().map(ToString::to_string).collect();
    run_async(install_pack_into_dirs_cancellable(
        data_dir,
        state_dir,
        catalogue,
        1_797_249_600,
        Some(27_174_492),
        pack_id,
        &ids,
        false,
        HostPolicy::LoopbackOnly,
        None,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ))
}

fn serve(path: &str, body: &[u8]) -> (String, MockResponse) {
    (
        path.to_string(),
        MockResponse {
            status_line: "200 OK",
            body: body.to_vec(),
        },
    )
}

#[test]
fn a_pack_only_part_is_refused_on_its_own_and_installed_through_its_pack() {
    let dir = TempDir::new("pack-only-part");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let pack_id = "community.only-pack";
    let part_id = "pack.only-part";
    let archive = part_archive(part_id, "1.0.0", b"only-part-v1");

    let (base_url, server) = spawn_mock_http_server(vec![serve("/part.wotwmod", &archive)], 1);
    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![pack_part(part_id, true)],
        vec![pack_only(mod_listing(
            part_id,
            plain_version("1.0.0", &archive, format!("{base_url}/part.wotwmod")),
        ))],
    );

    // On its own: refused before anything is downloaded or written.
    let alone = run_async(install_mod_into_dirs(
        &data_dir,
        &state_dir,
        &catalogue,
        1_797_249_600,
        Some(27_174_492),
        part_id,
        None,
        false,
        HostPolicy::LoopbackOnly,
        || false,
        Arc::new(|_| DefenderOutcome::Clean),
        |_| {},
    ));
    assert_eq!(
        alone,
        InstallPipelineOutcome::Failed(super::installer::PACK_ONLY_MESSAGE.to_string())
    );
    assert!(
        !mods_dir_for(&data_dir)
            .join(format!("{part_id}.wotwmod"))
            .exists()
    );
    assert!(state::load_state(&state_dir).installed_packs.is_empty());

    // Through its pack: installed, the pack remembered, the file's hash recorded from the
    // download so the interface knows the file at once.
    let outcome = install_pack_quietly(&data_dir, &state_dir, &catalogue, pack_id, &[part_id]);
    server.join().expect("server thread");
    assert!(matches!(outcome, InstallPipelineOutcome::Installed { .. }));

    let saved = state::load_state(&state_dir);
    assert_eq!(saved.installed_packs, vec![pack_id.to_string()]);
    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    assert_eq!(snapshot.installed_packs, vec![pack_id.to_string()]);
    let info = snapshot
        .mods
        .iter()
        .find(|m| m.id == part_id)
        .expect("part");
    assert_eq!(info.sha256.as_deref(), Some(sha256_hex(&archive).as_str()));
    assert!(!info.hash_pending);

    // Removing the last part through Redline forgets the pack and the file's hash record.
    let removed = super::remove_mods_forgetting_packs(
        &data_dir,
        &state_dir,
        &[part_id.to_string()],
        false,
        Some(&catalogue),
    )
    .expect("remove");
    match removed {
        ModActionResult::Ok { snapshot } => assert!(snapshot.installed_packs.is_empty()),
        other => panic!("expected Ok, got {other:?}"),
    }
    let after = state::load_state(&state_dir);
    assert!(after.installed_packs.is_empty());
    assert!(after.file_hashes.is_empty());
}

#[test]
fn a_file_that_only_claims_a_parts_id_and_version_is_replaced_by_the_real_one() {
    let dir = TempDir::new("pack-fake-part");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("Mods");
    let pack_id = "community.fake-pack";
    let part_id = "pack.fake-part";

    let real = part_archive(part_id, "1.0.0", b"the real file");
    let fake = part_archive(part_id, "1.0.0", b"an edited file, same id and version");
    let part_path = mods_dir.join(format!("{part_id}.wotwmod"));
    fs::write(&part_path, &fake).expect("write fake");

    let (base_url, server) = spawn_mock_http_server(vec![serve("/real.wotwmod", &real)], 1);
    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![pack_part(part_id, true)],
        vec![mod_listing(
            part_id,
            plain_version("1.0.0", &real, format!("{base_url}/real.wotwmod")),
        )],
    );

    let outcome = install_pack_quietly(&data_dir, &state_dir, &catalogue, pack_id, &[part_id]);
    server.join().expect("server thread");
    assert!(matches!(outcome, InstallPipelineOutcome::Installed { .. }));
    assert_eq!(fs::read(&part_path).expect("read"), real);
}

#[test]
fn a_required_part_left_out_of_the_request_counts_only_when_its_file_matches_by_hash() {
    let dir = TempDir::new("pack-required-by-hash");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("Mods");
    let pack_id = "community.two-part-pack";
    let part_a = "pack.part-a";
    let part_b = "pack.part-b";

    let a_archive = part_archive(part_a, "1.0.0", b"a");
    let b_real = part_archive(part_b, "1.0.0", b"b real");
    let b_fake = part_archive(part_b, "1.0.0", b"b faked");
    let b_path = mods_dir.join(format!("{part_b}.wotwmod"));

    let (base_url, server) = spawn_mock_http_server(vec![serve("/a.wotwmod", &a_archive)], 1);
    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![pack_part(part_a, true), pack_part(part_b, true)],
        vec![
            mod_listing(
                part_a,
                plain_version("1.0.0", &a_archive, format!("{base_url}/a.wotwmod")),
            ),
            mod_listing(
                part_b,
                plain_version("1.0.0", &b_real, format!("{base_url}/b.wotwmod")),
            ),
        ],
    );

    // Only the id and version are right: part B does not count as installed.
    fs::write(&b_path, &b_fake).expect("write fake b");
    let refused = install_pack_quietly(&data_dir, &state_dir, &catalogue, pack_id, &[part_a]);
    assert_eq!(
        refused,
        InstallPipelineOutcome::Failed(
            "Every required part of this pack must be included.".to_string()
        )
    );
    assert!(state::load_state(&state_dir).installed_packs.is_empty());

    // The real file counts.
    fs::write(&b_path, &b_real).expect("write real b");
    let outcome = install_pack_quietly(&data_dir, &state_dir, &catalogue, pack_id, &[part_a]);
    server.join().expect("server thread");
    assert!(matches!(outcome, InstallPipelineOutcome::Installed { .. }));
    assert_eq!(
        state::load_state(&state_dir).installed_packs,
        vec![pack_id.to_string()]
    );
}

#[test]
fn installing_a_second_pack_downloads_only_what_the_first_one_did_not_bring() {
    let dir = TempDir::new("two-packs-share-a-part");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let shared = "pack.shared";
    let only_b = "pack.only-b";
    let shared_archive = part_archive(shared, "1.0.0", b"shared");
    let b_archive = part_archive(only_b, "1.0.0", b"only b");

    // Each part is served once: a second request for the shared part would find no route
    // left (the server stops after two requests) and the second install would fail.
    let (base_url, server) = spawn_mock_http_server(
        vec![
            serve("/shared.wotwmod", &shared_archive),
            serve("/b.wotwmod", &b_archive),
        ],
        2,
    );
    let mut catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        "community.pack-a",
        vec![pack_part(shared, true)],
        vec![
            pack_only(mod_listing(
                shared,
                plain_version(
                    "1.0.0",
                    &shared_archive,
                    format!("{base_url}/shared.wotwmod"),
                ),
            )),
            pack_only(mod_listing(
                only_b,
                plain_version("1.0.0", &b_archive, format!("{base_url}/b.wotwmod")),
            )),
        ],
    );
    let mut pack_b = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        "community.pack-b",
        vec![pack_part(shared, true), pack_part(only_b, true)],
        Vec::new(),
    )
    .listings
    .remove(0);
    pack_b.title = "Pack B".to_string();
    catalogue.listings.push(pack_b);

    let first = install_pack_quietly(
        &data_dir,
        &state_dir,
        &catalogue,
        "community.pack-a",
        &[shared],
    );
    assert!(matches!(first, InstallPipelineOutcome::Installed { .. }));
    let second = install_pack_quietly(
        &data_dir,
        &state_dir,
        &catalogue,
        "community.pack-b",
        &[shared, only_b],
    );
    server.join().expect("server thread");
    assert!(matches!(second, InstallPipelineOutcome::Installed { .. }));

    // Both packs are remembered; the shared part is on disk once.
    let saved = state::load_state(&state_dir);
    assert_eq!(
        saved.installed_packs,
        vec![
            "community.pack-a".to_string(),
            "community.pack-b".to_string()
        ]
    );
    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    assert_eq!(snapshot.mods.len(), 2);

    // Removing pack B's own part leaves both packs with something: both stay remembered.
    let removed = super::remove_mods_forgetting_packs(
        &data_dir,
        &state_dir,
        &[only_b.to_string()],
        false,
        Some(&catalogue),
    )
    .expect("remove");
    assert!(matches!(removed, ModActionResult::Ok { .. }));
    assert_eq!(state::load_state(&state_dir).installed_packs.len(), 2);

    // Removing the shared part empties both.
    let removed = super::remove_mods_forgetting_packs(
        &data_dir,
        &state_dir,
        &[shared.to_string()],
        false,
        Some(&catalogue),
    )
    .expect("remove");
    assert!(matches!(removed, ModActionResult::Ok { .. }));
    assert!(state::load_state(&state_dir).installed_packs.is_empty());
}

#[test]
fn forgetting_keeps_a_pack_the_catalogue_no_longer_lists_and_a_pack_with_a_part_left() {
    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        "community.pack",
        vec![pack_part("pack.one", true), pack_part("pack.two", false)],
        Vec::new(),
    );
    let mut saved = LauncherState::default();
    saved.remember_pack("community.pack");
    saved.remember_pack("community.unlisted-pack");

    let mut ids = std::collections::BTreeSet::new();
    ids.insert("pack.two".to_string());
    assert!(!super::forget_emptied_packs(&mut saved, &catalogue, &ids));
    assert_eq!(saved.installed_packs.len(), 2);

    ids.clear();
    assert!(super::forget_emptied_packs(&mut saved, &catalogue, &ids));
    assert_eq!(saved.installed_packs, vec!["community.unlisted-pack"]);
}

#[test]
fn a_hand_dropped_file_is_pending_until_hashed_and_a_folder_mod_never_gets_a_hash() {
    let dir = TempDir::new("snapshot-pending");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("Mods");

    let archive = part_archive("dropped.mod", "1.0.0", b"dropped by hand");
    fs::write(mods_dir.join("whatever-name.wotwmod"), &archive).expect("write");
    let folder = mods_dir.join("folder-mod");
    fs::create_dir_all(&folder).expect("folder");
    fs::write(
        folder.join("mod.json"),
        r#"{"id":"folder.mod","version":"1.0.0"}"#,
    )
    .expect("manifest");

    let saved = state::load_state(&state_dir);
    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    let dropped = snapshot
        .mods
        .iter()
        .find(|m| m.id == "dropped.mod")
        .expect("dropped");
    assert!(dropped.hash_pending);
    assert_eq!(dropped.sha256, None);
    let folder_mod = snapshot
        .mods
        .iter()
        .find(|m| m.id == "folder.mod")
        .expect("folder");
    assert!(!folder_mod.hash_pending);
    assert_eq!(folder_mod.sha256, None);

    // The background thread fills the hash in and says so once per file.
    let (tx, rx) = std::sync::mpsc::channel();
    let runtime = super::ModsRuntime::default();
    runtime.start_background_hashing(data_dir.clone(), state_dir.clone(), move || {
        let _ = tx.send(());
    });
    rx.recv_timeout(std::time::Duration::from_secs(30))
        .expect("the hash was announced");

    let saved = state::load_state(&state_dir);
    let snapshot = build_installed_snapshot(&data_dir, &saved, false).expect("snapshot");
    let dropped = snapshot
        .mods
        .iter()
        .find(|m| m.id == "dropped.mod")
        .expect("dropped");
    assert!(!dropped.hash_pending);
    assert_eq!(
        dropped.sha256.as_deref(),
        Some(sha256_hex(&archive).as_str())
    );
}

#[test]
fn the_download_cap_is_5_gib_and_sizes_above_2_gib_are_handled_as_u64() {
    use super::installer::MAX_DOWNLOAD_BYTES;
    const GIB: u64 = 1024 * 1024 * 1024;
    assert_eq!(MAX_DOWNLOAD_BYTES, 5 * GIB);

    let dir = TempDir::new("cap-5-gib");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mod_id = "huge.mod";
    let sized = |size_bytes: u64| {
        let mut version = plain_version(
            "1.0.0",
            b"unused",
            // Nothing listens here: a size that passes the checks fails at the download.
            "http://127.0.0.1:9/huge.wotwmod".to_string(),
        );
        version.size_bytes = size_bytes;
        test_catalogue("2026-12-13T12:00:00Z", mod_id, version)
    };
    let try_install = |catalogue: &Catalogue| {
        run_async(super::installer::install_mod_into_dirs_with_options(
            &data_dir,
            &state_dir,
            catalogue,
            1_797_249_600,
            Some(27_174_492),
            mod_id,
            Some("1.0.0"),
            false,
            // The free-space check reads this machine's disk, which is not what is tested.
            true,
            HostPolicy::LoopbackOnly,
            None,
            || false,
            Arc::new(|_| DefenderOutcome::Clean),
            |_| {},
        ))
    };

    // 3 GiB (above the old 2 GiB cap) and 5 GiB pass the size check and reach the download.
    for size in [3 * GIB, 5 * GIB] {
        match try_install(&sized(size)) {
            InstallPipelineOutcome::Failed(reason) => {
                assert_ne!(reason, RECORD_MISMATCH_MESSAGE, "size {size} was refused");
            }
            other => panic!("expected the download to fail, got {other:?}"),
        }
    }
    // One byte over 5 GiB, and a zero size, are refused as a mismatch with the record.
    for size in [5 * GIB + 1, 0] {
        assert_eq!(
            try_install(&sized(size)),
            InstallPipelineOutcome::Failed(RECORD_MISMATCH_MESSAGE.to_string())
        );
    }

    // The free-space check works on the real size: it asks for twice 5 GiB.
    let low = super::cache::check_free_space_with_available(Some(9 * GIB), 5 * GIB)
        .expect("9 GiB free is not enough for a 5 GiB mod");
    assert_eq!(low.required_bytes, 10 * GIB);
    assert!(super::cache::check_free_space_with_available(Some(10 * GIB), 5 * GIB).is_none());
}

#[test]
fn installing_only_the_missing_part_leaves_an_older_installed_part_alone() {
    let dir = TempDir::new("pack-missing-only");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("Mods");
    let pack_id = "community.repair-pack";
    let part_a = "pack.repair-a";
    let part_b = "pack.repair-b";

    // Part A is here at its old version; the catalogue now has a newer one that must NOT be
    // fetched by a repair of part B (the server has a route for B only).
    let a_old = part_archive(part_a, "1.0.0", b"a old");
    let a_new = part_archive(part_a, "2.0.0", b"a new");
    let b_archive = part_archive(part_b, "1.0.0", b"b");
    let a_path = mods_dir.join(format!("{part_a}.wotwmod"));
    fs::write(&a_path, &a_old).expect("write a");

    let (base_url, server) = spawn_mock_http_server(vec![serve("/b.wotwmod", &b_archive)], 1);
    let mut a_listing = mod_listing(
        part_a,
        plain_version("1.0.0", &a_old, format!("{base_url}/a-old.wotwmod")),
    );
    let mut newer = plain_version("2.0.0", &a_new, format!("{base_url}/a-new.wotwmod"));
    newer.date = "2026-12-12".to_string();
    a_listing.versions.push(newer);
    let catalogue = pack_test_catalogue(
        "2026-12-13T12:00:00Z",
        pack_id,
        vec![pack_part(part_a, true), pack_part(part_b, true)],
        vec![
            a_listing,
            mod_listing(
                part_b,
                plain_version("1.0.0", &b_archive, format!("{base_url}/b.wotwmod")),
            ),
        ],
    );

    let outcome = install_pack_quietly(&data_dir, &state_dir, &catalogue, pack_id, &[part_b]);
    server.join().expect("server thread");
    assert!(matches!(outcome, InstallPipelineOutcome::Installed { .. }));
    assert_eq!(fs::read(&a_path).expect("read a"), a_old);
    assert!(mods_dir.join(format!("{part_b}.wotwmod")).is_file());
    assert_eq!(
        state::load_state(&state_dir).installed_packs,
        vec![pack_id.to_string()]
    );
}

#[test]
fn settings_without_an_interface_size_read_as_auto_and_odd_sizes_are_refused() {
    let old = r#"{ "startPage": "home", "glassEnabled": true, "crashReports": false, "cacheAutoClean": false }"#;
    let settings: super::LauncherSettings = serde_json::from_str(old).expect("old settings parse");
    assert_eq!(settings.ui_scale, "auto");
    assert!(super::validate_ui_scale("auto").is_ok());
    for choice in super::UI_SCALE_CHOICES {
        assert!(
            super::validate_ui_scale(choice).is_ok(),
            "{choice} is a choice"
        );
    }
    for bad in ["", "Auto", "50", "135", "1.5", "300"] {
        assert!(
            super::validate_ui_scale(bad).is_err(),
            "{bad} must be refused"
        );
        assert_eq!(super::normalize_ui_scale(bad), "auto");
    }
    assert_eq!(super::normalize_ui_scale("175"), "175");
    assert!(settings.auto_download_launcher_updates);
    assert_eq!(settings.skipped_update_version, None);
    assert_eq!(super::sanitize_skipped_update_version(None), None);
    assert_eq!(super::sanitize_skipped_update_version(Some("   ")), None);
    assert_eq!(
        super::sanitize_skipped_update_version(Some("  0.3.0  ")).as_deref(),
        Some("0.3.0")
    );
    let long = "a".repeat(80);
    assert_eq!(
        super::sanitize_skipped_update_version(Some(&long))
            .as_deref()
            .map(str::len),
        Some(64)
    );
}

#[test]
fn disabling_a_pack_disables_all_parts_in_profile_and_stays_off_after_reconcile() {
    let dir = TempDir::new("pack-disable");
    let data_dir = dir.path().join("data");
    let state_dir = dir.path().join("state");
    let mods_dir = mods_dir_for(&data_dir);
    let profile_path = profile_path_for(&data_dir);
    fs::create_dir_all(&mods_dir).expect("create Mods");

    let part_tripod = "pack.tripod-part";
    let part_sound = "pack.sound-part";
    let part_missing_file = "pack.stale-part";
    let other_tripod = "other.tripod-mod";

    fs::write(
        mods_dir.join(format!("{part_tripod}.wotwmod")),
        build_wotwmod_bytes(
            &format!(
                r#"{{"formatVersion":1,"id":"{part_tripod}","version":"1.0.0","slot":"tripod"}}"#
            ),
            b"t",
        ),
    )
    .expect("write tripod part");
    fs::write(
        mods_dir.join(format!("{part_sound}.wotwmod")),
        build_wotwmod_bytes(
            &format!(
                r#"{{"formatVersion":4,"id":"{part_sound}","version":"1.0.0","slot":"sound"}}"#
            ),
            b"s",
        ),
    )
    .expect("write sound part");
    fs::write(
        mods_dir.join(format!("{other_tripod}.wotwmod")),
        build_wotwmod_bytes(
            &format!(
                r#"{{"formatVersion":1,"id":"{other_tripod}","version":"1.0.0","slot":"tripod"}}"#
            ),
            b"o",
        ),
    )
    .expect("write other tripod");

    // Enable the pack's parts (plus a stale enabled part whose file is no longer on disk).
    let mut initial_profile = ModProfile {
        enabled_tripod_mod_id: part_tripod.to_string(),
        enabled_local_mod_ids: vec![part_sound.to_string(), part_missing_file.to_string()],
        ..ModProfile::default()
    };
    initial_profile.enabled_local_mod_ids.sort();
    write_profile(&profile_path, &initial_profile).expect("seed profile");

    // Simulate pending keep_enabled_after_update markers from an earlier update.
    let mut saved = state::load_state(&state_dir);
    saved
        .keep_enabled_after_update
        .insert(part_tripod.to_string(), "1.0.0".to_string());
    saved
        .keep_enabled_after_update
        .insert(part_sound.to_string(), "1.0.0".to_string());
    state::save_state(&state_dir, &saved).expect("save state");

    // Disable all pack parts at once.
    let res = set_mods_enabled_in_dir(
        &data_dir,
        &state_dir,
        &[
            part_tripod.to_string(),
            part_sound.to_string(),
            part_missing_file.to_string(),
        ],
        false,
        false,
    )
    .expect("disable pack parts");
    match res {
        ModActionResult::Ok { snapshot } => {
            assert!(snapshot.mods.iter().all(|m| !m.enabled));
        }
        other => panic!("expected Ok, got {other:?}"),
    }

    // Every pack part — including the one missing on disk — is removed from profile.json.
    let after_disable = read_profile(&profile_path).expect("read profile");
    assert!(!after_disable.is_enabled(part_tripod));
    assert!(!after_disable.is_enabled(part_sound));
    assert!(!after_disable.is_enabled(part_missing_file));

    // Reconcile must not re-enable any disabled pack part.
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false).expect("reconcile");
    let after_reconcile = read_profile(&profile_path).expect("read profile after reconcile");
    assert!(!after_reconcile.is_enabled(part_tripod));
    assert!(!after_reconcile.is_enabled(part_sound));

    // Also verify displacing an updated tripod mod clears its keep_enabled_after_update marker.
    set_mod_enabled_in_dir(&data_dir, &state_dir, part_tripod, true, false)
        .expect("re-enable pack tripod");
    let mut saved = state::load_state(&state_dir);
    saved
        .keep_enabled_after_update
        .insert(part_tripod.to_string(), "1.0.0".to_string());
    state::save_state(&state_dir, &saved).expect("save marker");

    set_mod_enabled_in_dir(&data_dir, &state_dir, other_tripod, true, false)
        .expect("enable competing tripod");
    reconcile_keep_enabled_in_dir(&data_dir, &state_dir, false)
        .expect("reconcile after displacement");
    let final_profile = read_profile(&profile_path).expect("read final profile");
    assert!(final_profile.is_enabled(other_tripod));
    assert!(!final_profile.is_enabled(part_tripod));
}

/// Linux: the compatdata folder is often a symlink (Steam Deck SD card). A link above the Wine
/// prefix is fine; a link in the Mods folder, or as the Mods folder, is still refused.
#[cfg(unix)]
#[test]
fn links_above_the_wine_prefix_are_allowed_but_links_in_mods_are_refused() {
    let dir = TempDir::new("wine-links");
    let card = dir.path().join("card");
    let data_dir = card
        .join("pfx/drive_c/users/steamuser/AppData/LocalLow/FlipSwitch Games/War of the Worlds");
    let mods_dir = data_dir.join("Mods");
    fs::create_dir_all(&mods_dir).expect("create Mods folder");
    let compatdata = dir.path().join("compatdata");
    std::os::unix::fs::symlink(&card, &compatdata).expect("link compatdata");

    let linked_data_dir = compatdata
        .join("pfx/drive_c/users/steamuser/AppData/LocalLow/FlipSwitch Games/War of the Worlds");
    assert!(super::ensure_not_reparse_point(&linked_data_dir).is_ok());
    assert!(super::ensure_not_reparse_point(&linked_data_dir.join("Mods")).is_ok());

    let outside = dir.path().join("elsewhere");
    fs::create_dir_all(&outside).expect("create outside folder");
    std::os::unix::fs::symlink(&outside, mods_dir.join("sneaky")).expect("link inside Mods");
    assert!(super::ensure_not_reparse_point(&mods_dir.join("sneaky")).is_err());

    fs::remove_dir_all(&mods_dir).expect("remove Mods folder");
    std::os::unix::fs::symlink(&outside, &mods_dir).expect("link as Mods");
    assert!(super::ensure_not_reparse_point(&mods_dir).is_err());
}

#[test]
fn an_exception_granted_this_session_is_not_asked_for_again() {
    let asked = Arc::new(std::sync::Mutex::new(Vec::<Vec<PathBuf>>::new()));
    let asked_by = Arc::clone(&asked);
    let runtime = crate::mods::ModsRuntime::default();
    let excluder = runtime.excluder_with(move |folders| {
        asked_by.lock().expect("lock").push(folders.to_vec());
        crate::mods::defender::DefenderExclusionResult::Added
    });
    let folder = |name: &str| PathBuf::from(name);

    excluder(&[folder("game")]);
    // The game folder alone does not cover an overlay: only the missing folder is asked for.
    excluder(&[folder("game"), folder("overlay")]);
    excluder(&[folder("game"), folder("overlay")]);
    assert_eq!(
        *asked.lock().expect("lock"),
        [vec![folder("game")], vec![folder("overlay")]]
    );

    let declined =
        runtime.excluder_with(|_| crate::mods::defender::DefenderExclusionResult::Cancelled);
    for _ in 0..2 {
        assert_eq!(
            declined(&[folder("tool")]),
            crate::mods::defender::DefenderExclusionResult::Cancelled
        );
    }
}
