//! The creator's mods: reading them and saving changes.

use reqwest::Method;
use serde::Serialize;
use serde::de::DeserializeOwned;

use super::api::Body;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::session::CreatorRuntime;
use super::types::CreatorBuild;
use super::types::CreatorModSummary;
use super::types::CreatorSubmission;
use super::types::Items;
use super::types::OpenedMod;
use super::types::ReviewChanges;
use super::types::SaveChanges;
use super::types::SavedMod;
use super::types::VersionChanges;
use crate::catalogue::is_valid_mod_id;
use crate::catalogue::is_valid_source_url;
use crate::catalogue::is_valid_youtube_id;
use crate::reports::is_valid_resource_id;

pub const MAX_PICTURES: usize = 8;
const MAX_TITLE: usize = 120;
const MAX_DESCRIPTION: usize = 20_000;
pub(super) const MAX_NOTES: usize = 4_000;
const MAX_BUILDS: usize = 100;
/// Where the pictures of a published page live.
const FILES_ORIGIN: &str = "https://files.wotwmods.download/";

/// Refuses an odd mod id before it goes into an address.
pub(super) fn check_mod_id(id: &str) -> Result<&str, CreatorError> {
    if is_valid_mod_id(id) {
        Ok(id)
    } else {
        Err(CreatorError::bad_input("That mod id is not valid."))
    }
}

/// The same for the ids the server makes: reports, submissions, uploads.
pub(super) fn check_id(id: &str) -> Result<&str, CreatorError> {
    if id == id.trim() && is_valid_resource_id(id) {
        Ok(id)
    } else {
        Err(CreatorError::bad_input("That id is not valid."))
    }
}

/// A version name that is safe as one part of an address.
pub(super) fn check_version(version: &str) -> Result<&str, CreatorError> {
    let safe = (1..=64).contains(&version.len())
        && version == version.trim()
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+' | b' '))
        && version.bytes().any(|b| b.is_ascii_alphanumeric());
    if safe {
        Ok(version)
    } else {
        Err(CreatorError::bad_input(
            "Use letters, numbers, dots and dashes for the version.",
        ))
    }
}

fn check_revision(revision: &str) -> Result<(), CreatorError> {
    if (1..=200).contains(&revision.len()) && !revision.chars().any(char::is_control) {
        Ok(())
    } else {
        Err(CreatorError::bad_input("Open the mod again, then save."))
    }
}

/// `text` has 1 to `max` characters that count.
pub(super) fn check_text(text: &str, max: usize, name: &str) -> Result<(), CreatorError> {
    let length = text.trim().chars().count();
    if length == 0 {
        Err(CreatorError::bad_input(format!("{name} can't be empty.")))
    } else if length > max {
        Err(CreatorError::bad_input(format!(
            "{name} can have up to {max} characters."
        )))
    } else {
        Ok(())
    }
}

fn is_pending_key(key: &str) -> bool {
    key.len() <= 200
        && key.starts_with("pics/")
        && !key.contains("..")
        && !key.contains("//")
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'-'))
}

/// A picture that is on the page already, or one that was just added.
fn check_picture(entry: &str) -> Result<(), CreatorError> {
    if is_pending_key(entry.strip_prefix(FILES_ORIGIN).unwrap_or(entry)) {
        Ok(())
    } else {
        Err(CreatorError::bad_input(
            "One of the pictures can't be used. Take it out and add it again.",
        ))
    }
}

fn check_order(order: &[String]) -> Result<(), CreatorError> {
    if order.len() > MAX_PICTURES {
        return Err(CreatorError::bad_input(format!(
            "A page has room for {MAX_PICTURES} pictures."
        )));
    }
    order.iter().try_for_each(|entry| check_picture(entry))
}

fn check_review(review: &ReviewChanges) -> Result<(), CreatorError> {
    if let Some(title) = &review.title {
        check_text(title, MAX_TITLE, "The title")?;
    }
    if let Some(description) = &review.description {
        check_text(description, MAX_DESCRIPTION, "The description")?;
    }
    if let Some(category) = &review.category {
        check_text(category, 64, "The category")?;
    }
    if let Some(Some(link)) = &review.donation_link
        && (link.len() > 500 || !link.starts_with("https://"))
    {
        return Err(CreatorError::bad_input(
            "Use a donation link that starts with https://.",
        ));
    }
    if let Some(Some(license)) = &review.license {
        check_text(license, 120, "The license")?;
    }
    if let Some(Some(video)) = &review.video
        && !is_valid_youtube_id(&video.video_id)
    {
        return Err(CreatorError::bad_input(
            "That is not a link to one YouTube video.",
        ));
    }
    let order = review.screenshots_order.as_deref().unwrap_or_default();
    check_order(order)?;
    let pending = review.pending_screenshots.as_deref().unwrap_or_default();
    if pending
        .iter()
        .any(|key| !is_pending_key(key) || !order.contains(key))
    {
        return Err(CreatorError::bad_input(
            "One of the new pictures can't be used. Take it out and add it again.",
        ));
    }
    Ok(())
}

