use std::fs;
use std::io::Read as _;
use std::io::Write as _;
use std::net::TcpListener;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::thread;

use crate::catalogue::fetch::ApiHostPolicy;
use crate::state;

use super::DraftAttachmentKind;
use super::FlagReportResult;
use super::ListReportsFilter;
use super::ReportSort;
use super::ReportStatus;
use super::ReportSubject;
use super::ReportsRuntime;
use super::SubmitBugReportInput;
use super::SubmitBugReportResult;
use super::SubmitSupportInput;
use super::SubmitSupportResult;
use super::SupportTopic;
use super::api;
use super::attachments;
use super::build_my_reports_snapshot;
use super::outbox;
use super::scrub;
use super::submit_bug_report_with_outbox;
use super::submit_support_with_outbox;

static TEST_DIR_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> Self {
        let seq = TEST_DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("redline-reports-test-{label}-{pid}-{seq}"));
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

#[derive(Debug, Clone)]
struct CapturedRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

struct MockResponse {
    status: u16,
    content_type: String,
    extra_headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl MockResponse {
    fn json(status: u16, body: impl Into<String>) -> Self {
        Self {
            status,
            content_type: "application/json".to_string(),
            extra_headers: Vec::new(),
            body: body.into().into_bytes(),
        }
    }

    fn with_header(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.extra_headers.push((name.into(), value.into()));
        self
    }

    fn bytes(status: u16, content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status,
            content_type: content_type.to_string(),
            extra_headers: Vec::new(),
            body,
        }
    }
}

type MockHandler = Arc<dyn Fn(CapturedRequest) -> MockResponse + Send + Sync>;

fn read_http_request(socket: &mut std::net::TcpStream) -> Option<CapturedRequest> {
    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    let header_end;
    loop {
        let n = socket.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }

    let header_str = String::from_utf8_lossy(&raw[..header_end - 4]).into_owned();
    let mut lines = header_str.lines();
    let first_line = lines.next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();

    let mut headers = Vec::new();
    let mut content_length = 0usize;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_string();
            let val = v.trim().to_string();
            if key.eq_ignore_ascii_case("content-length") {
                content_length = val.parse::<usize>().unwrap_or(0);
            }
            headers.push((key, val));
        }
    }

    let mut body = raw[header_end..].to_vec();
    while body.len() < content_length {
        let n = socket.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Some(CapturedRequest {
        method,
        target,
        headers,
        body,
    })
}

fn spawn_mock_server(handler: MockHandler) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock reports server");
    let addr = listener.local_addr().expect("local addr");
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let handler = Arc::clone(&handler);
            thread::spawn(move || {
                let mut socket = stream;
                let Some(req) = read_http_request(&mut socket) else {
                    return;
                };
                let resp = handler(req);
                let status_text = match resp.status {
                    200 => "OK",
                    201 => "Created",
                    400 => "Bad Request",
                    403 => "Forbidden",
                    404 => "Not Found",
                    429 => "Too Many Requests",
                    503 => "Service Unavailable",
                    _ => "Status",
                };
                let mut head = format!(
                    "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp.status,
                    status_text,
                    resp.content_type,
                    resp.body.len()
                );
                for (k, v) in resp.extra_headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");
                let _ = socket.write_all(head.as_bytes());
                let _ = socket.write_all(&resp.body);
                let _ = socket.flush();
            });
        }
    });
    format!("http://127.0.0.1:{}", addr.port())
}

fn sample_png_bytes() -> Vec<u8> {
    vec![
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52,
    ]
}

fn sample_jpeg_bytes() -> Vec<u8> {
    vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, b'J', b'F', b'I', b'F']
}

fn sample_webp_bytes() -> Vec<u8> {
    let mut out = b"RIFF".to_vec();
    out.extend_from_slice(&[0x24, 0x00, 0x00, 0x00]);
    out.extend_from_slice(b"WEBP");
    out.extend_from_slice(b"VP8 ");
    out
}

fn sample_mp4_bytes() -> Vec<u8> {
    let mut out = vec![0x00, 0x00, 0x00, 0x18];
    out.extend_from_slice(b"ftypisom");
    out.extend_from_slice(&[0x00, 0x00, 0x02, 0x00]);
    out
}

fn sample_webm_bytes() -> Vec<u8> {
    vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x86, 0x81, 0x01]
}

fn sample_report_json(id: &str, mod_id: &str, status: &str, me_too: u64) -> String {
    format!(
        r#"{{
  "id": "{id}",
  "modId": "{mod_id}",
  "version": "2.2.1",
  "gameBuild": 27174492,
  "title": "Tripod audio cuts out on reload",
  "description": "After loading a save the horn audio stops playing.",
  "steps": "1. Load save\n2. Spawn tripod",
  "reporterDiscord": "player#1234",
  "status": "{status}",
  "knownKind": null,
  "fixedInVersion": null,
  "isGameBug": false,
  "notWorkingOnBuild": false,
  "creatorReply": null,
  "creatorReplyAt": null,
  "meTooCount": {me_too},
  "createdAt": "2026-12-14T10:00:00Z",
  "updatedAt": "2026-12-14T10:00:00Z",
  "attachments": []
}}"#
    )
}

#[test]
fn scrub_redacts_usernames_steam_ids_emails_and_ips_accurately() {
    let raw = "\
Mono path: C:\\Users\\AliceSmith\\AppData\\LocalLow\\FlipSwitch Games\\War of the Worlds\\Player.log\n\
Forward: C:/Users/Bob/Documents/game.cfg and /Users/Carol/Library and /home/dave/.config\n\
CustomProfile: D:\\Profiles\\AliceCustom\\Mods and user AliceSmith signed in\n\
Steam64: 76561198012345678\n\
Steam2: STEAM_0:1:543210\n\
Steam3: [U:1:987654]\n\
Labeled: steamId=1122334455, \"account_id\": \"99887766\", steam_id=76561198099999999\n\
Contact: player.one+test@example.co.uk\n\
IPv4: 192.168.1.42:27015 and 10.0.0.5 (not 999.1.1.1, not Unity 2022.3.14.1, not v1.2.3.4)\n\
IPv6: [2001:db8::1]:443 fe80::1%eth0 ::ffff:192.0.2.128 2001:0db8:85a3:0000:0000:8a2e:0370:7334\n\
Safe C++: UnityEngine::Object::Instantiate at 12:34:56\n";

    let result =
        scrub::scrub_log_text_with_env(raw, Some("AliceSmith"), Some(r"D:\Profiles\AliceCustom"));

    assert!(!result.text.contains("AliceSmith"));
    assert!(!result.text.contains("Bob"));
    assert!(!result.text.contains("Carol"));
    assert!(!result.text.contains("dave"));
    assert!(!result.text.contains("AliceCustom"));
    assert!(!result.text.contains("76561198012345678"));
    assert!(!result.text.contains("76561198099999999"));
    assert!(!result.text.contains("STEAM_0:1:543210"));
    assert!(!result.text.contains("[U:1:987654]"));
    assert!(!result.text.contains("1122334455"));
    assert!(!result.text.contains("99887766"));
    assert!(!result.text.contains("player.one+test@example.co.uk"));
    assert!(!result.text.contains("192.168.1.42"));
    assert!(!result.text.contains("10.0.0.5"));
    assert!(!result.text.contains("2001:db8::1"));
    assert!(!result.text.contains("fe80::1"));
    assert!(!result.text.contains("192.0.2.128"));
    assert!(!result.text.contains("0370:7334"));

    // Non-PII tokens must remain intact.
    assert!(
        result
            .text
            .contains("UnityEngine::Object::Instantiate at 12:34:56")
    );
    assert!(result.text.contains("999.1.1.1"));
    assert!(result.text.contains("2022.3.14.1"));
    assert!(result.text.contains("v1.2.3.4"));

    // Exact placeholder presence & counts.
    assert!(result.text.contains(r"C:\Users\<user>\AppData"));
    assert!(result.text.contains("C:/Users/<user>/Documents"));
    assert!(result.text.contains("/Users/<user>/Library"));
    assert!(result.text.contains("/home/<user>/.config"));
    assert!(result.text.contains("<email>"));
    assert!(result.text.contains("<ip>:27015"));
    assert!(result.text.contains("[<ip>]:443"));

    assert_eq!(result.redactions.usernames, 6);
    assert_eq!(result.redactions.steam_ids, 6);
    assert_eq!(result.redactions.emails, 1);
    assert_eq!(result.redactions.ips, 6);
    assert!(!result.truncated);
}

