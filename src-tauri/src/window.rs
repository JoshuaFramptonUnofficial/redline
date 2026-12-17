//! The launcher's one window, built here in code instead of in `tauri.conf.json`.
//!
//! The reason is the shell rule a config file cannot express (FIRST-BUILD-SPEC F13):
//! the window never leaves the launcher's own pages. If it could, a link or a
//! catalogue entry might some day load a page from elsewhere, and whatever is on that
//! page would run inside the app. Here every navigation is checked first.

use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

/// The name the capability file gives the main window.
pub const MAIN_WINDOW: &str = "main";

/// Whether Windows draws its own bar above the page.
///
/// False is the frame of the design language (4.1): the window has no bar of
/// its own, and the interface's title bar carries the buttons that minimise,
/// maximise and close. True is the fallback (docs/PLAN-02-THE-PARTS.md, D1):
/// Windows' bar stays, made dark, and the interface's bar draws no buttons. The
/// interface asks the window which is true, so nothing else changes with it.
const WINDOWS_BAR: bool = false;

/// Builds the window: 1280 by 800, centred, locked to its own pages, and
/// stripped of browser accelerator shortcuts so Redline feels native.
pub fn create(app: &tauri::App) -> tauri::Result<()> {
    let dev_origin = dev_origin(app);
    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("Redline")
        .inner_size(1280.0, 800.0)
        .min_inner_size(1024.0, 700.0)
        .center()
        .resizable(true)
        .decorations(WINDOWS_BAR)
        .browser_accelerator_keys(false)
        .on_navigation(move |url| is_own_page(url, dev_origin.as_deref()));
    #[cfg(not(dev))]
    let builder = builder.devtools(false);
    let builder = if WINDOWS_BAR {
        builder.theme(Some(tauri::Theme::Dark))
    } else {
        builder
    };
    builder.build()?;
    Ok(())
}

/// The smallest and largest zoom the interface may ask for.
const UI_SCALE_MIN: f64 = 0.75;
const UI_SCALE_MAX: f64 = 2.5;

/// Keeps a requested webview zoom inside 0.75..2.5; anything that is not a number reads as 1.0.
pub fn clamp_ui_scale(factor: f64) -> f64 {
    if factor.is_finite() {
        factor.clamp(UI_SCALE_MIN, UI_SCALE_MAX)
    } else {
        1.0
    }
}

/// The address the development server serves the interface from. A release build has none.
#[cfg(dev)]
fn dev_origin(app: &tauri::App) -> Option<String> {
    app.config()
        .build
        .dev_url
        .as_ref()
        .map(|url| url.origin().ascii_serialization())
}

#[cfg(not(dev))]
fn dev_origin(_app: &tauri::App) -> Option<String> {
    None
}

/// True when a page at `url` is one of the launcher's own.
///
/// The launcher's pages are served from `tauri.localhost` (the address Tauri gives the
/// bundled files on Windows and Android) or, in a developer build, from the development
/// server. Everything else is refused, including the development server in a release build.
fn is_own_page(url: &Url, dev_origin: Option<&str>) -> bool {
    let origin = url.origin().ascii_serialization();
    if origin == "http://tauri.localhost" || origin == "https://tauri.localhost" {
        return true;
    }
    if url.scheme() == "tauri" && url.host_str() == Some("localhost") {
        return true;
    }
    dev_origin.is_some_and(|allowed| origin == allowed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn own(address: &str, dev_origin: Option<&str>) -> bool {
        is_own_page(&Url::parse(address).expect("a valid address"), dev_origin)
    }

    #[test]
    fn the_interface_size_is_kept_between_three_quarters_and_two_and_a_half() {
        assert_eq!(clamp_ui_scale(0.1), 0.75);
        assert_eq!(clamp_ui_scale(-3.0), 0.75);
        assert_eq!(clamp_ui_scale(1.0), 1.0);
        assert_eq!(clamp_ui_scale(1.4), 1.4);
        assert_eq!(clamp_ui_scale(9.0), 2.5);
        assert_eq!(clamp_ui_scale(f64::NAN), 1.0);
        assert_eq!(clamp_ui_scale(f64::INFINITY), 1.0);
    }

    const DEV: Option<&str> = Some("http://localhost:1420");

    #[test]
    fn the_bundled_pages_are_own_pages() {
        assert!(own("http://tauri.localhost/", None));
        assert!(own("https://tauri.localhost/index.html", None));
        assert!(own("tauri://localhost/", None));
    }

    #[test]
    fn no_other_page_is_an_own_page() {
        for address in [
            "https://example.com/",
            "https://wotwmods.download/",
            "http://tauri.localhost.evil.example/",
            "http://evil.example/tauri.localhost/",
            "http://tauri.localhost:8080/",
            "about:blank",
            "data:text/html,hello",
        ] {
            assert!(!own(address, None), "{address} must not be an own page");
            assert!(!own(address, DEV), "{address} must not be an own page");
        }
    }

    #[test]
    fn the_development_server_is_own_only_in_a_developer_build() {
        assert!(own("http://localhost:1420/", DEV));
        assert!(own("http://localhost:1420/mods/some-mod", DEV));
        assert!(!own("http://localhost:1420/", None));
        assert!(!own("http://localhost:1421/", DEV));
        assert!(!own("https://localhost:1420/", DEV));
    }
}