pub(super) fn check_build(build: u64) -> Result<(), CreatorError> {
    // The biggest whole number the server's JSON can hold.
    if (1..=9_007_199_254_740_991).contains(&build) {
        Ok(())
    } else {
        Err(CreatorError::bad_input("Pick a game build."))
    }
}

async fn get<T: DeserializeOwned>(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    path: &str,
) -> Result<T, CreatorError> {
    server
        .as_creator(runtime, Method::GET, path, &[], Body::Empty, None)
        .await
}

/// `GET mods`: what the creator owns or co-owns.
pub async fn list(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
) -> Result<Vec<CreatorModSummary>, CreatorError> {
    let answer: Items<CreatorModSummary> = get(server, runtime, "mods").await?;
    Ok(answer.items)
}

/// `GET mods/:id`: one mod as it is now, ready to edit.
pub async fn open(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
) -> Result<OpenedMod, CreatorError> {
    let id = check_mod_id(mod_id)?;
    get(server, runtime, &format!("mods/{id}")).await
}

/// `POST mods/:id/save`: the part that is live at once and the part that is reviewed, both or
/// neither.
pub async fn save(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
    changes: &SaveChanges,
) -> Result<SavedMod, CreatorError> {
    let id = check_mod_id(mod_id)?;
    check_revision(&changes.revision)?;
    if let Some(direct) = &changes.direct {
        if direct
            .labels
            .iter()
            .flatten()
            .any(|label| !matches!(label.as_str(), "testing" | "updated"))
        {
            return Err(CreatorError::bad_input("That label can't be set here."));
        }
        if let Some(Some(link)) = &direct.source_url
            && !is_valid_source_url(link)
        {
            return Err(CreatorError::bad_input(
                "Use a GitHub, GitLab or Codeberg link to the source code.",
            ));
        }
    }
    if let Some(review) = &changes.review {
        check_review(review)?;
    }
    send(
        server,
        runtime,
        Method::POST,
        &format!("mods/{id}/save"),
        changes,
    )
    .await
}

/// `PATCH mods/:id/versions/:version`: notes, builds it does not work on, its game build.
pub async fn save_version(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
    version: &str,
    changes: &VersionChanges,
) -> Result<SavedMod, CreatorError> {
    let id = check_mod_id(mod_id)?;
    let version = check_version(version)?;
    check_revision(&changes.revision)?;
    if changes
        .notes
        .as_ref()
        .is_some_and(|notes| notes.chars().count() > MAX_NOTES)
    {
        return Err(CreatorError::bad_input(format!(
            "Version notes can have up to {MAX_NOTES} characters."
        )));
    }
    if let Some(builds) = &changes.not_working_on {
        if builds.len() > MAX_BUILDS {
            return Err(CreatorError::bad_input("That is too many game builds."));
        }
        builds.iter().try_for_each(|build| check_build(*build))?;
    }
    if let Some(Some(build)) = changes.not_working_from {
        check_build(build)?;
    }
    if let Some(build) = changes.game_build {
        check_build(build)?;
    }
    let path = format!("mods/{id}/versions/{version}");
    send(server, runtime, Method::PATCH, &path, changes).await
}

/// `PUT mods/:id/pictures`: which pictures the page has and their order. Trusted creators only.
pub async fn save_pictures(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
    revision: &str,
    order: &[String],
) -> Result<SavedMod, CreatorError> {
    #[derive(Serialize)]
    struct PicturesBody<'a> {
        revision: &'a str,
        order: &'a [String],
    }
    let id = check_mod_id(mod_id)?;
    check_revision(revision)?;
    check_order(order)?;
    send(
        server,
        runtime,
        Method::PUT,
        &format!("mods/{id}/pictures"),
        &PicturesBody { revision, order },
    )
    .await
}

pub(super) async fn send<B: Serialize, T: DeserializeOwned>(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    method: Method,
    path: &str,
    body: &B,
) -> Result<T, CreatorError> {
    server
        .as_creator(runtime, method, path, &[], Body::json(body)?, None)
        .await
}

/// `GET submissions`: what the creator sent and what became of it.
pub async fn list_submissions(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
) -> Result<Vec<CreatorSubmission>, CreatorError> {
    let answer: Items<CreatorSubmission> = get(server, runtime, "submissions").await?;
    Ok(answer.items)
}

/// `POST submissions/:id/cancel`: takes something back that is not live yet.
pub async fn cancel_submission(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    submission_id: &str,
) -> Result<(), CreatorError> {
    let id = check_id(submission_id)?;
    let path = format!("submissions/{id}/cancel");
    let _: super::types::Done = server
        .as_creator(runtime, Method::POST, &path, &[], Body::Empty, None)
        .await?;
    Ok(())
}

/// `GET builds`: the game builds Redline knows, newest first.
pub async fn builds(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
) -> Result<Vec<CreatorBuild>, CreatorError> {
    let answer: Items<CreatorBuild> = get(server, runtime, "builds").await?;
    Ok(answer.items)
}