#[test]
fn scrub_strips_nuls_truncates_oversized_log_to_2mib_and_falls_back_to_prev() {
    let dir = TempDir::new("scrub-files");
    let runtime = ReportsRuntime::default();

    // No log files -> available = false.
    let missing = scrub::prepare_recent_log_in_dir_with_env(dir.path(), &runtime, None, None)
        .expect("missing log ok");
    assert!(!missing.available);
    assert_eq!(missing.file_name, None);

    // Fallback to Player-prev.log with NUL bytes.
    fs::write(
        dir.path().join("Player-prev.log"),
        b"Line 1\0with\0nul\nC:\\Users\\Tester\\file\n",
    )
    .expect("write Player-prev.log");
    let prev = scrub::prepare_recent_log_in_dir_with_env(dir.path(), &runtime, None, None)
        .expect("prev log ok");
    assert!(prev.available);
    assert_eq!(prev.file_name.as_deref(), Some("Player-prev.log"));
    assert!(!prev.truncated);
    assert_eq!(prev.redactions.usernames, 1);
    assert!(!prev.preview_text.contains('\0'));

    // Oversized Player.log (> 2 MiB) takes precedence and is truncated cleanly at a line boundary.
    let mut big = Vec::with_capacity(attachments::MAX_LOG_BYTES + 200_000);
    for idx in 0..45_000u32 {
        let line = format!(
            "2026-12-14 line {idx:06} from C:\\Users\\Tester\\game status ok payload-padding\n"
        );
        big.extend_from_slice(line.as_bytes());
    }
    assert!(big.len() > attachments::MAX_LOG_BYTES);
    fs::write(dir.path().join("Player.log"), &big).expect("write oversized Player.log");

    let prepared = scrub::prepare_recent_log_in_dir_with_env(dir.path(), &runtime, None, None)
        .expect("oversized Player.log ok");
    assert!(prepared.available);
    assert_eq!(prepared.file_name.as_deref(), Some("Player.log"));
    assert!(prepared.truncated);
    assert!(prepared.size_bytes <= attachments::MAX_LOG_BYTES as u64);
    assert!(prepared.preview_text.len() <= scrub::MAX_PREVIEW_BYTES);
    assert!(prepared.preview_text.contains("line 044999"));
    assert!(!prepared.preview_text.contains("Tester"));
}

#[test]
fn attachments_validate_magic_bytes_sizes_counts_and_encode_multipart() {
    let runtime = ReportsRuntime::default();

    // Magic bytes detection.
    assert_eq!(
        attachments::detect_image_format(&sample_png_bytes()),
        Some(attachments::ImageFormat::Png)
    );
    assert_eq!(
        attachments::detect_image_format(&sample_jpeg_bytes()),
        Some(attachments::ImageFormat::Jpeg)
    );
    assert_eq!(
        attachments::detect_image_format(&sample_webp_bytes()),
        Some(attachments::ImageFormat::Webp)
    );
    assert_eq!(attachments::detect_image_format(b"not an image"), None);

    assert_eq!(
        attachments::detect_clip_format(&sample_mp4_bytes()),
        Some(attachments::ClipFormat::Mp4)
    );
    assert_eq!(
        attachments::detect_clip_format(&sample_webm_bytes()),
        Some(attachments::ClipFormat::Webm)
    );
    assert_eq!(attachments::detect_clip_format(b"not a clip"), None);

    // Reject disguised image and oversized image.
    assert!(
        attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Image,
            "fake.png",
            b"<html>evil</html>".to_vec(),
        )
        .is_err()
    );
    assert!(
        attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Image,
            "huge.png",
            vec![0x89; attachments::MAX_IMAGE_BYTES + 1],
        )
        .is_err()
    );

    // Stage 4 valid screenshots, then 5th is rejected.
    let mut ids = Vec::new();
    for i in 0..4 {
        let staged = attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Image,
            &format!("..\\..\\shot {i}.png"),
            sample_png_bytes(),
        )
        .expect("stage image");
        assert!(staged.id.starts_with("draft-"));
        assert!(!staged.file_name.contains('\\'));
        assert!(!staged.file_name.contains(".."));
        assert!(
            staged
                .preview_data_url
                .as_deref()
                .is_some_and(|u| u.starts_with("data:image/png;base64,"))
        );
        ids.push(staged.id);
    }
    assert!(
        attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Image,
            "fifth.png",
            sample_png_bytes(),
        )
        .is_err()
    );

    // Stage 1 clip, then 2nd clip is rejected.
    let clip = attachments::stage_attachment_bytes(
        &runtime,
        DraftAttachmentKind::Clip,
        "repro.mp4",
        sample_mp4_bytes(),
    )
    .expect("stage clip");
    assert_eq!(clip.preview_data_url, None);
    assert!(
        attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Clip,
            "second.webm",
            sample_webm_bytes(),
        )
        .is_err()
    );

    // Remove one draft attachment.
    let remaining = runtime
        .remove_draft_attachment(&ids[0])
        .expect("remove draft");
    assert_eq!(remaining.len(), 4);

    // RFC 7578 multipart encoder.
    let (content_type, body) = attachments::encode_multipart_form_data(
        &[
            attachments::MultipartField {
                name: "modId".to_string(),
                value: "legacy05.module3-active-26369083".to_string(),
            },
            attachments::MultipartField {
                name: "title".to_string(),
                value: "Audio bug".to_string(),
            },
        ],
        &[attachments::MultipartFile {
            field_name: "images".to_string(),
            file_name: "shot\"evil\r\n.png".to_string(),
            content_type: "image/png".to_string(),
            bytes: sample_png_bytes(),
        }],
    );

    let boundary = content_type
        .strip_prefix("multipart/form-data; boundary=")
        .expect("boundary header");
    let body_lossy = String::from_utf8_lossy(&body);
    assert!(body_lossy.contains(&format!("--{boundary}\r\n")));
    assert!(body_lossy.contains(
        "Content-Disposition: form-data; name=\"modId\"\r\n\r\nlegacy05.module3-active-26369083\r\n"
    ));
    assert!(body_lossy.contains("Content-Disposition: form-data; name=\"images\"; filename=\"shot_evil__.png\"\r\nContent-Type: image/png\r\n\r\n"));
    assert!(body_lossy.ends_with(&format!("--{boundary}--\r\n")));
}

