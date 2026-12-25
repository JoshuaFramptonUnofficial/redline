//! The `wotwmods://mod/<id>` link ("Open in Redline" on the website).
//!
//! A link only ever asks Redline to show one mod's page. It never installs, switches on or
//! off, removes or downloads anything, never opens a web address, and never carries a path
//! or a token: the only thing that leaves this file is a catalogue id that passed the same
//! check every other id passes (`catalogue::is_valid_mod_id`). The interface then decides
//! whether that id is in the signed catalogue and may be shown.
//!
//! Two plugins deliver the raw link: the deep-link plugin reads it from the start-up
//! arguments (a cold start), and the single-instance plugin hands a second launch's link to
//! the running window (a warm start). Both come through [`handle_urls`].

use std::sync::Mutex;

use tauri::{Emitter as _, Manager as _};

use crate::account::{SignInRuntime, WaitingFor};
use crate::catalogue::is_valid_mod_id;
use crate::window::MAIN_WINDOW;

/// The one event the interface hears for mod links. Its payload is the validated id and nothing else.
pub const OPEN_MOD_LINK_EVENT: &str = "redline://open-mod-link";

/// The event emitted when a Discord sign-in callback (`wotwmods://auth?code=...`) arrives while a
/// sign-in started in this window is waiting for it. Its payload is the validated one-time
/// exchange code and nothing else.
pub const AUTH_CODE_LINK_EVENT: &str = "redline://auth-code-link";

/// The same link, when what waits for it is unlocking creator tools and not a sign-in.
pub const UNLOCK_CODE_LINK_EVENT: &str = "redline://creator-unlock-code";

/// The only thing a mod link may begin with. Case matters here on purpose: the website writes it
/// in lower case, and Windows' own handling already lower-cases the scheme and host.
const PREFIX: &str = "wotwmods://mod/";

/// Accepted prefixes for an auth callback link (`wotwmods://auth?code=<c>` or `wotwmods://auth/?code=<c>`).
const AUTH_PREFIX: &str = "wotwmods://auth?code=";
const AUTH_PREFIX_SLASH: &str = "wotwmods://auth/?code=";

const MIN_AUTH_CODE_LEN: usize = 8;
const MAX_AUTH_CODE_LEN: usize = 128;

/// Checks a raw link and returns the catalogue id inside it, or `None` for anything else.
///
/// Accepted is exactly `wotwmods://mod/<id>` with one optional trailing slash. The id must pass
/// [`is_valid_mod_id`] (lower-case letters, digits, dots, dashes and underscores, 3 to 96
/// long), so a query, a fragment, user info, a port, an extra path segment, a percent-encoded
/// character, a space, an upper-case letter or any non-ASCII character fails on its own.
///
/// This works on the text as it arrives, so nothing is decoded or tidied first. (The deep-link
/// plugin hands over a parsed address, whose own tidying only removes things this check would
/// have refused; the result still has to pass here.)
pub fn parse_mod_link(raw: &str) -> Option<String> {
    let rest = raw.strip_prefix(PREFIX)?;
    let id = rest.strip_suffix('/').unwrap_or(rest);
    if is_valid_mod_id(id) {
        Some(id.to_string())
    } else {
        None
    }
}

/// Checks a raw auth callback link and returns the one-time exchange code, or `None` for anything else.
///
/// Strictly accepts `wotwmods://auth?code=<code_chars>` (with optional trailing slash before `?`),
/// where `<code_chars>` is 8..=128 ASCII `[A-Za-z0-9_-]` characters only. Extra query parameters,
/// fragments, spaces, percent-encoding, or any other host/scheme are refused.
pub fn parse_auth_link(raw: &str) -> Option<String> {
    let code = raw
        .strip_prefix(AUTH_PREFIX)
        .or_else(|| raw.strip_prefix(AUTH_PREFIX_SLASH))?;
    if code.len() < MIN_AUTH_CODE_LEN || code.len() > MAX_AUTH_CODE_LEN {
        return None;
    }
    if code
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        Some(code.to_string())
    } else {
        None
    }
}

