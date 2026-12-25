use std::collections::BTreeMap;
use std::io::BufRead as _;
use std::io::BufReader;
use std::io::Read as _;
use std::io::Write as _;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicU32;
use std::sync::atomic::AtomicUsize;
use std::sync::atomic::Ordering;

use serde_json::Value;
use serde_json::json;
use sha2::Digest as _;
use sha2::Sha256;

use super::api;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::files;
use super::mods;
use super::reports;
use super::session;
use super::session::CreatorRuntime;
use super::types::*;
use crate::account;
use crate::account::PlayerAccount;
use crate::account::SignInRuntime;
use crate::account::StoredPlayerSession;
use crate::account::WaitingFor;
use crate::catalogue::fetch::ApiHostPolicy;

const PLAYER_TOKEN: &str = "rlp_the-player-token-that-opens-nothing-here";
const TOKEN: &str = "rls_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_TOKEN: &str = "rls_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const MOD: &str = "tripod.walker";

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

impl Seen {
    fn route(&self) -> String {
        let path = self.path.trim_start_matches("/api/launcher-creator/");
        format!("{} {path}", self.method)
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }

    fn token(&self) -> &str {
        self.headers
            .get("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default()
    }
}

/// A loopback server, a signed-in player, and everything the server was asked.
struct World {
    server: CreatorServer,
    runtime: Arc<CreatorRuntime>,
    sign_in: SignInRuntime,
    seen: Arc<Mutex<Vec<Seen>>>,
    locked: Arc<AtomicUsize>,
    dir: PathBuf,
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn world(answer: impl Fn(&Seen) -> (u16, Value) + Send + 'static) -> World {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let dir = std::env::temp_dir().join(format!(
        "redline-creator-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    account::save_session(
        &dir,
        &StoredPlayerSession {
            token: PLAYER_TOKEN.to_string(),
            expires_at: "2027-03-24T00:00:00Z".to_string(),
            account: PlayerAccount {
                id: "player-1".to_string(),
                discord_id: "1".to_string(),
                display_name: "Someone".to_string(),
                avatar_url: None,
                roles: account::PlayerRoles {
                    creator: true,
                    admin: false,
                },
                created_at: "2026-12-24T00:00:00Z".to_string(),
            },
        },
    )
    .unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let api_base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                continue;
            }
            let mut words = line.split_whitespace().map(str::to_string);
            let (method, path) = (words.next().unwrap(), words.next().unwrap());
            let mut headers = BTreeMap::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
                if let Some((name, value)) = line.split_once(':') {
                    headers.insert(name.to_ascii_lowercase(), value.trim().to_string());
                }
            }
            let length = headers
                .get("content-length")
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            let mut body = vec![0; length];
            if reader.read_exact(&mut body).is_err() {
                continue;
            }
            let request = Seen {
                method,
                path,
                headers,
                body,
            };
            log.lock().unwrap().push(request.clone());
            let (status, body) = answer(&request);
            // Status 0 stands for a connection that breaks.
            if status == 0 {
                continue;
            }
            let body = body.to_string();
            let _ = write!(
                stream,
                "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
    });

    let runtime = Arc::new(CreatorRuntime::default());
    let locked = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&locked);
    runtime.on_locked(move || {
        count.fetch_add(1, Ordering::SeqCst);
    });
    World {
        server: CreatorServer {
            api_base,
            policy: ApiHostPolicy::LoopbackOnly,
            config_dir: dir.clone(),
        },
        runtime,
        sign_in: SignInRuntime::default(),
        seen,
        locked,
        dir,
    }
}

impl World {
    fn routes(&self) -> Vec<String> {
        self.seen.lock().unwrap().iter().map(Seen::route).collect()
    }

    fn last(&self) -> Seen {
        self.seen.lock().unwrap().last().cloned().unwrap()
    }

    fn unlock(&self) {
        run(session::unlock_with_code(
            &self.server,
            &self.runtime,
            "123456",
        ))
        .unwrap();
        self.seen.lock().unwrap().clear();
    }

    fn times_locked(&self) -> usize {
        self.locked.load(Ordering::SeqCst)
    }

    fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
        let path = self.dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        path
    }
}

fn run<T>(work: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(work)
}

fn error(code: &str) -> Value {
    json!({ "error": { "code": code, "message": format!("Sentence for {code}."), "requestId": "r1" } })
}

fn session_answer(token: &str) -> Value {
    json!({
        "token": token,
        "creator": { "id": "c1", "displayName": "Maker", "trusted": false, "hasTwoFactor": true },
        "expiresAt": "2026-12-25T12:00:00Z",
    })
}

fn a_mod(title: &str) -> Value {
    json!({
        "id": MOD, "kind": "mod", "category": "creature", "title": title, "description": "Walks.",
        "screenshots": [], "published": true, "isOwner": true, "labels": [],
        "versions": [{
            "version": "1.0.0", "gameBuild": 100, "date": "2026-12-01", "notes": "First.",
            "bundleSha256": "ab", "fileUrl": "https://files.wotwmods.download/private.zip",
            "notWorkingOn": [], "published": true, "isNewestPublished": true,
        }],
        "updatedAt": "2026-12-01T00:00:00Z",
    })
}

