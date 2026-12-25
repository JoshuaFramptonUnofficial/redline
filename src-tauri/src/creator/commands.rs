//! The commands behind the bridge's `creator` actions. Each does one named thing with plain,
//! checked fields.

use tauri::Emitter as _;
use tauri::State;

use super::CreatorRuntime;
use super::UPLOAD_PROGRESS_EVENT;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::files;
use super::mods;
use super::reports;
use super::session;
use super::types::*;
use crate::account;
use crate::account::SignInRuntime;
use crate::account::WaitingFor;
use crate::catalogue::fetch::resolve_runtime_api;
use crate::logging;

type Answer<T> = Result<T, CreatorError>;

/// Where creators do what the launcher leaves to the Creator Portal.
const PORTAL_URL: &str = "https://creators.wotwmods.download";

pub fn server(app: &tauri::AppHandle) -> Answer<CreatorServer> {
    let config_dir = crate::state_dir(app).map_err(CreatorError::bad_input)?;
    let (api_base, policy) = resolve_runtime_api();
    Ok(CreatorServer {
        api_base,
        policy,
        config_dir,
    })
}

/// Called once when Redline closes.
pub fn lock_on_exit(app: &tauri::AppHandle) {
    use tauri::Manager as _;
    let runtime = app.state::<CreatorRuntime>();
    if runtime.unlocked().is_none() {
        return;
    }
    if let Ok(server) = server(app) {
        tauri::async_runtime::block_on(session::lock_on_exit(&server, &runtime));
    }
}

/// Logs that something happened and how it ended: never what was typed or answered.
fn log<T>(server: &CreatorServer, action: &str, result: &Answer<T>) {
    let outcome = match result {
        Ok(_) => "ok",
        Err(error) => error.code.as_str(),
    };
    logging::log_event(&server.config_dir, action, &[("outcome", outcome)]);
}