#[test]
fn outbox_enqueues_reloads_enforces_cap_cancels_and_flushes() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("outbox");
        let report_input = SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            launcher_version: None,
            version: Some("2.2.1".to_string()),
            game_build: Some(27_174_492),
            title: "Offline queued bug".to_string(),
            description: "Queued while server is unavailable.".to_string(),
            steps: "Step 1".to_string(),
            reporter_discord: None,
            not_working_on_build: false,
            is_suggestion: false,
            attachment_ids: Vec::new(),
            attach_log: true,
            attach_launcher_log: false,
            show_author_name: None,
            turnstile_token: None,
        };
        let files = vec![
            attachments::MultipartFile {
                field_name: "images".to_string(),
                file_name: "shot.png".to_string(),
                content_type: "image/png".to_string(),
                bytes: sample_png_bytes(),
            },
            attachments::MultipartFile {
                field_name: "log".to_string(),
                file_name: "Player.log".to_string(),
                content_type: "text/plain; charset=utf-8".to_string(),
                bytes: b"scrubbed log line\n".to_vec(),
            },
        ];

        let queued_report = outbox::enqueue_bug_report(
            dir.path(),
            &report_input,
            &files,
            true,
            false,
            "2026-12-14T12:00:00Z".to_string(),
        )
        .expect("enqueue bug report");
        assert_eq!(queued_report.attachment_count, 1);
        assert!(queued_report.has_log);
        assert!(outbox::blobs_dir_for(dir.path(), &queued_report.queue_id).is_dir());

        let queued_support = outbox::enqueue_support_request(
            dir.path(),
            &SubmitSupportInput {
                topic: SupportTopic::Install,
                description: "Cannot install the mod when offline.".to_string(),
                contact: Some("@player".to_string()),
                turnstile_token: None,
            },
            "2026-12-14T12:01:00Z".to_string(),
        )
        .expect("enqueue support");

        // Reload from disk and confirm persistence.
        let snapshot = outbox::snapshot_outbox(dir.path());
        assert_eq!(snapshot.reports.len(), 1);
        assert_eq!(snapshot.support.len(), 1);

        // Cancel a newly queued item and verify blobs are removed.
        let to_cancel = outbox::enqueue_bug_report(
            dir.path(),
            &report_input,
            &files,
            true,
            false,
            "2026-12-14T12:02:00Z".to_string(),
        )
        .expect("enqueue second report");
        let cancel_blob_dir = outbox::blobs_dir_for(dir.path(), &to_cancel.queue_id);
        assert!(cancel_blob_dir.is_dir());
        let after_cancel =
            outbox::cancel_queued_submission(dir.path(), &to_cancel.queue_id).expect("cancel");
        assert_eq!(after_cancel.reports.len(), 1);
        assert!(!cancel_blob_dir.exists());

        // Enforce 10-item cap.
        let cap_dir = TempDir::new("outbox-cap");
        for i in 0..outbox::MAX_OUTBOX_ITEMS {
            outbox::enqueue_support_request(
                cap_dir.path(),
                &SubmitSupportInput {
                    topic: SupportTopic::Other,
                    description: format!("Queued support message number {i}"),
                    contact: None,
                    turnstile_token: None,
                },
                "2026-12-14T12:00:00Z".to_string(),
            )
            .expect("enqueue under cap");
        }
        assert!(
            outbox::enqueue_support_request(
                cap_dir.path(),
                &SubmitSupportInput {
                    topic: SupportTopic::Other,
                    description: "Eleventh item should be refused cleanly.".to_string(),
                    contact: None,
                    turnstile_token: None,
                },
                "2026-12-14T12:00:00Z".to_string(),
            )
            .is_err()
        );

        // Flush against mock API: first verify 403 TURNSTILE_FAILED pauses item with needsVerification.
        let mode = Arc::new(Mutex::new("turnstile".to_string()));
        let mode_clone = Arc::clone(&mode);
        let received = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let received_clone = Arc::clone(&received);

        let base_url = spawn_mock_server(Arc::new(move |req| {
            received_clone.lock().unwrap().push(req.clone());
            let current = mode_clone.lock().unwrap().clone();
            match (current.as_str(), req.method.as_str(), req.target.as_str()) {
                ("turnstile", "POST", "/reports") => MockResponse::json(
                    403,
                    r#"{"error":{"code":"TURNSTILE_FAILED","message":"Human verification failed.","requestId":"req-t1"}}"#,
                ),
                ("turnstile", "POST", "/support") => MockResponse::json(
                    400,
                    r#"{"error":{"code":"VALIDATION_ERROR","message":"Description invalid.","requestId":"req-v1"}}"#,
                ),
                ("ok", "POST", "/reports") => MockResponse::json(
                    201,
                    r#"{"id":"srv-report-101","status":"open","createdAt":"2026-12-14T12:05:00Z"}"#,
                ),
                ("ok", "POST", "/support") => MockResponse::json(
                    201,
                    r#"{"id":"srv-support-202","status":"new","createdAt":"2026-12-14T12:06:00Z"}"#,
                ),
                _ => MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-503"}}"#,
                ),
            }
        }));

        let first_flush =
            outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(first_flush.sent_reports, 0);
        assert_eq!(first_flush.sent_support, 0);
        assert_eq!(first_flush.remaining_reports.len(), 1);
        assert!(first_flush.remaining_reports[0].needs_verification);
        assert_eq!(
            first_flush.remaining_reports[0].last_error.as_deref(),
            Some("Human verification failed.")
        );
        assert_eq!(first_flush.remaining_support.len(), 1);
        assert_eq!(
            first_flush.remaining_support[0].queue_id,
            queued_support.queue_id
        );
        assert!(!first_flush.remaining_support[0].needs_verification);
        assert_eq!(
            first_flush.remaining_support[0].last_error.as_deref(),
            Some("Description invalid.")
        );

        // Now server succeeds -> flushes both items, deletes blobs, records report ID in state.json.
        *mode.lock().unwrap() = "ok".to_string();
        let second_flush =
            outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(second_flush.sent_reports, 1);
        assert_eq!(second_flush.sent_support, 1);
        assert!(second_flush.remaining_reports.is_empty());
        assert!(second_flush.remaining_support.is_empty());
        assert!(!outbox::blobs_dir_for(dir.path(), &queued_report.queue_id).exists());

        let saved_state = state::load_state(dir.path());
        assert_eq!(saved_state.my_report_ids, vec!["srv-report-101"]);
    });
}