/// Answers the unlock, and everything else with `answer`.
fn unlocked(answer: impl Fn(&Seen) -> (u16, Value) + Send + 'static) -> World {
    let world = world(move |seen| match seen.route().as_str() {
        "POST unlock/code" => (200, session_answer(TOKEN)),
        _ => answer(seen),
    });
    world.unlock();
    world
}

fn changes(value: Value) -> SaveChanges {
    serde_json::from_value(value).unwrap()
}

#[test]
fn status_needs_no_request_when_nobody_is_signed_in() {
    let world = world(|_| (500, Value::Null));
    account::clear_session(&world.dir);
    let status = run(session::status(&world.server, &world.runtime)).unwrap();
    assert!(status.creator.is_none() && status.unlocked.is_none());
    assert!(world.routes().is_empty());
}

#[test]
fn status_uses_the_player_token_and_says_whether_the_tools_are_open() {
    let world = world(|seen| match seen.route().as_str() {
        "GET status" => (
            200,
            json!({ "enabled": true, "creator": {
                "id": "c1", "displayName": "Maker", "trusted": true, "hasTwoFactor": true, "termsAccepted": true,
            } }),
        ),
        _ => (200, session_answer(TOKEN)),
    });
    let status = run(session::status(&world.server, &world.runtime)).unwrap();
    assert!(status.unlocked.is_none());
    assert_eq!(world.last().token(), PLAYER_TOKEN);
    world.unlock();
    let status = run(session::status(&world.server, &world.runtime)).unwrap();
    assert_eq!(status.unlocked.unwrap().creator.display_name, "Maker");
}

#[test]
fn switching_the_tools_off_locks_them() {
    let world = unlocked(|_| (200, json!({ "enabled": false, "creator": null })));
    let status = run(session::status(&world.server, &world.runtime)).unwrap();
    assert!(!status.enabled && status.unlocked.is_none());
    assert_eq!(world.times_locked(), 1);
}

#[test]
fn a_code_that_is_not_six_digits_is_never_sent() {
    let world = world(|_| (200, session_answer(TOKEN)));
    for code in ["", "12345", "1234567", "12a456", "１２３４５６"] {
        let result = run(session::unlock_with_code(
            &world.server,
            &world.runtime,
            code,
        ));
        assert!(result.unwrap_err().is("INVALID_CODE"), "{code}");
    }
    assert!(world.routes().is_empty());
    run(session::unlock_with_code(
        &world.server,
        &world.runtime,
        " 123 456 ",
    ))
    .unwrap();
    assert_eq!(world.last().json(), json!({ "code": "123456" }));
}

#[test]
fn a_refused_unlock_keeps_the_servers_code_and_opens_nothing() {
    for (status, code) in [
        (400, "INVALID_CODE"),
        (429, "MFA_LOCKED"),
        (403, "TERMS_REQUIRED"),
        (403, "CODE_NOT_SET_UP"),
        (403, "NOT_A_CREATOR"),
        (503, "CREATOR_TOOLS_OFF"),
    ] {
        let world = world(move |_| (status, error(code)));
        let failed = run(session::unlock_with_code(
            &world.server,
            &world.runtime,
            "123456",
        ));
        let failed = failed.unwrap_err();
        assert_eq!(
            (failed.code.as_str(), failed.message),
            (code, format!("Sentence for {code}."))
        );
        assert!(world.runtime.unlocked().is_none());
        assert_eq!(world.times_locked(), 0);
    }
}

#[test]
fn a_session_token_of_another_kind_is_refused() {
    for token in [
        "",
        PLAYER_TOKEN,
        "rls_short",
        "rls_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\r\nX: y",
    ] {
        let world = world(move |_| (200, session_answer(token)));
        let failed = run(session::unlock_with_code(
            &world.server,
            &world.runtime,
            "123456",
        ));
        assert!(failed.unwrap_err().is(api::UNEXPECTED));
        assert!(world.runtime.unlocked().is_none());
    }
}

#[test]
fn an_unlock_that_answers_after_signing_out_opens_nothing() {
    let dir = Arc::new(Mutex::new(PathBuf::new()));
    let signed_out = Arc::clone(&dir);
    let world = world(move |_| {
        account::clear_session(&signed_out.lock().unwrap());
        (200, session_answer(TOKEN))
    });
    *dir.lock().unwrap() = world.dir.clone();
    let failed = run(session::unlock_with_code(
        &world.server,
        &world.runtime,
        "123456",
    ));
    assert!(failed.unwrap_err().is(api::SIGNIN_REQUIRED));
    assert!(world.runtime.unlocked().is_none());
}

