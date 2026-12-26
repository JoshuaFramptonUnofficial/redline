//! Bug reports about the creator's own mods.

use reqwest::Method;
use serde::Serialize;

use super::api::Body;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::api::OFFLINE;
use super::mods::check_id;
use super::mods::check_mod_id;
use super::mods::check_text;
use super::mods::check_version;
use super::mods::send;
use super::session::CreatorRuntime;
use super::types::CreatorReport;
use super::types::Done;
use super::types::Items;
use super::types::KnownKind;
use super::types::ReportResolution;
use super::types::ReportStatus;

const MAX_REPLY: usize = 4_000;
const MAX_REASON: usize = 300;
const PAGE_SIZE: u32 = 100;

/// `GET reports` for one mod, newest first.
pub async fn list(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
) -> Result<Vec<CreatorReport>, CreatorError> {
    let id = check_mod_id(mod_id)?;
    let query = [
        ("listingId", id.to_string()),
        ("pageSize", PAGE_SIZE.to_string()),
    ];
    let answer: Items<CreatorReport> = server
        .as_creator(runtime, Method::GET, "reports", &query, Body::Empty, None)
        .await?;
    Ok(answer.items)
}

/// `GET reports/:id`.
pub async fn open(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
) -> Result<CreatorReport, CreatorError> {
    let id = check_id(report_id)?;
    server
        .as_creator(
            runtime,
            Method::GET,
            &format!("reports/{id}"),
            &[],
            Body::Empty,
            None,
        )
        .await
}

/// `POST reports/:id/reply`: one public answer per report.
pub async fn reply(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
    text: &str,
) -> Result<CreatorReport, CreatorError> {
    #[derive(Serialize)]
    struct ReplyBody<'a> {
        reply: &'a str,
    }
    let id = check_id(report_id)?;
    check_text(text, MAX_REPLY, "The reply")?;
    let reply = text.trim();
    act(
        server,
        runtime,
        Method::POST,
        id,
        "reply",
        &ReplyBody { reply },
    )
    .await
}

/// `PATCH reports/:id/status`: open (again), known or fixed.
pub async fn set_status(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
    status: ReportStatus,
    known_kind: Option<KnownKind>,
    fixed_in_version: Option<&str>,
) -> Result<CreatorReport, CreatorError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct StatusBody<'a> {
        status: ReportStatus,
        #[serde(skip_serializing_if = "Option::is_none")]
        known_kind: Option<KnownKind>,
        /// Only with `fixed`, where null means no version is named.
        #[serde(skip_serializing_if = "Option::is_none")]
        fixed_in_version: Option<Option<&'a str>>,
    }
    let id = check_id(report_id)?;
    let body = StatusBody {
        status,
        known_kind: known_kind.filter(|_| status == ReportStatus::Known),
        fixed_in_version: match status {
            ReportStatus::Fixed => Some(fixed_in_version.map(check_version).transpose()?),
            ReportStatus::Open | ReportStatus::Known => None,
        },
    };
    act(server, runtime, Method::PATCH, id, "status", &body).await
}

/// `reports/:id/resolution`: closes it as not a bug or a duplicate, or takes that back.
pub async fn set_resolution(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
    resolution: Option<ReportResolution>,
    reason: Option<&str>,
) -> Result<CreatorReport, CreatorError> {
    #[derive(Serialize)]
    struct ResolutionBody<'a> {
        resolution: Option<ReportResolution>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'a str>,
    }
    let id = check_id(report_id)?;
    let reason = reason
        .map(str::trim)
        .filter(|text| !text.is_empty() && resolution.is_some());
    if let Some(reason) = reason {
        check_text(reason, MAX_REASON, "The reason")?;
    }
    let body = ResolutionBody { resolution, reason };
    act(server, runtime, Method::PATCH, id, "resolution", &body).await
}

/// `reports/:id/game-bug`: the game does this without mods too.
pub async fn set_game_bug(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
    is_game_bug: bool,
) -> Result<CreatorReport, CreatorError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct GameBugBody {
        is_game_bug: bool,
    }
    let id = check_id(report_id)?;
    act(
        server,
        runtime,
        Method::PATCH,
        id,
        "game-bug",
        &GameBugBody { is_game_bug },
    )
    .await
}

/// `reports/:id/suggestion`: an idea for the mod, not a bug.
pub async fn set_suggestion(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    report_id: &str,
    is_suggestion: bool,
) -> Result<CreatorReport, CreatorError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct SuggestionBody {
        is_suggestion: bool,
    }
    let id = check_id(report_id)?;
    act(
        server,
        runtime,
        Method::PATCH,
        id,
        "suggestion",
        &SuggestionBody { is_suggestion },
    )
    .await
}

/// Changes a report, then reads it back: the answers differ per action, the report does not.
async fn act<B: Serialize>(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    method: Method,
    id: &str,
    action: &str,
    body: &B,
) -> Result<CreatorReport, CreatorError> {
    let path = format!("reports/{id}/{action}");
    let _: Done = send(server, runtime, method, &path, body).await?;
    open(server, runtime, id).await.map_err(|error| {
        if error.is(OFFLINE) {
            CreatorError::new(OFFLINE, "That is saved. Open the report again to see it.")
        } else {
            error
        }
    })
}