#[derive(Default)]
struct LinkState {
    /// True once the interface has said it is listening for mod links.
    ready: bool,
    /// The newest mod link that arrived before that.
    pending: Option<String>,
    /// True once the interface has said it is listening for auth callback links.
    auth_ready: bool,
    /// True when an auth callback link arrived before that: Redline was closed during the sign-in.
    missed_auth_link: bool,
}

/// What becomes of an auth callback link.
#[derive(Debug, PartialEq, Eq)]
enum AuthLinkOutcome {
    /// Something is waiting for it: the interface finishes exactly that with the code.
    Deliver(WaitingFor),
    /// Redline was started by the link, so the sign-in it belongs to is gone. The code is dropped
    /// and the interface asks the player to start again.
    Missed,
    /// Nobody here asked for it.
    Ignore,
}

/// Holds links that arrive while the interface is still starting, so a cold start by a link
/// does not lose them. Managed by Tauri; no command takes a link from the interface.
#[derive(Default)]
pub struct DeepLinkRuntime {
    state: Mutex<LinkState>,
}

impl DeepLinkRuntime {
    /// A validated id has arrived. Returns it when the interface is listening and should hear
    /// it now; otherwise keeps it (the newest wins) for [`Self::mark_ready`].
    fn offer(&self, id: String) -> Option<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if state.ready {
            Some(id)
        } else {
            state.pending = Some(id);
            None
        }
    }

    /// The interface is now listening for mod links: from here on links are emitted at once.
    /// Returns the id that was waiting, once.
    fn mark_ready(&self) -> Option<String> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.ready = true;
        state.pending.take()
    }

    /// A well-formed auth callback link has arrived. A sign-in can only wait once the interface is
    /// up, so a link before that always belongs to a sign-in that is gone.
    fn auth_link_arrived(&self, waiting: Option<WaitingFor>) -> AuthLinkOutcome {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if !state.auth_ready {
            state.missed_auth_link = true;
            AuthLinkOutcome::Missed
        } else if let Some(purpose) = waiting {
            AuthLinkOutcome::Deliver(purpose)
        } else {
            AuthLinkOutcome::Ignore
        }
    }

    /// The interface is now listening for auth callback links. Returns, once, whether one came
    /// before that.
    fn mark_auth_ready(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.auth_ready = true;
        std::mem::take(&mut state.missed_auth_link)
    }
}

/// The event that carries a code for `purpose`: an unlock code never reaches the sign-in.
fn code_event(purpose: WaitingFor) -> &'static str {
    match purpose {
        WaitingFor::SignIn => AUTH_CODE_LINK_EVENT,
        WaitingFor::CreatorUnlock => UNLOCK_CODE_LINK_EVENT,
    }
}

/// Handles the raw links the plugins hand over. Anything that does not parse is dropped
/// without a trace in the interface; a debug build prints it to the console for the developer.
pub fn handle_urls<'a, R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    urls: impl IntoIterator<Item = &'a str>,
) {
    let mut accepted = false;
    for raw in urls {
        if let Some(id) = parse_mod_link(raw) {
            accepted = true;
            let runtime = app.state::<DeepLinkRuntime>();
            if let Some(id) = runtime.offer(id) {
                let _ = app.emit(OPEN_MOD_LINK_EVENT, id);
            }
        } else if let Some(code) = parse_auth_link(raw) {
            let waiting = app.state::<SignInRuntime>().waiting_for();
            match app.state::<DeepLinkRuntime>().auth_link_arrived(waiting) {
                AuthLinkOutcome::Deliver(purpose) => {
                    accepted = true;
                    let _ = app.emit(code_event(purpose), code);
                }
                AuthLinkOutcome::Missed => accepted = true,
                AuthLinkOutcome::Ignore => {}
            }
        } else {
            #[cfg(debug_assertions)]
            eprintln!("[redline] deep link ignored: {raw:?}");
        }
    }
    if accepted {
        bring_to_front(app);
    }
}