fn discord_world() -> World {
    world(|seen| match seen.route().as_str() {
        "POST unlock/discord/start" => (
            200,
            json!({ "authorizeUrl": "https://discord.com/oauth2/authorize?client_id=1&state=s", "expiresAt": "x" }),
        ),
        "POST unlock/discord/finish" => match seen.json()["code"].as_str() {
            Some("good-code") => (200, session_answer(TOKEN)),
            _ => (400, error("INVALID_CODE")),
        },
        _ => (404, error("NOT_FOUND")),
    })
}

#[test]
fn unlocking_with_discord_sends_the_hash_first_and_the_secret_last() {
    let world = discord_world();
    let address = run(session::start_discord_unlock(&world.server, &world.sign_in)).unwrap();
    assert!(address.starts_with("https://discord.com/"));
    let hash = world.last().json()["secretHash"]
        .as_str()
        .unwrap()
        .to_string();

    let finish = |code: &'static str| {
        run(session::finish_discord_unlock(
            &world.server,
            &world.runtime,
            &world.sign_in,
            code,
        ))
    };
    assert!(finish("wrong-code").unwrap_err().is("INVALID_CODE"));
    assert_eq!(world.sign_in.waiting_for(), Some(WaitingFor::CreatorUnlock));
    finish("good-code").unwrap();
    let secret = world.last().json()["secret"].as_str().unwrap().to_string();
    assert_eq!(account::secret_hash(&secret), hash);
    assert_eq!(world.sign_in.waiting_for(), None);
    assert!(world.runtime.unlocked().is_some());
}

#[test]
fn an_address_that_is_not_discord_is_never_opened() {
    let world = world(|_| {
        (
            200,
            json!({ "authorizeUrl": "https://discord.com.evil.example/x", "expiresAt": "x" }),
        )
    });
    assert!(run(session::start_discord_unlock(&world.server, &world.sign_in)).is_err());
    assert_eq!(world.sign_in.waiting_for(), None);
}

#[test]
fn a_code_never_finishes_what_it_was_not_started_for() {
    let world = discord_world();
    // A sign-in waits: its code does not unlock anything.
    world.sign_in.begin(WaitingFor::SignIn).unwrap();
    let failed = run(session::finish_discord_unlock(
        &world.server,
        &world.runtime,
        &world.sign_in,
        "good-code",
    ));
    assert!(failed.unwrap_err().is(api::BAD_INPUT));
    assert!(world.runtime.unlocked().is_none());

    // An unlock waits: its code does not sign anybody in.
    world.sign_in.begin(WaitingFor::CreatorUnlock).unwrap();
    let failed = run(account::complete_login(
        &world.sign_in,
        &world.dir,
        &world.server.api_base,
        ApiHostPolicy::LoopbackOnly,
        "good-code",
    ));
    assert!(failed.is_err());
    assert!(world.routes().is_empty());
}

#[test]
fn locking_forgets_the_session_first_and_then_tells_the_server() {
    let world = unlocked(|_| (0, Value::Null));
    run(session::lock(&world.server, &world.runtime));
    assert_eq!(world.routes(), ["DELETE session"]);
    assert_eq!(world.last().token(), TOKEN);
    assert_eq!(world.times_locked(), 1);
    run(session::lock(&world.server, &world.runtime));
    assert_eq!((world.routes().len(), world.times_locked()), (1, 1));
}

#[test]
fn closing_redline_ends_the_session_on_the_server() {
    let world = unlocked(|_| (200, json!({ "ok": true })));
    run(session::lock_on_exit(&world.server, &world.runtime));
    assert_eq!(world.routes(), ["DELETE session"]);
    assert!(world.runtime.unlocked().is_none());
}

#[test]
fn every_action_is_refused_without_a_request_while_locked() {
    let world = world(|_| (200, json!({ "items": [] })));
    let (server, runtime) = (&world.server, &*world.runtime);
    let save = changes(json!({ "revision": "r1" }));
    let version = serde_json::from_value(json!({ "revision": "r1", "notes": "x" })).unwrap();
    let picture = world.file("a.png", PNG);
    run(async {
        let locked = |error: CreatorError| assert!(error.is(api::LOCKED), "{error:?}");
        locked(mods::list(server, runtime).await.unwrap_err());
        locked(mods::open(server, runtime, MOD).await.unwrap_err());
        locked(mods::save(server, runtime, MOD, &save).await.unwrap_err());
        locked(
            mods::save_version(server, runtime, MOD, "1.0.0", &version)
                .await
                .unwrap_err(),
        );
        locked(
            mods::save_pictures(server, runtime, MOD, "r1", &[])
                .await
                .unwrap_err(),
        );
        locked(mods::list_submissions(server, runtime).await.unwrap_err());
        locked(
            mods::cancel_submission(server, runtime, "s1")
                .await
                .unwrap_err(),
        );
        locked(mods::builds(server, runtime).await.unwrap_err());
        locked(reports::list(server, runtime, MOD).await.unwrap_err());
        locked(reports::open(server, runtime, "r1").await.unwrap_err());
        locked(
            reports::reply(server, runtime, "r1", "Thanks")
                .await
                .unwrap_err(),
        );
        locked(
            reports::set_game_bug(server, runtime, "r1", true)
                .await
                .unwrap_err(),
        );
        let added = files::add_pictures(server, runtime, vec![picture], 8).await;
        assert_eq!(added.problem.unwrap().code, api::LOCKED);
    });
    assert!(world.routes().is_empty());
}