#[test]
fn verify_and_send_sends_one_queued_item_with_a_fresh_token_and_keeps_the_flush_as_it_was() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("verify-and-send");
        let plain_report = SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            launcher_version: None,
            version: Some("2.2.1".to_string()),
            game_build: Some(27_174_492),
            title: "Queued with no files".to_string(),
            description: "Saved while the server was unreachable.".to_string(),
            steps: "Step 1".to_string(),
            reporter_discord: None,
            not_working_on_build: false,
            is_suggestion: false,
            attachment_ids: Vec::new(),
            attach_log: false,
            attach_launcher_log: false,
            show_author_name: None,
            turnstile_token: Some("must-not-be-stored".to_string()),
        };
        let log_file = attachments::MultipartFile {
            field_name: "log".to_string(),
            file_name: "Player.log".to_string(),
            content_type: "text/plain; charset=utf-8".to_string(),
            bytes: b"scrubbed log line\n".to_vec(),
        };
        let with_files = outbox::enqueue_bug_report(
            dir.path(),
            &plain_report,
            std::slice::from_ref(&log_file),
            true,
            false,
            "2026-12-18T10:00:00Z".to_string(),
        )
        .expect("enqueue report with a file");
        let without_files = outbox::enqueue_bug_report(
            dir.path(),
            &plain_report,
            &[],
            false,
            false,
            "2026-12-18T10:01:00Z".to_string(),
        )
        .expect("enqueue report without files");
        let support = outbox::enqueue_support_request(
            dir.path(),
            &SubmitSupportInput {
                topic: SupportTopic::Download,
                description: "Download stops at ninety percent.".to_string(),
                contact: None,
                turnstile_token: Some("must-not-be-stored".to_string()),
            },
            "2026-12-18T10:02:00Z".to_string(),
        )
        .expect("enqueue support");

        // A token never reaches the queue file.
        let queue_path = dir.path().join("outbox").join("outbox.json");
        let queue_file = fs::read_to_string(&queue_path).expect("read the queue file");
        assert!(!queue_file.contains("must-not-be-stored"));

        // The server accepts one token only, and answers by how it is told to.
        let mode = Arc::new(Mutex::new("verify".to_string()));
        let mode_clone = Arc::clone(&mode);
        let received = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let received_clone = Arc::clone(&received);
        let base_url = spawn_mock_server(Arc::new(move |req| {
            received_clone.lock().unwrap().push(req.clone());
            let body = String::from_utf8_lossy(&req.body).into_owned();
            let current = mode_clone.lock().unwrap().clone();
            match (current.as_str(), req.method.as_str(), req.target.as_str()) {
                ("rate", "POST", _) => MockResponse::json(
                    429,
                    r#"{"error":{"code":"RATE_LIMITED","message":"Too many requests.","requestId":"req-r"}}"#,
                )
                .with_header("Retry-After", "30"),
                ("verify", "POST", "/reports") if body.contains("good-token") => {
                    // The report with a file travels as multipart, the other as JSON.
                    let id = if body.contains("name=\"log\"") { "301" } else { "303" };
                    MockResponse::json(
                        201,
                        format!(
                            r#"{{"id":"srv-report-{id}","status":"open","createdAt":"2026-12-18T10:05:00Z"}}"#
                        ),
                    )
                }
                ("verify", "POST", "/support") if body.contains("good-token") => {
                    MockResponse::json(
                        201,
                        r#"{"id":"srv-support-302","status":"new","createdAt":"2026-12-18T10:06:00Z"}"#,
                    )
                }
                ("verify", "POST", _) => MockResponse::json(
                    403,
                    r#"{"error":{"code":"TURNSTILE_FAILED","message":"Human verification failed.","requestId":"req-t"}}"#,
                ),
                _ => MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-503"}}"#,
                ),
            }
        }));
        let sent_requests = || received.lock().unwrap().len();

        // The plain flush still carries no token, so every item is marked as needing one.
        let flushed =
            outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(flushed.sent_reports + flushed.sent_support, 0);
        assert_eq!(flushed.remaining_reports.len(), 2);
        assert!(flushed.remaining_reports.iter().all(|r| r.needs_verification));
        assert!(flushed.remaining_support.iter().all(|s| s.needs_verification));
        assert_eq!(sent_requests(), 3);
        assert!(
            received
                .lock()
                .unwrap()
                .iter()
                .all(|req| !String::from_utf8_lossy(&req.body).contains("turnstileToken"))
        );

        // A missing, oversized or odd token never leaves the PC.
        for bad in [
            String::new(),
            "   ".to_string(),
            "x".repeat(outbox::MAX_TURNSTILE_TOKEN_LEN + 1),
            "has a space".to_string(),
        ] {
            let refused = outbox::send_queued_report(
                dir.path(),
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                &with_files.queue_id,
                &bad,
            )
            .await;
            assert_eq!(refused.outcome, super::SendQueuedOutcome::Failed);
            assert!(refused.message.is_some());
            assert_eq!(refused.snapshot.reports.len(), 2);
        }
        assert_eq!(sent_requests(), 3, "a refused token sends nothing");

        // An item that is not in the queue is refused without a request, and a report's id
        // does not send a support request.
        let gone = outbox::send_queued_report(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            "rep-0-0-0",
            "good-token",
        )
        .await;
        assert_eq!(gone.outcome, super::SendQueuedOutcome::Failed);
        let wrong_kind = outbox::send_queued_support(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &with_files.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(wrong_kind.outcome, super::SendQueuedOutcome::Failed);
        assert_eq!(sent_requests(), 3);

        // The server refuses the token: the item stays, still needing verification.
        let refused = outbox::send_queued_report(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &with_files.queue_id,
            "bad-token",
        )
        .await;
        assert_eq!(refused.outcome, super::SendQueuedOutcome::NeedsVerification);
        assert_eq!(refused.message.as_deref(), Some("Human verification failed."));
        assert_eq!(refused.snapshot.reports.len(), 2);
        assert_eq!(refused.snapshot.reports[0].queue_id, with_files.queue_id);
        assert!(refused.snapshot.reports[0].needs_verification);
        assert!(outbox::blobs_dir_for(dir.path(), &with_files.queue_id).is_dir());
        assert_eq!(sent_requests(), 4);

        // A rate limit keeps the item and says when to try again.
        *mode.lock().unwrap() = "rate".to_string();
        let limited = outbox::send_queued_support(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &support.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(limited.outcome, super::SendQueuedOutcome::RateLimited);
        assert_eq!(limited.retry_after_secs, Some(30));
        assert_eq!(limited.snapshot.support.len(), 1);

        // A server that cannot be reached keeps the item exactly as it was.
        let closed = TcpListener::bind("127.0.0.1:0").expect("bind a port to close");
        let closed_url = format!("http://127.0.0.1:{}", closed.local_addr().unwrap().port());
        drop(closed);
        let down = outbox::send_queued_report(
            dir.path(),
            &closed_url,
            ApiHostPolicy::LoopbackOnly,
            &without_files.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(down.outcome, super::SendQueuedOutcome::Unreachable);
        assert_eq!(down.snapshot.reports.len(), 2);
        assert_eq!(down.snapshot.support.len(), 1);

        // The good token sends that one report (multipart, with its file) and nothing else.
        *mode.lock().unwrap() = "verify".to_string();
        let before = sent_requests();
        let sent = outbox::send_queued_report(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &with_files.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(sent.outcome, super::SendQueuedOutcome::Sent);
        assert_eq!(sent.message, None);
        assert_eq!(sent.snapshot.reports.len(), 1);
        assert_eq!(sent.snapshot.reports[0].queue_id, without_files.queue_id);
        assert_eq!(sent.snapshot.support.len(), 1);
        assert_eq!(sent_requests(), before + 1);
        assert!(!outbox::blobs_dir_for(dir.path(), &with_files.queue_id).exists());
        assert_eq!(
            state::load_state(dir.path()).my_report_ids,
            vec!["srv-report-301"]
        );
        {
            let all = received.lock().unwrap();
            let last = all.last().expect("the last request");
            assert_eq!(
                (last.method.as_str(), last.target.as_str()),
                ("POST", "/reports")
            );
            let body = String::from_utf8_lossy(&last.body).into_owned();
            assert!(body.contains("name=\"turnstileToken\"\r\n\r\ngood-token\r\n"));
            assert!(body.contains("name=\"log\""));
        }

        // The JSON path (no files) and the support path carry the token as well.
        let sent_plain = outbox::send_queued_report(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &without_files.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(sent_plain.outcome, super::SendQueuedOutcome::Sent);
        {
            let all = received.lock().unwrap();
            let last = all.last().expect("the last request");
            let json: serde_json::Value = serde_json::from_slice(&last.body).expect("a JSON body");
            assert_eq!(json["turnstileToken"], "good-token");
        }
        let sent_support = outbox::send_queued_support(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &support.queue_id,
            "good-token",
        )
        .await;
        assert_eq!(sent_support.outcome, super::SendQueuedOutcome::Sent);
        assert!(sent_support.snapshot.reports.is_empty());
        assert!(sent_support.snapshot.support.is_empty());
        {
            let all = received.lock().unwrap();
            let last = all.last().expect("the last request");
            assert_eq!(last.target, "/support");
            let json: serde_json::Value = serde_json::from_slice(&last.body).expect("a JSON body");
            assert_eq!(json["turnstileToken"], "good-token");
        }

        // Nothing is left behind, and the token is in no file of the queue.
        let leftovers = outbox::snapshot_outbox(dir.path());
        assert!(leftovers.reports.is_empty() && leftovers.support.is_empty());
        let queue_file = fs::read_to_string(&queue_path).expect("read the queue file");
        assert!(!queue_file.contains("good-token"));
        assert_eq!(
            state::load_state(dir.path()).my_report_ids,
            vec!["srv-report-303", "srv-report-301"]
        );
    });
}

#[test]
fn api_client_and_outbox_integration_covers_all_endpoints_and_errors() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("api-e2e");
        let runtime = ReportsRuntime::default();

        let mode = Arc::new(Mutex::new("ok".to_string()));
        let mode_clone = Arc::clone(&mode);
        let seen_targets = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_targets_clone = Arc::clone(&seen_targets);
        let last_multipart_body = Arc::new(Mutex::new(Vec::<u8>::new()));
        let last_multipart_clone = Arc::clone(&last_multipart_body);

        let base_url = spawn_mock_server(Arc::new(move |req| {
            seen_targets_clone
                .lock()
                .unwrap()
                .push(format!("{} {}", req.method, req.target));
            let current = mode_clone.lock().unwrap().clone();

            if current == "down" && req.method == "GET" && req.target.starts_with("/reports") {
                return MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-g503"}}"#,
                );
            }
            if req.method == "GET" && req.target.starts_with("/reports/counts") {
                return MockResponse::json(
                    200,
                    r#"{"counts":{"legacy05.module3-active-26369083":3}}"#,
                );
            }
            if req.method == "GET" && req.target.starts_with("/reports/batch") {
                let ids_param = req
                    .target
                    .split_once("ids=")
                    .map(|(_, v)| v)
                    .unwrap_or("");
                let ids: Vec<String> = ids_param
                    .split("%2C")
                    .flat_map(|s| s.split(','))
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .collect();
                let items: Vec<String> = ids
                    .iter()
                    .map(|id| sample_report_json(id, "legacy05.module3-active-26369083", "open", 2))
                    .collect();
                return MockResponse::json(200, format!(r#"{{"items":[{}]}}"#, items.join(",")));
            }
            if req.method == "GET" && req.target.contains("/similar") {
                return MockResponse::json(
                    200,
                    r#"{"items":[{"id":"rep-sim-1","title":"Tripod horn silent","status":"open","meTooCount":4,"createdAt":"2026-12-13T10:00:00Z"}]}"#,
                );
            }
            if req.method == "GET" && req.target.starts_with("/reports") {
                let item =
                    sample_report_json("rep-1", "legacy05.module3-active-26369083", "open", 5);
                return MockResponse::json(
                    200,
                    format!(r#"{{"items":[{item}],"total":1,"page":1,"pageSize":20}}"#),
                );
            }
            if req.method == "POST" && req.target == "/reports" {
                if req
                    .headers
                    .iter()
                    .any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v.starts_with("multipart/form-data"))
                {
                    *last_multipart_clone.lock().unwrap() = req.body.clone();
                }
                return match current.as_str() {
                    "turnstile" => MockResponse::json(
                        403,
                        r#"{"error":{"code":"TURNSTILE_FAILED","message":"Human verification failed.","requestId":"req-t"}}"#,
                    ),
                    "ratelimit" => MockResponse::json(
                        429,
                        r#"{"error":{"code":"RATE_LIMITED","message":"Too many reports.","requestId":"req-rl"}}"#,
                    )
                    .with_header("Retry-After", "45"),
                    "offline" => MockResponse::json(
                        503,
                        r#"{"error":{"code":"UNAVAILABLE","message":"Server down","requestId":"req-503"}}"#,
                    ),
                    _ => MockResponse::json(
                        201,
                        r#"{"id":"rep-created-1","status":"open","createdAt":"2026-12-14T12:10:00Z"}"#,
                    ),
                };
            }
            if req.method == "POST" && req.target == "/reports/rep-1/me-too" {
                return MockResponse::json(
                    200,
                    r#"{"reportId":"rep-1","meTooCount":6,"alreadyCounted":false}"#,
                );
            }
            if req.method == "POST" && req.target == "/reports/rep-1/flag" {
                if current == "ratelimit" {
                    return MockResponse::json(
                        429,
                        r#"{"error":{"code":"RATE_LIMITED","message":"Slow down","requestId":"req-f429"}}"#,
                    )
                    .with_header("Retry-After", "30");
                }
                return MockResponse::json(201, r#"{"flagged":true}"#);
            }
            if req.method == "GET" && req.target == "/attachments/att-png" {
                return MockResponse::bytes(200, "image/png", sample_png_bytes())
                    .with_header("Content-Disposition", r#"attachment; filename="shot.png""#);
            }
            if req.method == "GET" && req.target == "/attachments/att-bogus" {
                return MockResponse::bytes(200, "image/png", b"not-a-png".to_vec());
            }
            if req.method == "POST" && req.target == "/support" {
                return match current.as_str() {
                    "turnstile" => MockResponse::json(
                        403,
                        r#"{"error":{"code":"TURNSTILE_FAILED","message":"Human verification failed.","requestId":"req-st"}}"#,
                    ),
                    "ratelimit" => MockResponse::json(
                        429,
                        r#"{"error":{"code":"RATE_LIMITED","message":"Too many support requests.","requestId":"req-srl"}}"#,
                    )
                    .with_header("Retry-After", "120"),
                    "offline" => MockResponse::json(
                        503,
                        r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-s503"}}"#,
                    ),
                    _ => MockResponse::json(
                        201,
                        r#"{"id":"sup-created-1","status":"new","createdAt":"2026-12-14T12:15:00Z"}"#,
                    ),
                };
            }
            MockResponse::json(404, r#"{"error":{"code":"NOT_FOUND","message":"Not found"}}"#)
        }));

        // 1. Strict policy rejects loopback & untrusted hosts.
        assert!(
            api::send_me_too(&base_url, ApiHostPolicy::Strict, "rep-1")
                .await
                .is_err()
        );

        // 2. List reports (all + filtered + single mod) & counts & similar.
        let page = api::list_reports(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &ListReportsFilter {
                mod_ids: Some(vec!["legacy05.module3-active-26369083".to_string()]),
                status: Some(ReportStatus::Open),
                sort: Some(ReportSort::MeToo),
                include_game_bugs: Some(true),
                page: Some(1),
                page_size: Some(20),
                ..Default::default()
            },
        )
        .await;
        assert!(!page.offline);
        assert_eq!(page.items.len(), 1);

        let counts = api::fetch_report_counts(&base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(counts.get("legacy05.module3-active-26369083"), Some(&3));

        let similar = api::find_similar_reports(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            ReportSubject::Mod,
            Some("legacy05.module3-active-26369083"),
            "tripod horn",
            Some(5),
        )
        .await;
        assert_eq!(similar.len(), 1);
        assert_eq!(similar[0].id, "rep-sim-1");

        // 3. Batch chunking (> 50 IDs -> 2 calls, order preserved).
        let many_ids: Vec<String> = (0..65).map(|i| format!("rep-batch-{i}")).collect();
        let batch =
            api::fetch_reports_batch(&base_url, ApiHostPolicy::LoopbackOnly, &many_ids)
                .await
                .expect("batch ok");
        assert_eq!(batch.len(), 65);
        assert_eq!(batch[0].id, "rep-batch-0");
        assert_eq!(batch[64].id, "rep-batch-64");

        // 4. Stage screenshot + scrubbed log, verify Turnstile and RateLimit preserve draft!
        let draft_img = attachments::stage_attachment_bytes(
            &runtime,
            DraftAttachmentKind::Image,
            "bug.png",
            sample_png_bytes(),
        )
        .expect("stage image");
        let log_dir = TempDir::new("log-stage");
        fs::write(log_dir.path().join("Player.log"), "Line 1\nLine 2\n").expect("write log");
        scrub::prepare_recent_log_in_dir_with_env(log_dir.path(), &runtime, None, None)
            .expect("prepare log");

        let report_input = SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            launcher_version: None,
            version: Some("2.2.1".to_string()),
            game_build: Some(27_174_492),
            title: "Crash when spawning tripod".to_string(),
            description: "Reproducible crash right after loading.".to_string(),
            steps: "1. Start game".to_string(),
            reporter_discord: None,
            not_working_on_build: true,
            is_suggestion: false,
            attachment_ids: vec![draft_img.id.clone()],
            attach_log: true,
            attach_launcher_log: false,
            show_author_name: None,
            turnstile_token: None,
        };

        *mode.lock().unwrap() = "turnstile".to_string();
        let turnstile_res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            report_input.clone(),
        )
        .await
        .expect("turnstile outcome");
        assert!(matches!(
            turnstile_res,
            SubmitBugReportResult::TurnstileRequired { .. }
        ));
        assert_eq!(runtime.list_draft_attachments().unwrap().len(), 1);

        *mode.lock().unwrap() = "ratelimit".to_string();
        let rl_res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            report_input.clone(),
        )
        .await
        .expect("rate limit outcome");
        assert!(matches!(
            rl_res,
            SubmitBugReportResult::RateLimited {
                retry_after_secs: Some(45),
                ..
            }
        ));
        assert_eq!(runtime.list_draft_attachments().unwrap().len(), 1);

        // 5. Successful multipart submit records report ID and consumes draft attachments.
        *mode.lock().unwrap() = "ok".to_string();
        let ok_res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            report_input.clone(),
        )
        .await
        .expect("submit ok");
        assert!(matches!(
            ok_res,
            SubmitBugReportResult::Submitted { ref id, .. } if id == "rep-created-1"
        ));
        assert!(runtime.list_draft_attachments().unwrap().is_empty());
        let mp_str = String::from_utf8_lossy(&last_multipart_body.lock().unwrap()).into_owned();
        assert!(mp_str.contains("name=\"images\""));
        assert!(mp_str.contains("name=\"log\""));
        assert!(mp_str.contains("name=\"notWorkingOnBuild\"\r\n\r\ntrue\r\n"));

        // 6. Offline (503) automatically queues report and support request.
        *mode.lock().unwrap() = "offline".to_string();
        let queued_res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            SubmitBugReportInput {
                attachment_ids: Vec::new(),
                attach_log: false,
                ..report_input
            },
        )
        .await
        .expect("queued report");
        assert!(matches!(queued_res, SubmitBugReportResult::Queued { .. }));

        let queued_sup = submit_support_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            SubmitSupportInput {
                topic: SupportTopic::VpnBlock,
                description: "Blocked while connected through my home ISP.".to_string(),
                contact: None,
                turnstile_token: None,
            },
        )
        .await
        .expect("queued support");
        assert!(matches!(queued_sup, SubmitSupportResult::Queued { .. }));

        // 7. Me-too, flag, attachment preview, support live submit, and MyReports snapshot.
        *mode.lock().unwrap() = "ok".to_string();
        let me_too = api::send_me_too(&base_url, ApiHostPolicy::LoopbackOnly, "rep-1")
            .await
            .expect("me too ok");
        assert_eq!(me_too.me_too_count, 6);

        let flagged = api::send_flag_report(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            "rep-1",
            "Spam content",
        )
        .await;
        assert_eq!(flagged, FlagReportResult::Flagged);

        let preview = api::fetch_attachment_preview(&base_url, ApiHostPolicy::LoopbackOnly, "att-png")
            .await
            .expect("valid png preview");
        assert_eq!(preview.content_type, "image/png");
        assert!(preview.data_url.starts_with("data:image/png;base64,"));

        // Bogus image payload rejected by magic-byte check.
        assert!(
            api::fetch_attachment_preview(&base_url, ApiHostPolicy::LoopbackOnly, "att-bogus")
                .await
                .is_none()
        );

        let sup_ok = submit_support_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            SubmitSupportInput {
                topic: SupportTopic::Download,
                description: "Mod download stalled at 50 percent.".to_string(),
                contact: Some("discord_user".to_string()),
                turnstile_token: None,
            },
        )
        .await
        .expect("support ok");
        assert!(matches!(
            sup_ok,
            SubmitSupportResult::Submitted { ref id, .. } if id == "sup-created-1"
        ));

        let my_reports =
            build_my_reports_snapshot(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert!(!my_reports.offline);
        assert_eq!(my_reports.reports.len(), 1);
        assert_eq!(my_reports.reports[0].id, "rep-created-1");
        assert_eq!(my_reports.queued.len(), 1);

        // 8. When the server goes offline, cached board & My reports stay visible locally.
        let live_board = super::list_reports_with_cache(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &ListReportsFilter::default(),
        )
        .await;
        assert!(!live_board.offline);
        assert_eq!(live_board.items.len(), 1);

        *mode.lock().unwrap() = "down".to_string();
        let offline_my =
            build_my_reports_snapshot(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert!(offline_my.offline);
        assert_eq!(offline_my.reports.len(), 1);
        assert_eq!(offline_my.reports[0].id, "rep-created-1");
        assert_eq!(offline_my.queued.len(), 1);

        let offline_board = super::list_reports_with_cache(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &ListReportsFilter::default(),
        )
        .await;
        assert!(offline_board.offline);
        assert!(offline_board.items.iter().any(|r| r.id == "rep-1"));
        assert!(offline_board.items.iter().any(|r| r.id == "rep-created-1"));

        // Verify expected query parameter encoding happened via query_pairs_mut.
        let targets = seen_targets.lock().unwrap();
        assert!(targets.iter().any(|t| t.contains("includeGameBugs=true")));
        assert!(targets.iter().any(|t| t.contains("q=tripod+horn") || t.contains("q=tripod%20horn")));
    });
}

