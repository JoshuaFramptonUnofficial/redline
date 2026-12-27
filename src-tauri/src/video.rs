//! A listing's YouTube video: the only place a video address is made.
//!
//! The interface passes a listing id and nothing else. The id of the video comes from the
//! verified catalogue, is checked again here, and the address is built from fixed parts, so
//! no address ever comes from the page or from the catalogue text itself.

use crate::catalogue::{Catalogue, is_valid_source_url, is_valid_youtube_id};

/// The only host the default way opens.
const WATCH_URL_PREFIX: &str = "https://www.youtube.com/watch?v=";

/// The address that opens a video in the player's browser, or an error for an id that is not
/// exactly 11 characters of `[A-Za-z0-9_-]`.
pub fn youtube_watch_url(youtube_id: &str) -> Result<String, String> {
    if !is_valid_youtube_id(youtube_id) {
        return Err("That video's id is not valid, so Redline did not open it.".to_string());
    }
    Ok(format!("{WATCH_URL_PREFIX}{youtube_id}"))
}

/// The re-checked 11-character video id of a listing in the verified catalogue.
pub fn listing_video_id(catalogue: &Catalogue, listing_id: &str) -> Result<String, String> {
    let listing = catalogue
        .listings
        .iter()
        .find(|listing| listing.id == listing_id)
        .ok_or_else(|| "That mod is not in the mods list.".to_string())?;
    let video = listing
        .video
        .as_ref()
        .ok_or_else(|| "That mod has no video.".to_string())?;
    if !is_valid_youtube_id(&video.youtube_id) {
        return Err("That video's id is not valid, so Redline did not open it.".to_string());
    }
    Ok(video.youtube_id.clone())
}

/// Opens a listing's video in the default browser with `ShellExecuteW` ("open").
pub fn open_listing_video_in_browser(
    catalogue: &Catalogue,
    listing_id: &str,
) -> Result<(), String> {
    let url = youtube_watch_url(&listing_video_id(catalogue, listing_id)?)?;
    open_url(&url)
}

/// The re-checked source code URL of a listing in the verified catalogue.
pub fn listing_source_url(catalogue: &Catalogue, listing_id: &str) -> Result<String, String> {
    let listing = catalogue
        .listings
        .iter()
        .find(|listing| listing.id == listing_id)
        .ok_or_else(|| "That mod is not in the mods list.".to_string())?;
    let url = listing
        .source_url
        .as_deref()
        .ok_or_else(|| "That mod has no source code link.".to_string())?;
    if !is_valid_source_url(url) {
        return Err("That source code link is not valid, so Redline did not open it.".to_string());
    }
    Ok(url.to_string())
}

/// Opens a listing's allowlisted source code link in the default browser.
pub fn open_listing_source_in_browser(
    catalogue: &Catalogue,
    listing_id: &str,
) -> Result<(), String> {
    let url = listing_source_url(catalogue, listing_id)?;
    open_url(&url)
}

#[cfg(windows)]
fn open_url(url: &str) -> Result<(), String> {
    crate::mods::tools::shell_open_file(std::path::Path::new(url), None)
        .map_err(|_| "Windows could not open your browser.".to_string())
}

#[cfg(not(windows))]
fn open_url(url: &str) -> Result<(), String> {
    crate::platform::xdg_open(std::ffi::OsStr::new(url))
        .map_err(|_| "Your desktop could not open your browser.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalogue::{Listing, ListingKind, Video};

    fn catalogue_with(video: Option<Video>) -> Catalogue {
        Catalogue {
            schema_version: 1,
            generated_at: "2026-12-16T00:00:00Z".to_string(),
            number: 1,
            status: Vec::new(),
            news: Vec::new(),
            builds: Vec::new(),
            listings: vec![Listing {
                id: "a.b".to_string(),
                kind: ListingKind::Mod,
                category: "creature".to_string(),
                title: "T".to_string(),
                creator: "C".to_string(),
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
                video,
                versions: Vec::new(),
            }],
        }
    }

    fn video(id: &str) -> Video {
        Video {
            youtube_id: id.to_string(),
            title: None,
            thumbnail: None,
        }
    }

    #[test]
    fn the_address_is_built_from_a_valid_id_only() {
        assert_eq!(
            youtube_watch_url("dQw4w9WgXcQ").unwrap(),
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        );
        for bad in [
            "",
            "short",
            "dQw4w9WgXcQ&x=1",
            "dQw4w9WgXc/",
            "dQw4w9WgXcQ ",
            "https://evil",
            "dQw4w9WgXcQQ",
        ] {
            assert!(youtube_watch_url(bad).is_err(), "{bad:?} must be refused");
        }
    }

    #[test]
    fn only_a_known_listing_with_a_valid_video_gives_an_id() {
        let good = catalogue_with(Some(video("dQw4w9WgXcQ")));
        assert_eq!(listing_video_id(&good, "a.b").unwrap(), "dQw4w9WgXcQ");
        assert!(listing_video_id(&good, "other.mod").is_err());
        assert!(listing_video_id(&catalogue_with(None), "a.b").is_err());
        // A catalogue built in code (never one that passed parsing) still cannot get through.
        assert!(listing_video_id(&catalogue_with(Some(video("bad id"))), "a.b").is_err());
    }

    #[test]
    fn only_a_known_listing_with_a_valid_source_url_is_opened() {
        let mut cat = catalogue_with(None);
        assert!(listing_source_url(&cat, "a.b").is_err());
        cat.listings[0].source_url = Some("https://github.com/acme/mod".to_string());
        assert_eq!(
            listing_source_url(&cat, "a.b").unwrap(),
            "https://github.com/acme/mod"
        );
        assert!(listing_source_url(&cat, "missing").is_err());
        cat.listings[0].source_url = Some("https://evil.example/mod".to_string());
        assert!(listing_source_url(&cat, "a.b").is_err());
    }
}