#[test]
fn an_ended_session_locks_once_and_tells_the_interface_once() {
    let world = unlocked(|_| (401, error("CREATOR_LOCKED")));
    let failed = run(mods::list(&world.server, &world.runtime)).unwrap_err();
    assert!(failed.is(api::LOCKED));
    assert!(world.runtime.unlocked().is_none());
    let _ = run(mods::list(&world.server, &world.runtime));
    assert_eq!((world.routes().len(), world.times_locked()), (1, 1));
}

#[test]
fn a_late_answer_to_an_old_session_does_not_lock_the_new_one() {
    let tokens = Mutex::new(vec![OTHER_TOKEN, TOKEN]);
    let world = world(move |_| (200, session_answer(tokens.lock().unwrap().pop().unwrap())));
    world.unlock();
    let old = world.runtime.token().unwrap();
    world.unlock();
    world.runtime.lock_if(&old);
    assert!(world.runtime.unlocked().is_some());
    assert_eq!(world.times_locked(), 0);
}

#[test]
fn an_ordinary_refusal_leaves_the_tools_open() {
    let world = unlocked(|_| (403, error("FORBIDDEN")));
    assert!(run(mods::open(&world.server, &world.runtime, MOD)).is_err());
    assert!(world.runtime.unlocked().is_some());
}

#[test]
fn opening_a_mod_passes_on_only_what_the_page_needs() {
    let world = unlocked(|_| {
        (
            200,
            json!({ "mod": a_mod("Walker"), "revision": "r1", "waitingEdit": null }),
        )
    });
    let opened = run(mods::open(&world.server, &world.runtime, MOD)).unwrap();
    assert_eq!(world.routes(), [format!("GET mods/{MOD}")]);
    let shown = serde_json::to_value(&opened).unwrap();
    assert_eq!(shown["mod"]["versions"][0]["version"], "1.0.0");
    assert!(!shown.to_string().contains("private.zip"));
}

#[test]
fn a_save_sends_only_what_changed_and_null_to_remove() {
    let world = unlocked(|_| {
        (
            200,
            json!({ "mod": a_mod("New"), "revision": "r2", "submission": null }),
        )
    });
    let sent = json!({
        "revision": "r1",
        "direct": { "labels": ["testing"], "sourceUrl": null },
        "review": { "title": "New", "video": null, "license": "MIT" },
    });
    let saved = run(mods::save(
        &world.server,
        &world.runtime,
        MOD,
        &changes(sent.clone()),
    ))
    .unwrap();
    assert_eq!(saved.revision, "r2");
    assert_eq!(world.last().route(), format!("POST mods/{MOD}/save"));
    assert_eq!(world.last().json(), sent);
    assert_eq!(world.last().token(), TOKEN);
}

#[test]
fn a_conflict_brings_the_newer_copy() {
    let world = unlocked(|_| {
        let mut answer = error("EDIT_CONFLICT");
        answer["error"]["details"] = json!({ "mod": a_mod("Theirs"), "revision": "r9" });
        (409, answer)
    });
    let save = changes(json!({ "revision": "r1", "review": { "title": "Mine" } }));
    let failed = run(mods::save(&world.server, &world.runtime, MOD, &save)).unwrap_err();
    let newer = failed.conflict.clone().unwrap();
    assert_eq!(
        (newer.listing.title.as_str(), newer.revision.as_str()),
        ("Theirs", "r9")
    );
    assert_eq!(
        serde_json::to_value(&failed).unwrap()["conflict"]["mod"]["title"],
        "Theirs"
    );
}