#[test]
fn redline_report_validation_wire_contract_and_backward_compat_cache_outbox() {
    use super::BugReport;
    use super::normalize_and_validate_submit_input;
    use crate::logging;

    // 1. Validation rules for launcher vs mod reports.
    let base_launcher = SubmitBugReportInput {
        subject: ReportSubject::Launcher,
        mod_id: None,
        launcher_version: None,
        version: Some("9.9.9".to_string()),
        game_build: None,
        title: "Window flickers on launch".to_string(),
        description: "The frameless title bar briefly flashes white.".to_string(),
        steps: "1. Open Redline".to_string(),
        reporter_discord: None,
        not_working_on_build: true,
        is_suggestion: false,
        attachment_ids: Vec::new(),
        attach_log: false,
        attach_launcher_log: true,
        show_author_name: None,
        turnstile_token: None,
    };

    let normalized =
        normalize_and_validate_submit_input(base_launcher.clone()).expect("valid launcher input");
    assert_eq!(normalized.subject, ReportSubject::Launcher);
    assert_eq!(normalized.mod_id, None);
    assert_eq!(normalized.version, None);
    assert_eq!(
        normalized.launcher_version.as_deref(),
        Some(logging::LAUNCHER_VERSION)
    );
    assert!(!normalized.not_working_on_build);

    // Reject launcher report that also sets mod_id.
    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            ..base_launcher.clone()
        })
        .is_err()
    );

    // Reject mod report that sets launcher_version or omits mod_id / game_build.
    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            launcher_version: Some("0.1.0".to_string()),
            game_build: Some(27_174_492),
            ..base_launcher.clone()
        })
        .is_err()
    );
    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: None,
            launcher_version: None,
            game_build: Some(27_174_492),
            ..base_launcher.clone()
        })
        .is_err()
    );
    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            subject: ReportSubject::Mod,
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            launcher_version: None,
            game_build: None,
            ..base_launcher.clone()
        })
        .is_err()
    );

    // 2. Backward-compatible deserialization of legacy cached BugReport & Outbox JSON.
    let legacy_report_json =
        sample_report_json("rep-legacy", "legacy05.module3-active-26369083", "open", 1);
    let parsed_legacy: BugReport =
        serde_json::from_str(&legacy_report_json).expect("parse legacy BugReport");
    assert_eq!(parsed_legacy.subject, ReportSubject::Mod);
    assert_eq!(
        parsed_legacy.mod_id.as_deref(),
        Some("legacy05.module3-active-26369083")
    );
    assert_eq!(parsed_legacy.launcher_version, None);
    assert_eq!(parsed_legacy.game_build, Some(27_174_492));

    let compat_dir = TempDir::new("compat");
    let outbox_dir = outbox::outbox_dir_for(compat_dir.path());
    fs::create_dir_all(&outbox_dir).expect("create outbox dir");
    fs::write(
        outbox_dir.join("outbox.json"),
        r#"{
  "schemaVersion": 1,
  "reports": [
    {
      "queueId": "rep-old-1",
      "modId": "legacy05.module3-active-26369083",
      "version": "2.2.1",
      "gameBuild": 27174492,
      "title": "Legacy queued report",
      "description": "Saved before D19 fields existed.",
      "steps": "",
      "reporterDiscord": null,
      "notWorkingOnBuild": false,
      "attachments": [],
      "hasLog": false,
      "createdAt": "2026-12-14T10:00:00Z",
      "lastError": null,
      "needsVerification": false
    }
  ],
  "support": []
}"#,
    )
    .expect("write legacy outbox");
    let snap = outbox::snapshot_outbox(compat_dir.path());
    assert_eq!(snap.reports.len(), 1);
    assert_eq!(snap.reports[0].subject, ReportSubject::Mod);
    assert_eq!(
        snap.reports[0].mod_id.as_deref(),
        Some("legacy05.module3-active-26369083")
    );
    assert!(!snap.reports[0].has_launcher_log);

    // 3. Multipart wire serialization for subject=launcher + launcherLog + similar + list filter + offline outbox flush.
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("redline-wire");
        let runtime = ReportsRuntime::default();

        logging::log_event(
            dir.path(),
            "startup",
            &[("version", logging::LAUNCHER_VERSION)],
        );
        let prepared = logging::read_launcher_log_for_report_with_env(
            dir.path(),
            &runtime,
            None,
            None,
        )
        .expect("prepare launcher log");
        assert!(prepared.available);
        assert_eq!(prepared.file_name.as_deref(), Some("redline.log"));

        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let captured_clone = Arc::clone(&captured);
        let offline_mode = Arc::new(Mutex::new(false));
        let offline_clone = Arc::clone(&offline_mode);

        let base_url = spawn_mock_server(Arc::new(move |req| {
            captured_clone.lock().unwrap().push(req.clone());
            if *offline_clone.lock().unwrap() {
                return MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-down"}}"#,
                );
            }
            if req.method == "POST" && req.target == "/reports" {
                return MockResponse::json(
                    201,
                    r#"{"id":"rep-redline-1","status":"open","createdAt":"2026-12-14T18:00:00Z"}"#,
                );
            }
            if req.method == "GET" && req.target.starts_with("/reports/redline/similar") {
                return MockResponse::json(
                    200,
                    r#"{"items":[{"id":"rep-rl-sim","title":"Launcher flicker","status":"open","meTooCount":3,"createdAt":"2026-12-14T11:00:00Z"}]}"#,
                );
            }
            if req.method == "GET" && req.target.starts_with("/reports") {
                return MockResponse::json(
                    200,
                    r#"{"items":[{"id":"rep-redline-1","subject":"launcher","modId":null,"launcherVersion":"0.1.0","version":null,"gameBuild":null,"title":"Window flickers on launch","description":"The frameless title bar briefly flashes white.","steps":"1. Open Redline","reporterDiscord":null,"status":"open","knownKind":null,"fixedInVersion":null,"isGameBug":false,"notWorkingOnBuild":false,"creatorReply":null,"creatorReplyAt":null,"meTooCount":0,"createdAt":"2026-12-14T18:00:00Z","updatedAt":"2026-12-14T18:00:00Z","attachments":[]}],"total":1,"page":1,"pageSize":50}"#,
                );
            }
            MockResponse::json(404, r#"{"error":{"code":"NOT_FOUND","message":"Not found"}}"#)
        }));

        // Submit Redline report with launcherLog attached.
        let res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            base_launcher.clone(),
        )
        .await
        .expect("submit launcher report");
        assert!(matches!(
            res,
            SubmitBugReportResult::Submitted { ref id, .. } if id == "rep-redline-1"
        ));

        // Verify multipart body fields & launcherLog file part.
        {
            let reqs = captured.lock().unwrap();
            let post = reqs
                .iter()
                .find(|r| r.method == "POST" && r.target == "/reports")
                .expect("POST /reports captured");
            let body = String::from_utf8_lossy(&post.body);
            assert!(body.contains("name=\"subject\"\r\n\r\nlauncher\r\n"));
            assert!(body.contains(&format!(
                "name=\"launcherVersion\"\r\n\r\n{}\r\n",
                logging::LAUNCHER_VERSION
            )));
            assert!(body.contains("name=\"notWorkingOnBuild\"\r\n\r\nfalse\r\n"));
            assert!(!body.contains("name=\"modId\""));
            assert!(!body.contains("name=\"gameBuild\""));
            assert!(body.contains("name=\"launcherLog\"; filename=\"redline.log\""));
            assert!(body.contains("action=startup"));
        }

        // Verify GET /reports?subject=launcher and GET /reports/redline/similar?q=...
        let listed = super::list_reports_with_cache(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &ListReportsFilter {
                subject: Some(ReportSubject::Launcher),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(listed.items.len(), 1);
        assert_eq!(listed.items[0].subject, ReportSubject::Launcher);
        assert_eq!(listed.items[0].mod_id, None);
        assert_eq!(listed.items[0].launcher_version.as_deref(), Some("0.1.0"));

        let similar = api::find_similar_reports(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            ReportSubject::Launcher,
            None,
            "launcher flicker",
            Some(5),
        )
        .await;
        assert_eq!(similar.len(), 1);
        assert_eq!(similar[0].id, "rep-rl-sim");

        {
            let reqs = captured.lock().unwrap();
            assert!(
                reqs.iter()
                    .any(|r| r.method == "GET" && r.target.contains("/reports?") && r.target.contains("subject=launcher"))
            );
            assert!(
                reqs.iter()
                    .any(|r| r.method == "GET" && r.target.starts_with("/reports/redline/similar?"))
            );
        }

        // Verify offline queueing and flushing of a Redline report preserves subject + launcherLog.
        logging::read_launcher_log_for_report_with_env(dir.path(), &runtime, None, None)
            .expect("restage launcher log");
        *offline_mode.lock().unwrap() = true;
        let queued = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            base_launcher,
        )
        .await
        .expect("queue launcher report");
        assert!(matches!(queued, SubmitBugReportResult::Queued { .. }));

        let outbox_snap = outbox::snapshot_outbox(dir.path());
        assert_eq!(outbox_snap.reports.len(), 1);
        assert_eq!(outbox_snap.reports[0].subject, ReportSubject::Launcher);
        assert_eq!(outbox_snap.reports[0].mod_id, None);
        assert_eq!(
            outbox_snap.reports[0].launcher_version.as_deref(),
            Some(logging::LAUNCHER_VERSION)
        );
        assert!(outbox_snap.reports[0].has_launcher_log);
        assert!(!outbox_snap.reports[0].has_log);
        assert_eq!(outbox_snap.reports[0].attachment_count, 0);

        *offline_mode.lock().unwrap() = false;
        let flushed = outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(flushed.sent_reports, 1);
        assert!(flushed.remaining_reports.is_empty());
    });
}