#[tauri::command]
pub async fn creator_status(
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorStatus> {
    session::status(&server(&app)?, &runtime).await
}

#[tauri::command]
pub async fn creator_unlock_with_code(
    code: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<UnlockedSession> {
    let server = server(&app)?;
    let result = session::unlock_with_code(&server, &runtime, &code).await;
    log(&server, "creator_unlock", &result);
    result
}

/// Opens Discord in the browser. The address is checked in Rust and never reaches the interface.
#[tauri::command]
pub async fn creator_start_discord_unlock(
    app: tauri::AppHandle,
    sign_in: State<'_, SignInRuntime>,
) -> Answer<()> {
    let address = session::start_discord_unlock(&server(&app)?, &sign_in).await?;
    account::open_authorize_url_in_browser(&address).map_err(|message| {
        sign_in.cancel(WaitingFor::CreatorUnlock);
        CreatorError::bad_input(message)
    })
}

#[tauri::command]
pub async fn creator_finish_discord_unlock(
    code: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
    sign_in: State<'_, SignInRuntime>,
) -> Answer<UnlockedSession> {
    let server = server(&app)?;
    let result = session::finish_discord_unlock(&server, &runtime, &sign_in, &code).await;
    log(&server, "creator_unlock", &result);
    result
}

#[tauri::command]
pub fn creator_cancel_discord_unlock(sign_in: State<'_, SignInRuntime>) {
    sign_in.cancel(WaitingFor::CreatorUnlock);
}

#[tauri::command]
pub async fn creator_lock(app: tauri::AppHandle, runtime: State<'_, CreatorRuntime>) -> Answer<()> {
    session::lock(&server(&app)?, &runtime).await;
    Ok(())
}

#[tauri::command]
pub async fn creator_list_mods(
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<Vec<CreatorModSummary>> {
    mods::list(&server(&app)?, &runtime).await
}

#[tauri::command]
pub async fn creator_open_mod(
    mod_id: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<OpenedMod> {
    mods::open(&server(&app)?, &runtime, &mod_id).await
}

#[tauri::command]
pub async fn creator_save_mod(
    mod_id: String,
    changes: SaveChanges,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<SavedMod> {
    let server = server(&app)?;
    let result = mods::save(&server, &runtime, &mod_id, &changes).await;
    log(&server, "creator_save_mod", &result);
    result
}

#[tauri::command]
pub async fn creator_save_version(
    mod_id: String,
    version: String,
    changes: VersionChanges,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<SavedMod> {
    let server = server(&app)?;
    let result = mods::save_version(&server, &runtime, &mod_id, &version, &changes).await;
    log(&server, "creator_save_version", &result);
    result
}

#[tauri::command]
pub async fn creator_save_pictures(
    mod_id: String,
    revision: String,
    order: Vec<String>,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<SavedMod> {
    let server = server(&app)?;
    let result = mods::save_pictures(&server, &runtime, &mod_id, &revision, &order).await;
    log(&server, "creator_save_pictures", &result);
    result
}

/// Opens the Windows picker for pictures and puts the picked ones on the server, waiting for a
/// save. `room` is how many the page still has room for.
#[tauri::command]
pub async fn creator_add_pictures(
    room: usize,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<AddedPictures> {
    let Some(picked) = rfd::AsyncFileDialog::new()
        .set_title("Choose pictures")
        .add_filter(
            "Pictures (PNG, JPEG, WebP)",
            &["png", "jpg", "jpeg", "webp"],
        )
        .set_parent(&window)
        .pick_files()
        .await
    else {
        return Ok(AddedPictures::default());
    };
    let paths = picked
        .iter()
        .map(|file| file.path().to_path_buf())
        .collect();
    Ok(files::add_pictures(&server(&app)?, &runtime, paths, room).await)
}

/// Opens the Windows picker for the file of a new version.
#[tauri::command]
pub async fn creator_pick_mod_file(
    kind: ModFileKind,
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<Option<PickedModFile>> {
    let Some(picked) = rfd::AsyncFileDialog::new()
        .set_title("Choose the new version")
        .add_filter("Mod files", files::extensions(kind))
        .set_parent(&window)
        .pick_file()
        .await
    else {
        return Ok(None);
    };
    files::keep(&server(&app)?, &runtime, picked.path().to_path_buf(), kind)
        .await
        .map(Some)
}

#[tauri::command]
pub async fn creator_upload_mod_file(
    handle: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<UploadResult> {
    let server = server(&app)?;
    let events = app.clone();
    let tell = move |progress: UploadProgress| {
        let _ = events.emit(UPLOAD_PROGRESS_EVENT, progress);
    };
    let result = files::upload(&server, &runtime, &handle, &tell).await;
    log(&server, "creator_upload", &result);
    result
}

#[tauri::command]
pub fn creator_control_upload(
    handle: String,
    wish: UploadControl,
    runtime: State<'_, CreatorRuntime>,
) {
    runtime.files.control(&handle, wish);
}

#[tauri::command]
pub async fn creator_forget_mod_file(
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<()> {
    files::forget(&server(&app)?, &runtime).await;
    Ok(())
}

#[tauri::command]
pub async fn creator_send_version(
    mod_id: String,
    new_version: NewVersion,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorSubmission> {
    let server = server(&app)?;
    let result = files::send_version(&server, &runtime, &mod_id, &new_version).await;
    log(&server, "creator_send_version", &result);
    result
}

#[tauri::command]
pub async fn creator_list_submissions(
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<Vec<CreatorSubmission>> {
    mods::list_submissions(&server(&app)?, &runtime).await
}

#[tauri::command]
pub async fn creator_cancel_submission(
    submission_id: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<()> {
    let server = server(&app)?;
    let result = mods::cancel_submission(&server, &runtime, &submission_id).await;
    log(&server, "creator_cancel_submission", &result);
    result
}

#[tauri::command]
pub async fn creator_list_builds(
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<Vec<CreatorBuild>> {
    mods::builds(&server(&app)?, &runtime).await
}

#[tauri::command]
pub async fn creator_list_reports(
    mod_id: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<Vec<CreatorReport>> {
    reports::list(&server(&app)?, &runtime, &mod_id).await
}

#[tauri::command]
pub async fn creator_open_report(
    report_id: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorReport> {
    reports::open(&server(&app)?, &runtime, &report_id).await
}

#[tauri::command]
pub async fn creator_reply_report(
    report_id: String,
    reply: String,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorReport> {
    let server = server(&app)?;
    let result = reports::reply(&server, &runtime, &report_id, &reply).await;
    log(&server, "creator_reply_report", &result);
    result
}

#[tauri::command]
pub async fn creator_set_report_status(
    report_id: String,
    status: ReportStatus,
    known_kind: Option<KnownKind>,
    fixed_in_version: Option<String>,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorReport> {
    let server = server(&app)?;
    let result = reports::set_status(
        &server,
        &runtime,
        &report_id,
        status,
        known_kind,
        fixed_in_version.as_deref(),
    )
    .await;
    log(&server, "creator_set_report_status", &result);
    result
}

#[tauri::command]
pub async fn creator_set_report_resolution(
    report_id: String,
    resolution: Option<ReportResolution>,
    reason: Option<String>,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorReport> {
    let server = server(&app)?;
    let result =
        reports::set_resolution(&server, &runtime, &report_id, resolution, reason.as_deref()).await;
    log(&server, "creator_set_report_resolution", &result);
    result
}

#[tauri::command]
pub async fn creator_set_report_game_bug(
    report_id: String,
    is_game_bug: bool,
    app: tauri::AppHandle,
    runtime: State<'_, CreatorRuntime>,
) -> Answer<CreatorReport> {
    let server = server(&app)?;
    let result = reports::set_game_bug(&server, &runtime, &report_id, is_game_bug).await;
    log(&server, "creator_set_report_game_bug", &result);
    result
}

/// Opens the Creator Portal in the browser. The address is fixed here.
#[tauri::command]
pub fn creator_open_portal() -> Answer<()> {
    account::open_authorize_url_in_browser(PORTAL_URL).map_err(CreatorError::bad_input)
}