#[test]
fn odd_values_are_refused_before_any_request() {
    let world = unlocked(|_| (200, Value::Null));
    let (server, runtime) = (&world.server, &*world.runtime);
    let bad = |error: CreatorError| assert!(error.is(api::BAD_INPUT), "{error:?}");
    let version: VersionChanges =
        serde_json::from_value(json!({ "revision": "r1", "gameBuild": 1 })).unwrap();
    run(async {
        for id in [
            "",
            "../x",
            "a/b",
            "Tripod",
            "tripod?x=1",
            "tripod%2f",
            "tripod..",
        ] {
            bad(mods::open(server, runtime, id).await.unwrap_err());
            bad(reports::list(server, runtime, id).await.unwrap_err());
            bad(
                mods::save(server, runtime, id, &changes(json!({ "revision": "r1" })))
                    .await
                    .unwrap_err(),
            );
        }
        for id in ["", " r1", "../r1", "r1/reply", "r1?x", "r%31"] {
            bad(reports::open(server, runtime, id).await.unwrap_err());
            bad(reports::reply(server, runtime, id, "Thanks")
                .await
                .unwrap_err());
            bad(mods::cancel_submission(server, runtime, id)
                .await
                .unwrap_err());
        }
        for name in [
            "", ".", "..", "1/2", "1%2e", "1?x", "1#x", " 1", "1\\2", "é",
        ] {
            bad(mods::save_version(server, runtime, MOD, name, &version)
                .await
                .unwrap_err());
        }
        for refused in [
            json!({ "revision": "" }),
            json!({ "revision": "r1", "direct": { "labels": ["featured"] } }),
            json!({ "revision": "r1", "direct": { "sourceUrl": "http://github.com/a/b" } }),
            json!({ "revision": "r1", "review": { "title": "  " } }),
            json!({ "revision": "r1", "review": { "title": "x".repeat(121) } }),
            json!({ "revision": "r1", "review": { "donationLink": "javascript:x" } }),
            json!({ "revision": "r1", "review": { "video": { "videoId": "x" } } }),
            json!({ "revision": "r1", "review": { "screenshotsOrder": ["https://evil.example/a.png"] } }),
            json!({ "revision": "r1", "review": { "screenshotsOrder": ["pics/../a.webp"] } }),
            json!({ "revision": "r1", "review": { "screenshotsOrder": vec!["pics/a.webp"; 9] } }),
            json!({ "revision": "r1", "review": { "pendingScreenshots": ["pics/a.webp"] } }),
        ] {
            bad(mods::save(server, runtime, MOD, &changes(refused))
                .await
                .unwrap_err());
        }
    });
    assert!(world.routes().is_empty());
    assert!(
        serde_json::from_value::<SaveChanges>(json!({ "revision": "r1", "url": "x" })).is_err()
    );
}

#[test]
fn a_version_edit_and_the_picture_order_go_to_their_own_routes() {
    let world = unlocked(|_| (200, json!({ "mod": a_mod("Walker"), "revision": "r2" })));
    let edit = json!({ "revision": "r1", "notes": "", "notWorkingOn": [101], "notWorkingFrom": 105, "gameBuild": 100 });
    let parsed = serde_json::from_value(edit.clone()).unwrap();
    run(mods::save_version(
        &world.server,
        &world.runtime,
        MOD,
        "1.0.0-beta+2",
        &parsed,
    ))
    .unwrap();
    assert_eq!(
        world.last().route(),
        format!("PATCH mods/{MOD}/versions/1.0.0-beta+2")
    );
    assert_eq!(world.last().json(), edit);
    // Taking the mark off is sent as null, not left out.
    let clear = json!({ "revision": "r1", "notWorkingFrom": null });
    let parsed = serde_json::from_value(clear.clone()).unwrap();
    run(mods::save_version(
        &world.server,
        &world.runtime,
        MOD,
        "1.0.0",
        &parsed,
    ))
    .unwrap();
    assert_eq!(world.last().json(), clear);

    let order = ["https://files.wotwmods.download/pics/a/1.webp".to_string()];
    run(mods::save_pictures(
        &world.server,
        &world.runtime,
        MOD,
        "r2",
        &order,
    ))
    .unwrap();
    assert_eq!(world.last().route(), format!("PUT mods/{MOD}/pictures"));
    assert_eq!(
        world.last().json(),
        json!({ "revision": "r2", "order": order })
    );
}

#[test]
fn lists_and_cancelling_use_their_own_routes() {
    let world = unlocked(|seen| match seen.route().as_str() {
        "GET mods" => (
            200,
            json!({ "items": [{ "id": MOD, "title": "Walker", "waitingReviews": 2 }] }),
        ),
        "GET builds" => (
            200,
            json!({ "items": [{ "build": 100, "label": "Patch 1", "latest": true }] }),
        ),
        "GET submissions" => (
            200,
            json!({ "items": [{ "id": "s1", "type": "new_version", "state": "queued" }], "total": 1 }),
        ),
        "POST submissions/s1/cancel" => (200, json!({ "id": "s1", "state": "cancelled" })),
        _ => (404, error("NOT_FOUND")),
    });
    let (server, runtime) = (&world.server, &*world.runtime);
    run(async {
        assert_eq!(
            mods::list(server, runtime).await.unwrap()[0].waiting_reviews,
            2
        );
        assert_eq!(mods::builds(server, runtime).await.unwrap()[0].build, 100);
        assert_eq!(
            mods::list_submissions(server, runtime).await.unwrap()[0].kind,
            "new_version"
        );
        mods::cancel_submission(server, runtime, "s1")
            .await
            .unwrap();
    });
}