#[test]
fn suggestion_is_validated_scrubbed_sent_queued_and_cached_like_a_launcher_report() {
    use super::normalize_and_validate_submit_input;
    use crate::logging;

    let base = SubmitBugReportInput {
        subject: ReportSubject::Suggestion,
        mod_id: None,
        launcher_version: None,
        version: Some("9.9.9".to_string()),
        game_build: Some(27_174_492),
        title: "Add a dark mode toggle".to_string(),
        description: "It would be nice to switch the look without restarting.".to_string(),
        steps: "1. Open Settings".to_string(),
        reporter_discord: None,
        not_working_on_build: true,
        is_suggestion: false,
        attachment_ids: Vec::new(),
        attach_log: true,
        attach_launcher_log: true,
        show_author_name: None,
        turnstile_token: None,
    };

    // The subject serializes as "suggestion" and round-trips.
    assert_eq!(ReportSubject::Suggestion.as_str(), "suggestion");
    assert_eq!(
        serde_json::to_string(&ReportSubject::Suggestion).expect("serialize"),
        "\"suggestion\""
    );
    assert_eq!(
        serde_json::from_str::<ReportSubject>("\"suggestion\"").expect("parse"),
        ReportSubject::Suggestion
    );
    assert!(ReportSubject::Suggestion.is_about_launcher());
    assert!(ReportSubject::Launcher.is_about_launcher());
    assert!(!ReportSubject::Mod.is_about_launcher());

    // Validation: no mod, launcher version filled in, bug-report fields scrubbed.
    let normalized = normalize_and_validate_submit_input(base.clone()).expect("valid suggestion");
    assert_eq!(normalized.subject, ReportSubject::Suggestion);
    assert_eq!(normalized.mod_id, None);
    assert_eq!(normalized.version, None);
    assert_eq!(normalized.game_build, None);
    assert_eq!(
        normalized.launcher_version.as_deref(),
        Some(logging::LAUNCHER_VERSION)
    );
    assert!(normalized.steps.is_empty());
    assert!(!normalized.not_working_on_build);
    assert!(!normalized.attach_log);
    assert!(!normalized.attach_launcher_log);

    let kept = normalize_and_validate_submit_input(SubmitBugReportInput {
        launcher_version: Some("  0.2.0 ".to_string()),
        ..base.clone()
    })
    .expect("explicit launcher version");
    assert_eq!(kept.launcher_version.as_deref(), Some("0.2.0"));

    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            mod_id: Some("legacy05.module3-active-26369083".to_string()),
            ..base.clone()
        })
        .is_err()
    );
    assert!(
        normalize_and_validate_submit_input(SubmitBugReportInput {
            launcher_version: Some("x".repeat(33)),
            ..base.clone()
        })
        .is_err()
    );

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("redline-suggestion");
        let runtime = ReportsRuntime::default();

        logging::log_event(
            dir.path(),
            "startup",
            &[("version", logging::LAUNCHER_VERSION)],
        );
        let prepared =
            logging::read_launcher_log_for_report_with_env(dir.path(), &runtime, None, None)
                .expect("prepare launcher log");
        assert!(prepared.available);

        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let captured_clone = Arc::clone(&captured);
        let offline_mode = Arc::new(Mutex::new(false));
        let offline_clone = Arc::clone(&offline_mode);

        let base_url = spawn_mock_server(Arc::new(move |req| {
            captured_clone.lock().unwrap().push(req.clone());
            if *offline_clone.lock().unwrap() {
                return MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"req-down"}}"#,
                );
            }
            if req.method == "POST" && req.target == "/reports" {
                return MockResponse::json(
                    201,
                    r#"{"id":"rep-suggest-1","status":"open","createdAt":"2026-12-18T18:00:00Z"}"#,
                );
            }
            MockResponse::json(
                404,
                r#"{"error":{"code":"NOT_FOUND","message":"Not found"}}"#,
            )
        }));

        // Online: JSON body with no steps, no notWorkingOnBuild, no mod, no game build, no logs.
        let res = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            base.clone(),
        )
        .await
        .expect("submit suggestion");
        assert!(matches!(
            res,
            SubmitBugReportResult::Submitted { ref id, .. } if id == "rep-suggest-1"
        ));

        {
            let reqs = captured.lock().unwrap();
            let post = reqs
                .iter()
                .find(|r| r.method == "POST" && r.target == "/reports")
                .expect("POST /reports captured");
            let body: serde_json::Value = serde_json::from_slice(&post.body).expect("json body");
            assert_eq!(body["subject"], "suggestion");
            assert_eq!(body["launcherVersion"], logging::LAUNCHER_VERSION);
            assert_eq!(body["title"], "Add a dark mode toggle");
            for key in [
                "modId",
                "steps",
                "notWorkingOnBuild",
                "gameBuild",
                "version",
            ] {
                assert!(body.get(key).is_none(), "{key} must not be sent");
            }
            let text = String::from_utf8_lossy(&post.body);
            assert!(!text.contains("launcherLog"));
        }

        // The accepted suggestion is cached as a launcher-style report.
        let cached = super::cache::load_filtered_reports(
            dir.path(),
            &ListReportsFilter {
                subject: Some(ReportSubject::Suggestion),
                ..Default::default()
            },
        );
        assert_eq!(cached.items.len(), 1);
        assert_eq!(cached.items[0].subject, ReportSubject::Suggestion);
        assert_eq!(cached.items[0].mod_id, None);
        assert!(cached.items[0].steps.is_empty());
        assert!(!cached.items[0].not_working_on_build);
        let launcher_only = super::cache::load_filtered_reports(
            dir.path(),
            &ListReportsFilter {
                subject: Some(ReportSubject::Launcher),
                ..Default::default()
            },
        );
        assert!(launcher_only.items.is_empty());

        // Similar search has no suggestion endpoint: empty, and no request is made.
        let before = captured.lock().unwrap().len();
        let similar = api::find_similar_reports(
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            ReportSubject::Suggestion,
            None,
            "dark mode",
            Some(5),
        )
        .await;
        assert!(similar.is_empty());
        assert_eq!(captured.lock().unwrap().len(), before);

        // Offline: queued with the suggestion subject and no logs, then flushed.
        *offline_mode.lock().unwrap() = true;
        let queued = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            base,
        )
        .await
        .expect("queue suggestion");
        assert!(matches!(queued, SubmitBugReportResult::Queued { .. }));

        let outbox_snap = outbox::snapshot_outbox(dir.path());
        assert_eq!(outbox_snap.reports.len(), 1);
        assert_eq!(outbox_snap.reports[0].subject, ReportSubject::Suggestion);
        assert_eq!(outbox_snap.reports[0].mod_id, None);
        assert!(!outbox_snap.reports[0].has_launcher_log);
        assert!(!outbox_snap.reports[0].has_log);

        *offline_mode.lock().unwrap() = false;
        let flushed =
            outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(flushed.sent_reports, 1);
        assert!(flushed.remaining_reports.is_empty());
    });
}