/// Brings the one window forward: shown again if hidden, restored if minimised, then focused.
pub fn bring_to_front<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The interface says it is listening for mod links. It gets back the link that came before it
/// was ready (a cold start by a link), if any, exactly once. Takes nothing from the interface.
#[tauri::command]
pub fn deep_link_ready(runtime: tauri::State<'_, DeepLinkRuntime>) -> Option<String> {
    runtime.mark_ready()
}

/// The interface says it is listening for auth callback links. Returns true, once, when Redline
/// was started by such a link: the sign-in it belongs to ended when Redline was closed.
#[tauri::command]
pub fn auth_deep_link_ready(runtime: tauri::State<'_, DeepLinkRuntime>) -> bool {
    runtime.mark_auth_ready()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(raw: &str) -> Option<String> {
        parse_mod_link(raw)
    }

    #[test]
    fn accepts_a_catalogue_id() {
        assert_eq!(
            ok("wotwmods://mod/ztmy-s.jeffy-native").as_deref(),
            Some("ztmy-s.jeffy-native")
        );
        assert_eq!(
            ok("wotwmods://mod/legacy05.module3-active-26369083").as_deref(),
            Some("legacy05.module3-active-26369083")
        );
        assert_eq!(
            ok("wotwmods://mod/kybercrow.birds-eye-view").as_deref(),
            Some("kybercrow.birds-eye-view")
        );
        assert_eq!(ok("wotwmods://mod/a_b-c.09").as_deref(), Some("a_b-c.09"));
    }

    #[test]
    fn accepts_one_trailing_slash() {
        assert_eq!(ok("wotwmods://mod/abc/").as_deref(), Some("abc"));
        assert_eq!(ok("wotwmods://mod/abc//"), None);
    }

    #[test]
    fn accepts_the_longest_id_and_refuses_one_more() {
        let longest = "a".repeat(96);
        assert_eq!(ok(&format!("wotwmods://mod/{longest}")), Some(longest));
        assert_eq!(ok(&format!("wotwmods://mod/{}", "a".repeat(97))), None);
        assert_eq!(ok(&format!("wotwmods://mod/{}", "a".repeat(10_000))), None);
    }

    #[test]
    fn refuses_a_short_or_empty_id() {
        assert_eq!(ok("wotwmods://mod/"), None);
        assert_eq!(ok("wotwmods://mod//"), None);
        assert_eq!(ok("wotwmods://mod/ab"), None);
        assert_eq!(ok("wotwmods://mod"), None);
    }

    #[test]
    fn refuses_upper_case() {
        assert_eq!(ok("wotwmods://mod/ABC"), None);
        assert_eq!(ok("wotwmods://mod/Ztmy-S.jeffy"), None);
        assert_eq!(ok("WOTWMODS://mod/abc"), None);
        assert_eq!(ok("wotwmods://MOD/abc"), None);
    }

    #[test]
    fn refuses_a_query_or_a_fragment() {
        assert_eq!(ok("wotwmods://mod/abc?install=1"), None);
        assert_eq!(ok("wotwmods://mod/abc?"), None);
        assert_eq!(ok("wotwmods://mod/abc#section"), None);
        assert_eq!(ok("wotwmods://mod/abc/?x=1"), None);
        assert_eq!(ok("wotwmods://mod/abc/#x"), None);
        assert_eq!(ok("wotwmods://mod/?id=abc"), None);
    }

    #[test]
    fn refuses_path_traversal() {
        assert_eq!(ok("wotwmods://mod/../abc"), None);
        assert_eq!(ok("wotwmods://mod/abc/.."), None);
        assert_eq!(ok("wotwmods://mod/.."), None);
        assert_eq!(ok("wotwmods://mod/../../windows/system32"), None);
        assert_eq!(ok("wotwmods://mod/..\\abc"), None);
        assert_eq!(ok("wotwmods://mod/a..b"), None);
        assert_eq!(ok("wotwmods://mod/.abc"), None);
        assert_eq!(ok("wotwmods://mod/abc."), None);
        assert_eq!(ok(r"wotwmods://mod/C:\Windows\x.exe"), None);
    }

    #[test]
    fn refuses_user_info_and_a_port() {
        assert_eq!(ok("wotwmods://user@mod/abc"), None);
        assert_eq!(ok("wotwmods://user:pass@mod/abc"), None);
        assert_eq!(ok("wotwmods://mod:80/abc"), None);
        assert_eq!(ok("wotwmods://mod@evil.example/abc"), None);
        assert_eq!(ok("wotwmods://mod/abc@evil.example"), None);
        assert_eq!(ok("wotwmods://mod/abc:80"), None);
    }

    #[test]
    fn refuses_the_wrong_scheme() {
        assert_eq!(ok("https://mod/abc"), None);
        assert_eq!(ok("http://wotwmods.download/mod/abc"), None);
        assert_eq!(ok("wotwmod://mod/abc"), None);
        assert_eq!(ok("wotwmodss://mod/abc"), None);
        assert_eq!(ok("file:///C:/Windows/x"), None);
        assert_eq!(ok("javascript:alert(1)"), None);
        assert_eq!(ok("mod/abc"), None);
        assert_eq!(ok("abc"), None);
        assert_eq!(ok(""), None);
    }

    #[test]
    fn refuses_other_hosts_and_an_empty_host() {
        assert_eq!(ok("wotwmods:///mod/x"), None);
        assert_eq!(ok("wotwmods:///mod/abc"), None);
        assert_eq!(ok("wotwmods://install/abc"), None);
        assert_eq!(ok("wotwmods://abc"), None);
        assert_eq!(ok("wotwmods:/mod/abc"), None);
        assert_eq!(ok("wotwmods:mod/abc"), None);
    }

    #[test]
    fn refuses_extra_segments() {
        assert_eq!(ok("wotwmods://mod/abc/def"), None);
        assert_eq!(ok("wotwmods://mod/abc/def/"), None);
        assert_eq!(ok("wotwmods://mod/abc/install"), None);
        assert_eq!(ok("wotwmods://mod/abc/./"), None);
        assert_eq!(ok("wotwmods://mod/abc//def"), None);
    }

    #[test]
    fn refuses_percent_encoding() {
        assert_eq!(ok("wotwmods://mod/%2e%2e"), None);
        assert_eq!(ok("wotwmods://mod/%2E%2E/abc"), None);
        assert_eq!(ok("wotwmods://mod/abc%2f..%2fdef"), None);
        assert_eq!(ok("wotwmods://mod/abc%00"), None);
        assert_eq!(ok("wotwmods://mod/%61bc"), None);
        assert_eq!(ok("wotwmods://mod/abc%20"), None);
        assert_eq!(ok("wotwmods://mod/a%"), None);
    }

    #[test]
    fn refuses_unicode() {
        assert_eq!(ok("wotwmods://mod/caf\u{e9}"), None);
        assert_eq!(ok("wotwmods://mod/\u{ff41}\u{ff42}\u{ff43}"), None);
        assert_eq!(ok("wotwmods://mod/abc\u{202e}"), None);
        assert_eq!(ok("wotwmods://mod/\u{1d7ce}\u{1d7ce}\u{1d7ce}"), None);
        assert_eq!(ok("wotwmods://m\u{f6}d/abc"), None);
        assert_eq!(ok("wotwmods://mod/abc\u{200b}"), None);
    }

    #[test]
    fn refuses_whitespace_and_control_characters() {
        assert_eq!(ok(" wotwmods://mod/abc"), None);
        assert_eq!(ok("wotwmods://mod/abc "), None);
        assert_eq!(ok("wotwmods://mod/abc\n"), None);
        assert_eq!(ok("wotwmods://mod/abc\r\n"), None);
        assert_eq!(ok("wotwmods://mod/abc\t"), None);
        assert_eq!(ok("wotwmods://mod/a bc"), None);
        assert_eq!(ok("wotwmods://mod/ab\0c"), None);
        assert_eq!(ok("wotwmods://mod/abc\" --flag"), None);
        assert_eq!(ok("\"wotwmods://mod/abc\""), None);
    }

    #[test]
    fn refuses_windows_reserved_names_like_every_other_id() {
        assert_eq!(ok("wotwmods://mod/con"), None);
        assert_eq!(ok("wotwmods://mod/nul.txt"), None);
        assert_eq!(ok("wotwmods://mod/com1"), None);
    }

    #[test]
    fn a_link_before_the_interface_is_ready_waits_and_comes_once() {
        let runtime = DeepLinkRuntime::default();
        assert_eq!(runtime.offer("first-mod".to_string()), None);
        assert_eq!(runtime.offer("second-mod".to_string()), None);
        assert_eq!(runtime.mark_ready().as_deref(), Some("second-mod"));
        assert_eq!(runtime.mark_ready(), None);
    }

    #[test]
    fn a_link_after_the_interface_is_ready_is_emitted_at_once() {
        let runtime = DeepLinkRuntime::default();
        assert_eq!(runtime.mark_ready(), None);
        assert_eq!(runtime.offer("abc".to_string()).as_deref(), Some("abc"));
        assert_eq!(runtime.mark_ready(), None);
    }

    #[test]
    fn parse_auth_link_accepts_valid_codes_with_or_without_slash() {
        assert_eq!(
            parse_auth_link("wotwmods://auth?code=AbCdEfGh1234_-").as_deref(),
            Some("AbCdEfGh1234_-")
        );
        assert_eq!(
            parse_auth_link("wotwmods://auth/?code=12345678").as_deref(),
            Some("12345678")
        );
        let max_code = "a".repeat(128);
        assert_eq!(
            parse_auth_link(&format!("wotwmods://auth?code={max_code}")),
            Some(max_code)
        );
    }

    #[test]
    fn parse_auth_link_rejects_invalid_codes_extra_params_and_wrong_host() {
        // Too short or too long
        assert_eq!(parse_auth_link("wotwmods://auth?code=1234567"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code="), None);
        assert_eq!(
            parse_auth_link(&format!("wotwmods://auth?code={}", "a".repeat(129))),
            None
        );
        // Extra params, fragment, invalid chars, percent-encoding
        assert_eq!(
            parse_auth_link("wotwmods://auth?code=AbCdEfGh&state=123"),
            None
        );
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCdEfGh#frag"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCd%20EfGh"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCd/EfGh"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCd.EfGh"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCd+EfGh"), None);
        assert_eq!(parse_auth_link("wotwmods://auth?code=AbCd EfGh"), None);
        // Wrong host, scheme, or extra path
        assert_eq!(parse_auth_link("wotwmods://mod?code=AbCdEfGh1234"), None);
        assert_eq!(parse_auth_link("wotwmods://AUTH?code=AbCdEfGh1234"), None);
        assert_eq!(parse_auth_link("https://auth?code=AbCdEfGh1234"), None);
        assert_eq!(
            parse_auth_link("wotwmods://auth/extra?code=AbCdEfGh1234"),
            None
        );
        assert_eq!(parse_auth_link("wotwmods://auth//?code=AbCdEfGh1234"), None);
    }

    #[test]
    fn an_auth_link_reaches_only_a_sign_in_that_waits_for_it() {
        let runtime = DeepLinkRuntime::default();
        assert!(!runtime.mark_auth_ready());
        assert_eq!(runtime.auth_link_arrived(None), AuthLinkOutcome::Ignore);
        for purpose in [WaitingFor::SignIn, WaitingFor::CreatorUnlock] {
            assert_eq!(
                runtime.auth_link_arrived(Some(purpose)),
                AuthLinkOutcome::Deliver(purpose)
            );
        }
        assert_ne!(
            code_event(WaitingFor::SignIn),
            code_event(WaitingFor::CreatorUnlock)
        );
        assert_eq!(runtime.auth_link_arrived(None), AuthLinkOutcome::Ignore);
        assert!(!runtime.mark_auth_ready());
    }

    #[test]
    fn an_auth_link_that_started_redline_is_reported_once_without_its_code() {
        let runtime = DeepLinkRuntime::default();
        assert_eq!(runtime.auth_link_arrived(None), AuthLinkOutcome::Missed);
        assert!(runtime.mark_auth_ready());
        assert!(!runtime.mark_auth_ready());
        assert_eq!(runtime.auth_link_arrived(None), AuthLinkOutcome::Ignore);
    }
}