#[test]
fn each_report_action_sends_its_body_and_reads_the_report_back() {
    let world = unlocked(|seen| match seen.route().as_str() {
        "GET reports/r1" => (
            200,
            json!({ "id": "r1", "status": "fixed", "fixedInVersion": "1.1.0" }),
        ),
        "GET reports?listingId=tripod.walker&pageSize=100" => {
            (200, json!({ "items": [{ "id": "r1" }], "total": 1 }))
        }
        _ => (200, json!({ "ok": true })),
    });
    let (server, runtime) = (&world.server, &*world.runtime);
    run(async {
        assert_eq!(reports::list(server, runtime, MOD).await.unwrap().len(), 1);
        reports::reply(server, runtime, "r1", " Thanks ")
            .await
            .unwrap();
        let fixed = reports::set_status(
            server,
            runtime,
            "r1",
            ReportStatus::Fixed,
            Some(KnownKind::Accepted),
            Some("1.1.0"),
        );
        assert_eq!(
            fixed.await.unwrap().fixed_in_version.as_deref(),
            Some("1.1.0")
        );
        reports::set_status(
            server,
            runtime,
            "r1",
            ReportStatus::Known,
            Some(KnownKind::WontFix),
            None,
        )
        .await
        .unwrap();
        reports::set_resolution(
            server,
            runtime,
            "r1",
            Some(ReportResolution::NotABug),
            Some("Works."),
        )
        .await
        .unwrap();
        reports::set_resolution(server, runtime, "r1", None, Some("x"))
            .await
            .unwrap();
        reports::set_game_bug(server, runtime, "r1", true)
            .await
            .unwrap();
    });
    let sent: Vec<(String, Value)> = world
        .seen
        .lock()
        .unwrap()
        .iter()
        .filter(|seen| seen.method != "GET")
        .map(|seen| (seen.route(), seen.json()))
        .collect();
    assert_eq!(
        sent,
        [
            (
                "POST reports/r1/reply".to_string(),
                json!({ "reply": "Thanks" })
            ),
            (
                "PATCH reports/r1/status".to_string(),
                json!({ "status": "fixed", "fixedInVersion": "1.1.0" })
            ),
            (
                "PATCH reports/r1/status".to_string(),
                json!({ "status": "known", "knownKind": "wont_fix" })
            ),
            (
                "PATCH reports/r1/resolution".to_string(),
                json!({ "resolution": "not_a_bug", "reason": "Works." })
            ),
            (
                "PATCH reports/r1/resolution".to_string(),
                json!({ "resolution": null })
            ),
            (
                "PATCH reports/r1/game-bug".to_string(),
                json!({ "isGameBug": true })
            ),
        ]
    );
}

#[test]
fn the_token_is_in_no_debug_text_error_answer_or_file() {
    let world = unlocked(|seen| {
        (
            400,
            json!({ "error": { "code": "X", "message": format!("Bad header {}", seen.token()), "requestId": "r" } }),
        )
    });
    let failed = run(mods::list(&world.server, &world.runtime)).unwrap_err();
    let status = CreatorStatus {
        unlocked: world.runtime.unlocked(),
        ..CreatorStatus::default()
    };
    let mut shown = format!("{failed:?} {:?} {status:?}", world.runtime.token());
    shown += &serde_json::to_string(&failed).unwrap();
    shown += &serde_json::to_string(&status).unwrap();
    for entry in std::fs::read_dir(&world.dir).unwrap().flatten() {
        if entry.path().is_file() {
            shown += &std::fs::read_to_string(entry.path()).unwrap();
        }
    }
    assert!(!shown.contains(TOKEN), "{shown}");
}

const PNG: &[u8] = &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];

#[test]
fn pictures_are_checked_by_their_content_and_the_good_ones_are_kept() {
    let world = unlocked(|_| {
        (
            200,
            json!({ "pendingKey": "pics/c1/a.webp", "width": 1, "height": 1, "sizeBytes": 1, "previewUrl": "https://files.wotwmods.download/secret" }),
        )
    });
    let paths = vec![
        world.file("fake.png", b"not a picture"),
        world.file("a.png", PNG),
    ];
    let added = run(files::add_pictures(&world.server, &world.runtime, paths, 8));
    assert_eq!(added.pictures.len(), 1);
    assert_eq!(added.pictures[0].key, "pics/c1/a.webp");
    assert!(
        added.pictures[0]
            .preview_data_url
            .starts_with("data:image/png;base64,")
    );
    assert!(added.problem.is_some());
    let sent = world.last();
    assert!(sent.headers["content-type"].starts_with("multipart/form-data; boundary="));
    assert!(sent.body.windows(PNG.len()).any(|bytes| bytes == PNG));
    assert!(!serde_json::to_string(&added).unwrap().contains("secret"));
}

#[test]
fn no_more_pictures_are_sent_than_the_page_has_room_for() {
    let world = unlocked(|_| (200, json!({ "pendingKey": "pics/c1/a.webp" })));
    let paths = vec![world.file("a.png", PNG), world.file("b.png", PNG)];
    let added = run(files::add_pictures(&world.server, &world.runtime, paths, 1));
    assert_eq!((added.pictures.len(), world.routes().len()), (1, 1));
    assert!(added.problem.is_some());
}