#[test]
fn suggestion_about_a_mod_keeps_the_mod_and_its_label_online_and_queued() {
    let input = SubmitBugReportInput {
        subject: ReportSubject::Mod,
        mod_id: Some("legacy05.module3-active-26369083".to_string()),
        launcher_version: None,
        version: Some("2.2.2".to_string()),
        game_build: Some(27_655_002),
        title: "A slider for the horn volume".to_string(),
        description: "I would like to turn only the horn down.".to_string(),
        steps: "1. Open Settings".to_string(),
        reporter_discord: None,
        not_working_on_build: true,
        is_suggestion: true,
        attachment_ids: Vec::new(),
        attach_log: true,
        attach_launcher_log: true,
        show_author_name: None,
        turnstile_token: None,
    };
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let dir = TempDir::new("redline-mod-suggestion");
        let runtime = ReportsRuntime::default();
        let captured = Arc::new(Mutex::new(Vec::<CapturedRequest>::new()));
        let captured_clone = Arc::clone(&captured);
        let offline_mode = Arc::new(Mutex::new(true));
        let offline_clone = Arc::clone(&offline_mode);
        let base_url = spawn_mock_server(Arc::new(move |req| {
            captured_clone.lock().unwrap().push(req.clone());
            if *offline_clone.lock().unwrap() {
                return MockResponse::json(
                    503,
                    r#"{"error":{"code":"UNAVAILABLE","message":"Down","requestId":"r"}}"#,
                );
            }
            if req.method == "POST" {
                return MockResponse::json(
                    201,
                    r#"{"id":"rep-idea","status":"open","createdAt":"2026-12-26T18:00:00Z"}"#,
                );
            }
            MockResponse::json(200, r#"{"items":[],"total":0,"page":1,"pageSize":50}"#)
        }));

        // The label survives the wait in the outbox.
        let queued = submit_bug_report_with_outbox(
            dir.path(),
            &base_url,
            ApiHostPolicy::LoopbackOnly,
            &runtime,
            input,
        )
        .await
        .expect("queue");
        assert!(matches!(queued, SubmitBugReportResult::Queued { .. }));
        assert!(outbox::snapshot_outbox(dir.path()).reports[0].is_suggestion);

        *offline_mode.lock().unwrap() = false;
        captured.lock().unwrap().clear();
        let flushed =
            outbox::flush_outbox(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly).await;
        assert_eq!(flushed.sent_reports, 1);
        {
            let reqs = captured.lock().unwrap();
            let body: serde_json::Value = serde_json::from_slice(&reqs[0].body).expect("json body");
            assert_eq!(body["subject"], "mod");
            assert_eq!(body["modId"], "legacy05.module3-active-26369083");
            assert_eq!(body["gameBuild"], 27_655_002);
            assert_eq!(body["isSuggestion"], true);
            for key in ["steps", "notWorkingOnBuild", "launcherVersion"] {
                assert!(body.get(key).is_none(), "{key} must not be sent");
            }
        }

        // The Suggestions filter finds it offline and asks the server for both sorts.
        let filter = ListReportsFilter {
            suggestions_only: Some(true),
            ..Default::default()
        };
        let cached = super::cache::load_filtered_reports(dir.path(), &filter);
        assert_eq!(cached.items.len(), 1);
        assert!(cached.items[0].is_suggestion);
        super::list_reports_with_cache(dir.path(), &base_url, ApiHostPolicy::LoopbackOnly, &filter)
            .await;
        assert!(
            captured
                .lock()
                .unwrap()
                .last()
                .expect("list request")
                .target
                .contains("suggestionsOnly=true")
        );
    });
}

