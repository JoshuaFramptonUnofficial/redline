//! The launcher's one window, built here in code instead of in `tauri.conf.json`.
//!
//! The reason is the shell rule a config file cannot express (FIRST-BUILD-SPEC F13):
//! the window never leaves the launcher's own pages. If it could, a link or a
//! catalogue entry might some day load a page from elsewhere, and whatever is on that
//! page would run inside the app. Here every navigation is checked first.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{
    Manager as _, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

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

/// Where the window's last size and place are kept, beside `state.json`. A file of its own, so
/// that writing it while Redline closes can never undo something saved in the state.
pub const PLACE_FILE: &str = "window.json";

/// The size and place of the window in real pixels, as it was when it was not maximised.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Place {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    #[serde(default)]
    maximized: bool,
}

/// One screen: left, top, width, height.
type Screen = (i32, i32, u32, u32);

/// The window's place while Redline runs; written to its file once, when Redline closes.
#[derive(Default)]
pub struct PlaceMemory(Mutex<(Option<PathBuf>, Option<Place>)>);

/// The place to open at: the kept one when enough of the title bar is on a screen that is there
/// now, no larger than that screen. `None` opens Redline in the middle, at its own size.
fn usable_place(place: Place, screens: &[Screen]) -> Option<Place> {
    const BAR: i64 = 40;
    const GRIP: i64 = 200;
    screens.iter().find_map(|&(left, top, width, height)| {
        let (left, top) = (i64::from(left), i64::from(top));
        let (right, bottom) = (left + i64::from(width), top + i64::from(height));
        let (x, y) = (i64::from(place.x), i64::from(place.y));
        let seen = (x + i64::from(place.width)).min(right) - x.max(left);
        // Windows lets a window hang a few pixels over the top edge.
        let bar_is_there = y >= top - 16 && y + BAR <= bottom;
        (seen >= GRIP && bar_is_there).then(|| Place {
            width: place.width.min(width),
            height: place.height.min(height),
            ..place
        })
    })
}

fn read_place(file: &PathBuf) -> Option<Place> {
    serde_json::from_slice(&std::fs::read(file).ok()?).ok()
}

/// Puts the window where it was last time.
fn restore_place(window: &WebviewWindow, place: Place) -> tauri::Result<()> {
    window.set_position(PhysicalPosition::new(place.x, place.y))?;
    window.set_size(PhysicalSize::new(place.width, place.height))?;
    if place.maximized {
        window.maximize()?;
    }
    Ok(())
}

/// Remembers where the window is now. Maximised keeps the size it goes back to; minimised says
/// nothing about where the player wants it.
fn note_place(window: &WebviewWindow) {
    if window.is_minimized().unwrap_or(true) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return;
    };
    let memory = window.state::<PlaceMemory>();
    let Ok(mut memory) = memory.0.lock() else {
        return;
    };
    match memory.1.as_mut() {
        Some(place) if maximized => place.maximized = true,
        _ if size.width > 0 && size.height > 0 => {
            memory.1 = Some(Place {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
                maximized,
            });
        }
        _ => {}
    }
}

/// Writes the window's last place. Nothing is said when that fails: it opens in the middle then.
pub fn save_place(app: &tauri::AppHandle) {
    let memory = app.state::<PlaceMemory>();
    let Ok(memory) = memory.0.lock() else {
        return;
    };
    if let (Some(file), Some(place)) = (&memory.0, &memory.1)
        && let Ok(json) = serde_json::to_vec(place)
    {
        let _ = std::fs::write(file, json);
    }
}

/// Builds the window: where it was last time, else 1280 by 800 and centred. Locked to its own
/// pages, and stripped of browser accelerator shortcuts so Redline feels native.
pub fn create(app: &tauri::App, place_file: Option<PathBuf>) -> tauri::Result<()> {
    let dev_origin = dev_origin(app);
    let builder = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title("Redline")
        .inner_size(1280.0, 800.0)
        .min_inner_size(1024.0, 700.0)
        .center()
        .resizable(true)
        .decorations(WINDOWS_BAR)
        .browser_accelerator_keys(false)
        // Shown once it is in its place, so it is never seen jumping there.
        .visible(false)
        .on_navigation(move |url| is_own_page(url, dev_origin.as_deref()));
    #[cfg(not(dev))]
    let builder = builder.devtools(false);
    let builder = if WINDOWS_BAR {
        builder.theme(Some(tauri::Theme::Dark))
    } else {
        builder
    };
    let window = builder.build()?;

    let screens: Vec<Screen> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|screen| {
            let (at, size) = (screen.position(), screen.size());
            (at.x, at.y, size.width, size.height)
        })
        .collect();
    let place = place_file
        .as_ref()
        .and_then(read_place)
        .and_then(|place| usable_place(place, &screens));
    if let Ok(mut memory) = app.state::<PlaceMemory>().0.lock() {
        *memory = (place_file, place);
    }
    if let Some(place) = place {
        // A window that can't be moved (some Linux desktops) simply opens where it is.
        let _ = restore_place(&window, place);
    }
    let watched = window.clone();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) {
            note_place(&watched);
        }
    });
    window.show()?;
    window.set_focus()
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

    #[test]
    fn a_window_opens_where_it_was_only_when_its_bar_is_on_a_screen() {
        let screens = [(0, 0, 1920, 1080), (1920, 0, 2560, 1440)];
        let place = |x, y, width, height| Place {
            x,
            y,
            width,
            height,
            maximized: false,
        };
        let same = |kept| assert_eq!(usable_place(kept, &screens), Some(kept));
        same(place(100, 80, 1280, 800));
        same(place(2100, 80, 1600, 1000));
        same(place(-300, -8, 1280, 800));

        // The second screen is gone, or only a sliver of the window is left on one.
        assert_eq!(
            usable_place(place(2100, 80, 1280, 800), &screens[..1]),
            None
        );
        assert_eq!(usable_place(place(-1200, 80, 1280, 800), &screens), None);
        assert_eq!(usable_place(place(100, 1060, 1280, 800), &screens), None);
        assert_eq!(usable_place(place(100, -500, 1280, 800), &screens), None);
        assert_eq!(usable_place(place(100, 80, 1280, 800), &[]), None);

        // Never larger than the screen it opens on.
        assert_eq!(
            usable_place(place(0, 0, 4000, 3000), &screens),
            Some(place(0, 0, 1920, 1080))
        );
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