/// A server side of an upload with parts of four bytes. `odd` may answer first.
fn upload_world(odd: impl Fn(&Seen, usize) -> Option<(u16, Value)> + Send + 'static) -> World {
    let received = Mutex::new(BTreeMap::<u32, Vec<u8>>::new());
    let puts = AtomicUsize::new(0);
    let size = AtomicUsize::new(0);
    unlocked(move |seen| {
        let route = seen.route();
        let count = if seen.method == "PUT" {
            puts.fetch_add(1, Ordering::SeqCst) + 1
        } else {
            puts.load(Ordering::SeqCst)
        };
        if let Some(answer) = odd(seen, count) {
            return answer;
        }
        let mut received = received.lock().unwrap();
        let info = |status: &str, received: &BTreeMap<u32, Vec<u8>>| {
            let whole: Vec<u8> = received.values().flatten().copied().collect();
            json!({
                "id": "u1", "partSizeBytes": 4, "totalParts": size.load(Ordering::SeqCst).div_ceil(4),
                "receivedParts": received.keys().collect::<Vec<_>>(), "status": status,
                "finalSha256": hex(&whole), "manifestId": MOD, "manifestVersion": "1.1.0",
            })
        };
        match route.as_str() {
            "POST uploads" => {
                received.clear();
                size.store(
                    usize::try_from(seen.json()["declaredSizeBytes"].as_u64().unwrap()).unwrap(),
                    Ordering::SeqCst,
                );
                (200, info("open", &received))
            }
            "GET uploads/u1" => (200, info("open", &received)),
            "POST uploads/u1/complete" => (200, info("completed", &received)),
            "DELETE uploads/u1" => (200, json!({ "ok": true })),
            "POST mods/tripod.walker/versions" => (
                200,
                json!({ "submission": { "id": "s1", "state": "waiting", "checksStatus": "waiting" } }),
            ),
            _ => {
                let number = route.strip_prefix("PUT uploads/u1/parts/").unwrap();
                assert_eq!(seen.headers["x-content-sha256"], hex(&seen.body));
                received.insert(number.parse().unwrap(), seen.body.clone());
                (200, json!({ "partNumber": 1 }))
            }
        }
    })
}

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn pick(world: &World) -> PickedModFile {
    let path = world.file("walker.wotwmod", b"0123456789");
    run(files::keep(
        &world.server,
        &world.runtime,
        path,
        ModFileKind::Mod,
    ))
    .unwrap()
}

fn upload(world: &World, handle: &str) -> Result<UploadResult, CreatorError> {
    run(files::upload(
        &world.server,
        &world.runtime,
        handle,
        &|_| {},
    ))
}

fn new_version(handle: &str) -> NewVersion {
    serde_json::from_value(json!({
        "handle": handle, "version": "1.1.0", "gameBuild": 100, "notes": " New legs. ",
        "rightsConfirmed": true, "code": "123 456",
    }))
    .unwrap()
}

#[test]
fn a_picked_file_shows_a_name_and_a_size_but_no_path() {
    let world = upload_world(|_, _| None);
    let picked = pick(&world);
    assert_eq!(
        (picked.name.as_str(), picked.size_bytes),
        ("walker.wotwmod", 10)
    );
    let shown = serde_json::to_string(&picked).unwrap();
    assert!(!shown.contains("redline-creator"));
    for (name, bytes, kind) in [
        ("a.exe", &b"x"[..], ModFileKind::Mod),
        ("a.wotwmod", b"x", ModFileKind::Overlay),
        ("empty.zip", b"", ModFileKind::Mod),
    ] {
        let path = world.file(name, bytes);
        assert!(run(files::keep(&world.server, &world.runtime, path, kind)).is_err());
    }
}

#[test]
fn a_file_goes_up_in_parts_and_then_as_a_version() {
    let world = upload_world(|_, _| None);
    let picked = pick(&world);
    assert!(
        run(files::send_version(
            &world.server,
            &world.runtime,
            MOD,
            &new_version(&picked.handle)
        ))
        .is_err()
    );
    let steps = Mutex::new(Vec::new());
    let result = run(files::upload(
        &world.server,
        &world.runtime,
        &picked.handle,
        &|step| {
            steps.lock().unwrap().push(step.sent_bytes);
        },
    ))
    .unwrap();
    assert_eq!(result.outcome, UploadOutcome::Done);
    assert_eq!(result.manifest_version.as_deref(), Some("1.1.0"));
    assert_eq!(*steps.lock().unwrap(), [0, 4, 8, 10]);
    assert_eq!(
        world.routes(),
        [
            "POST uploads",
            "PUT uploads/u1/parts/1",
            "PUT uploads/u1/parts/2",
            "PUT uploads/u1/parts/3",
            "POST uploads/u1/complete"
        ]
    );

    let sent = run(files::send_version(
        &world.server,
        &world.runtime,
        MOD,
        &new_version(&picked.handle),
    ));
    assert_eq!(sent.unwrap().id, "s1");
    assert_eq!(
        world.last().json(),
        json!({
            "version": "1.1.0", "gameBuild": 100, "notes": "New legs.",
            "uploadSessionId": "u1", "rightsConfirmed": true, "code": "123456",
        })
    );
    assert!(
        upload(&world, &picked.handle).is_err(),
        "the handle is used up"
    );
}