#[test]
fn scrub_removes_a_linux_home_folder_and_user_name() {
    let raw = "Opening /home/alice/.local/share/redline/Overlays failed for alice
               Wine prefix /home/alice/.steam/steam/steamapps/compatdata/5266200/pfx
";
    let result = scrub::scrub_log_text_with_env(raw, Some("alice"), Some("/home/alice"));

    assert!(!result.text.contains("alice"));
    assert!(result.text.contains("compatdata/5266200/pfx"));
}

#[test]
fn public_report_attachment_defaults_sanitized_and_poster_url_for_legacy_json() {
    use super::PublicReportAttachment;

    let legacy_json = r#"{
        "id": "att-legacy",
        "kind": "clip",
        "fileName": "old.mp4",
        "contentType": "video/mp4",
        "sizeBytes": 1234,
        "url": "/attachments/att-legacy"
    }"#;
    let legacy: PublicReportAttachment =
        serde_json::from_str(legacy_json).expect("parse legacy attachment");
    assert!(!legacy.sanitized);
    assert_eq!(legacy.poster_url, None);

    let sanitized_json = r#"{
        "id": "att-new",
        "kind": "clip",
        "fileName": "clean.mp4",
        "contentType": "video/mp4",
        "sizeBytes": 5678,
        "url": "/attachments/att-new",
        "sanitized": true,
        "posterUrl": "/attachments/att-new/poster"
    }"#;
    let modern: PublicReportAttachment =
        serde_json::from_str(sanitized_json).expect("parse sanitized attachment");
    assert!(modern.sanitized);
    assert_eq!(
        modern.poster_url.as_deref(),
        Some("/attachments/att-new/poster")
    );
}

#[test]
fn attachment_poster_and_sanitized_clip_validate_magic_content_type_size_and_redirects() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(async {
        let oversized_poster = {
            let mut buf = sample_webp_bytes();
            buf.resize(attachments::MAX_POSTER_BYTES + 1, 0);
            buf
        };

        let base_url = spawn_mock_server(Arc::new(move |req| {
            match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/attachments/clip-ok/poster") => {
                    MockResponse::bytes(200, "image/webp", sample_webp_bytes())
                }
                ("GET", "/attachments/poster-bad-magic/poster") => {
                    MockResponse::bytes(200, "image/webp", b"<html>not an image</html>".to_vec())
                }
                ("GET", "/attachments/poster-too-big/poster") => {
                    MockResponse::bytes(200, "image/webp", oversized_poster.clone())
                }
                ("GET", "/attachments/poster-redirect/poster") => {
                    MockResponse::bytes(302, "text/plain", Vec::new())
                        .with_header("Location", "https://evil.example/poster.webp")
                }
                ("GET", "/attachments/clip-ok") => {
                    MockResponse::bytes(200, "video/mp4", sample_mp4_bytes())
                }
                ("GET", "/attachments/clip-webm") => {
                    MockResponse::bytes(200, "video/webm; codecs=vp9", sample_webm_bytes())
                }
                ("GET", "/attachments/clip-wrong-mime") => {
                    MockResponse::bytes(200, "application/octet-stream", sample_mp4_bytes())
                }
                ("GET", "/attachments/clip-bad-magic") => {
                    MockResponse::bytes(200, "video/mp4", b"<html>not a video</html>".to_vec())
                }
                ("GET", "/attachments/clip-mismatch") => {
                    MockResponse::bytes(200, "video/mp4", sample_webm_bytes())
                }
                ("GET", "/attachments/clip-redirect") => {
                    MockResponse::bytes(302, "text/plain", Vec::new())
                        .with_header("Location", "https://evil.example/video.mp4")
                }
                _ => {
                    MockResponse::json(404, r#"{"error":{"code":"NOT_FOUND","message":"Missing"}}"#)
                }
            }
        }));

        // Valid WebP poster returns a safe data URL.
        let poster =
            api::fetch_attachment_poster(&base_url, ApiHostPolicy::LoopbackOnly, "clip-ok")
                .await
                .expect("valid poster");
        assert_eq!(poster.content_type, "image/webp");
        assert!(poster.data_url.starts_with("data:image/webp;base64,"));

        // Invalid magic bytes, oversized poster, redirects, and invalid IDs are rejected.
        assert!(
            api::fetch_attachment_poster(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "poster-bad-magic"
            )
            .await
            .is_none()
        );
        assert!(
            api::fetch_attachment_poster(&base_url, ApiHostPolicy::LoopbackOnly, "poster-too-big")
                .await
                .is_none()
        );
        assert!(
            api::fetch_attachment_poster(&base_url, ApiHostPolicy::LoopbackOnly, "poster-redirect")
                .await
                .is_none()
        );
        assert!(
            api::fetch_attachment_poster(&base_url, ApiHostPolicy::LoopbackOnly, "../etc/passwd")
                .await
                .is_none()
        );

        // Valid MP4 and WebM clips pass both Content-Type and container magic validation.
        let mp4 =
            api::fetch_sanitized_clip_bytes(&base_url, ApiHostPolicy::LoopbackOnly, "clip-ok")
                .await
                .expect("valid mp4");
        assert_eq!(mp4.mime_type, "video/mp4");
        assert_eq!(mp4.bytes, sample_mp4_bytes());

        let payload = api::fetch_sanitized_clip(&base_url, ApiHostPolicy::LoopbackOnly, "clip-ok")
            .await
            .expect("encoded mp4 payload");
        assert_eq!(payload.mime_type, "video/mp4");
        assert!(!payload.base64.is_empty());

        let webm =
            api::fetch_sanitized_clip_bytes(&base_url, ApiHostPolicy::LoopbackOnly, "clip-webm")
                .await
                .expect("valid webm");
        assert_eq!(webm.mime_type, "video/webm");
        assert_eq!(webm.bytes, sample_webm_bytes());

        // Wrong Content-Type, invalid magic bytes, MIME/container mismatch, and redirects are rejected.
        assert!(
            api::fetch_sanitized_clip_bytes(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "clip-wrong-mime"
            )
            .await
            .is_err()
        );
        assert!(
            api::fetch_sanitized_clip_bytes(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "clip-bad-magic"
            )
            .await
            .is_err()
        );
        assert!(
            api::fetch_sanitized_clip_bytes(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "clip-mismatch"
            )
            .await
            .is_err()
        );
        assert!(
            api::fetch_sanitized_clip_bytes(
                &base_url,
                ApiHostPolicy::LoopbackOnly,
                "clip-redirect"
            )
            .await
            .is_err()
        );
    });
}
