//! Bug reports an admin answers or sorts from the launcher, about any mod or Redline itself.
//!
//! The requests carry the player's own sign-in; the server looks the admin up each time and
//! refuses everybody else. Hiding and deleting stay in the admin portal.

use reqwest::Method;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;

use super::api::Body;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::mods::check_id;
use super::mods::check_text;
use super::mods::check_version;
use super::types::CreatorReport;
use super::types::KnownKind;
use super::types::ReportResolution;
use super::types::ReportStatus;

const MAX_REPLY: usize = 4_000;
const MAX_REASON: usize = 300;

/// One change to a report, as the interface asks for it.
#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AdminReportChange {
    Status {
        status: ReportStatus,
        known_kind: Option<KnownKind>,
        fixed_in_version: Option<String>,
    },
    Resolution {
        resolution: Option<ReportResolution>,
        reason: Option<String>,
    },
    GameBug {
        value: bool,
    },
    Suggestion {
        value: bool,
    },
}

fn change_body(change: &AdminReportChange) -> Result<Value, CreatorError> {
    Ok(match change {
        AdminReportChange::Status {
            status: ReportStatus::Fixed,
            fixed_in_version,
            ..
        } => {
            let version = fixed_in_version.as_deref().map(check_version).transpose()?;
            json!({ "status": ReportStatus::Fixed, "fixedInVersion": version })
        }
        AdminReportChange::Status {
            status: ReportStatus::Known,
            known_kind,
            ..
        } => json!({
            "status": ReportStatus::Known,
            "knownKind": known_kind.unwrap_or(KnownKind::Accepted),
        }),
        AdminReportChange::Status { status, .. } => json!({ "status": status }),
        AdminReportChange::Resolution { resolution, reason } => {
            let reason = reason
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty() && resolution.is_some());
            if let Some(reason) = reason {
                check_text(reason, MAX_REASON, "The reason")?;
            }
            json!({ "resolution": resolution, "resolutionReason": reason })
        }
        AdminReportChange::GameBug { value } => json!({ "isGameBug": value }),
        AdminReportChange::Suggestion { value } => json!({ "isSuggestion": value }),
    })
}

/// `GET reports/:id`.
pub async fn open(server: &CreatorServer, report_id: &str) -> Result<CreatorReport, CreatorError> {
    let id = check_id(report_id)?;
    server
        .as_admin(Method::GET, &format!("reports/{id}"), Body::Empty)
        .await
}

/// `PATCH reports/:id`.
pub async fn change(
    server: &CreatorServer,
    report_id: &str,
    change: &AdminReportChange,
) -> Result<CreatorReport, CreatorError> {
    let id = check_id(report_id)?;
    let body = Body::json(&change_body(change)?)?;
    server
        .as_admin(Method::PATCH, &format!("reports/{id}"), body)
        .await
}

/// `PUT reports/:id/reply`: the public reply on a report about Redline itself, which replaces
/// the one that was there. A mod's report answers through its creator.
pub async fn reply(
    server: &CreatorServer,
    report_id: &str,
    text: &str,
) -> Result<CreatorReport, CreatorError> {
    let id = check_id(report_id)?;
    check_text(text, MAX_REPLY, "The reply")?;
    let body = Body::json(&json!({ "reply": text.trim() }))?;
    server
        .as_admin(Method::PUT, &format!("reports/{id}/reply"), body)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body(change: Value) -> Result<Value, CreatorError> {
        change_body(&serde_json::from_value(change).expect("a change"))
    }

    #[test]
    fn a_change_sends_only_its_own_fields() {
        assert_eq!(
            body(json!({ "kind": "status", "status": "open", "fixedInVersion": "1.0.0" })).unwrap(),
            json!({ "status": "open" })
        );
        assert_eq!(
            body(json!({ "kind": "status", "status": "known" })).unwrap(),
            json!({ "status": "known", "knownKind": "accepted" })
        );
        assert_eq!(
            body(json!({ "kind": "status", "status": "fixed", "fixedInVersion": "0.4.3" }))
                .unwrap(),
            json!({ "status": "fixed", "fixedInVersion": "0.4.3" })
        );
        assert_eq!(
            body(json!({ "kind": "resolution", "resolution": null, "reason": "x" })).unwrap(),
            json!({ "resolution": null, "resolutionReason": null })
        );
        assert_eq!(
            body(json!({ "kind": "gameBug", "value": true })).unwrap(),
            json!({ "isGameBug": true })
        );
    }

    #[test]
    fn nothing_else_gets_through() {
        for wrong in [
            json!({ "kind": "hidden", "value": true }),
            json!({ "kind": "gameBug", "value": true, "hidden": true }),
        ] {
            assert!(serde_json::from_value::<AdminReportChange>(wrong).is_err());
        }
        let long = "x".repeat(MAX_REASON + 1);
        assert!(
            body(json!({ "kind": "resolution", "resolution": "duplicate", "reason": long }))
                .is_err()
        );
    }
}