#[test]
fn a_refused_code_keeps_the_uploaded_file() {
    let refused = AtomicUsize::new(0);
    let world = upload_world(move |seen, _| {
        (seen.path.ends_with("/versions") && refused.fetch_add(1, Ordering::SeqCst) == 0)
            .then(|| (400, error("INVALID_CODE")))
    });
    let picked = pick(&world);
    upload(&world, &picked.handle).unwrap();
    let send = || {
        run(files::send_version(
            &world.server,
            &world.runtime,
            MOD,
            &new_version(&picked.handle),
        ))
    };
    assert!(send().unwrap_err().is("INVALID_CODE"));
    assert!(send().is_ok());
}

#[test]
fn a_broken_connection_is_tried_again_by_itself() {
    let world = upload_world(|_, count| (count == 2).then_some((0, Value::Null)));
    let picked = pick(&world);
    assert_eq!(
        upload(&world, &picked.handle).unwrap().outcome,
        UploadOutcome::Done
    );
}

#[test]
fn a_part_that_keeps_failing_stops_and_the_next_try_goes_on_from_there() {
    let world = upload_world(|seen, count| {
        (seen.method == "PUT" && (2..=4).contains(&count)).then_some((0, Value::Null))
    });
    let picked = pick(&world);
    assert!(upload(&world, &picked.handle).unwrap_err().is(api::OFFLINE));
    world.seen.lock().unwrap().clear();
    assert_eq!(
        upload(&world, &picked.handle).unwrap().outcome,
        UploadOutcome::Done
    );
    assert_eq!(
        world.routes()[..2],
        ["GET uploads/u1", "PUT uploads/u1/parts/2"]
    );
}

#[test]
fn a_file_that_changes_while_it_is_sent_is_refused() {
    let path = Arc::new(Mutex::new(PathBuf::new()));
    let changing = Arc::clone(&path);
    let world = upload_world(move |_, count| {
        if count == 1 {
            std::fs::write(&*changing.lock().unwrap(), b"something else").unwrap();
        }
        None
    });
    let picked = pick(&world);
    *path.lock().unwrap() = world.dir.join("walker.wotwmod");
    assert!(
        upload(&world, &picked.handle)
            .unwrap_err()
            .is("FILE_CHANGED")
    );
}

#[test]
fn a_file_that_arrives_different_is_refused() {
    let world = upload_world(|seen, _| {
        seen.path.ends_with("/complete").then(|| {
            (200, json!({ "id": "u1", "partSizeBytes": 4, "totalParts": 3, "status": "completed", "finalSha256": "00" }))
        })
    });
    let picked = pick(&world);
    assert!(
        upload(&world, &picked.handle)
            .unwrap_err()
            .is("UPLOAD_DAMAGED")
    );
}

#[test]
fn an_upload_pauses_goes_on_and_can_be_cancelled() {
    let runtime = Arc::new(Mutex::new(
        None::<(Arc<CreatorRuntime>, String, UploadControl)>,
    ));
    let acting = Arc::clone(&runtime);
    let world = upload_world(move |seen, count| {
        if seen.method == "PUT"
            && count >= 2
            && let Some((runtime, handle, wish)) = &*acting.lock().unwrap()
        {
            runtime.files.control(handle, *wish);
        }
        None
    });
    let picked = pick(&world);
    let wish = |wish| {
        *runtime.lock().unwrap() = Some((Arc::clone(&world.runtime), picked.handle.clone(), wish));
    };
    wish(UploadControl::Pause);
    assert_eq!(
        upload(&world, &picked.handle).unwrap().outcome,
        UploadOutcome::Paused
    );
    wish(UploadControl::Cancel);
    assert_eq!(
        upload(&world, &picked.handle).unwrap().outcome,
        UploadOutcome::Cancelled
    );
    assert_eq!(world.last().route(), "DELETE uploads/u1");
}

#[test]
fn a_session_that_ends_halfway_keeps_the_upload_for_after_the_unlock() {
    let world = upload_world(|seen, count| {
        (seen.method == "PUT" && count == 2).then(|| (401, error("CREATOR_LOCKED")))
    });
    let picked = pick(&world);
    assert!(upload(&world, &picked.handle).unwrap_err().is(api::LOCKED));
    world.unlock();
    assert_eq!(
        upload(&world, &picked.handle).unwrap().outcome,
        UploadOutcome::Done
    );
    assert_eq!(world.routes()[0], "GET uploads/u1");
}

#[test]
fn a_new_pick_throws_the_old_upload_away() {
    let world = upload_world(|_, count| (count == 2).then(|| (400, error("X"))));
    let first = pick(&world);
    assert!(upload(&world, &first.handle).is_err());
    let second = pick(&world);
    assert_eq!(world.last().route(), "DELETE uploads/u1");
    assert_ne!(first.handle, second.handle);
    assert!(upload(&world, &first.handle).is_err());
}
