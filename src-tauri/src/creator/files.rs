//! The mod file for a new version, and new pictures.
//!
//! The Windows picker runs in Rust and the path stays here: the interface gets a handle, a name
//! and a size. The file is only ever read, never run or unpacked.

use std::fs;
use std::io::Read as _;
use std::io::Seek as _;
use std::io::SeekFrom;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::atomic::AtomicU8;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::SystemTime;

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use reqwest::Method;
use serde::Deserialize;
use serde::Serialize;
use sha2::Digest as _;
use sha2::Sha256;

use super::api::Body;
use super::api::CreatorError;
use super::api::CreatorServer;
use super::api::LOCKED;
use super::api::OFFLINE;
use super::api::SIGNIN_REQUIRED;
use super::api::TOOLS_OFF;
use super::mods::MAX_NOTES;
use super::mods::MAX_PICTURES;
use super::mods::check_build;
use super::mods::check_id;
use super::mods::check_mod_id;
use super::mods::check_version;
use super::mods::send;
use super::session::CreatorRuntime;
use super::session::check_code;
use super::types::AddedPictures;
use super::types::CreatorProblem;
use super::types::CreatorSubmission;
use super::types::Done;
use super::types::ModFileKind;
use super::types::NewVersion;
use super::types::PendingPicture;
use super::types::PickedModFile;
use super::types::SentVersion;
use super::types::UploadControl;
use super::types::UploadOutcome;
use super::types::UploadProgress;
use super::types::UploadResult;
use crate::reports::attachments::MultipartFile;
use crate::reports::attachments::detect_image_format;
use crate::reports::attachments::encode_data_url;
use crate::reports::attachments::encode_multipart_form_data;
use crate::reports::attachments::sanitize_file_name;

const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const MAX_PART_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PARTS: u32 = 10_000;
const MAX_PICTURE_BYTES: u64 = 15 * 1024 * 1024;
const PART_TIMEOUT: Duration = Duration::from_secs(300);
const COMPLETE_TIMEOUT: Duration = Duration::from_secs(180);
const PICTURE_TIMEOUT: Duration = Duration::from_secs(120);
/// How often a waiting request looks whether the creator pressed Pause or Cancel.
const CONTROL_POLL: Duration = Duration::from_millis(200);
/// The pauses before the second and the third try of a part.
#[cfg(not(test))]
const RETRY_WAITS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];
#[cfg(test)]
const RETRY_WAITS: [Duration; 2] = [Duration::from_millis(1), Duration::from_millis(1)];

const RUN: u8 = 0;
const PAUSE: u8 = 1;
const CANCEL: u8 = 2;

/// The one file picked for a new version. A new pick replaces it.
#[derive(Default)]
pub struct PickedFiles {
    slot: Mutex<Option<Slot>>,
}

struct Slot {
    handle: String,
    control: Arc<AtomicU8>,
    /// `None` while an upload has it.
    file: Option<PickedFile>,
}

struct PickedFile {
    path: PathBuf,
    name: String,
    size: u64,
    modified: Option<SystemTime>,
    upload: Option<Upload>,
}

/// How far the server has the file. Kept through a pause, a lost connection and a lock.
struct Upload {
    id: String,
    part_size: u64,
    total_parts: u32,
    next_part: u32,
    /// Everything sent so far, to compare with what the server got.
    hasher: Sha256,
    finished: Option<Finished>,
}

#[derive(Clone)]
struct Finished {
    manifest_id: Option<String>,
    manifest_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadInfo {
    id: String,
    part_size_bytes: u64,
    total_parts: u32,
    #[serde(default)]
    received_parts: Vec<u32>,
    status: String,
    #[serde(default)]
    final_sha256: Option<String>,
    #[serde(default)]
    manifest_id: Option<String>,
    #[serde(default)]
    manifest_version: Option<String>,
}

fn gone() -> CreatorError {
    CreatorError::bad_input("Pick the file again.")
}

impl PickedFiles {
    fn slot(&self) -> MutexGuard<'_, Option<Slot>> {
        self.slot.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn take(&self, handle: &str) -> Result<(PickedFile, Arc<AtomicU8>), CreatorError> {
        let mut slot = self.slot();
        let slot = slot
            .as_mut()
            .filter(|slot| slot.handle == handle)
            .ok_or_else(gone)?;
        let file = slot
            .file
            .take()
            .ok_or_else(|| CreatorError::bad_input("This file is being sent already."))?;
        slot.control.store(RUN, Ordering::Release);
        Ok((file, Arc::clone(&slot.control)))
    }

    /// Gives the file back, unless another one was picked meanwhile.
    fn put_back(&self, handle: &str, file: PickedFile) {
        if let Some(slot) = self.slot().as_mut().filter(|slot| slot.handle == handle) {
            slot.file = Some(file);
        }
    }

    /// Asks a running upload to pause or stop. Does nothing when none is running.
    pub fn control(&self, handle: &str, wish: UploadControl) {
        if let Some(slot) = self
            .slot()
            .as_ref()
            .filter(|slot| slot.handle == handle && slot.file.is_none())
        {
            let wish = match wish {
                UploadControl::Pause => PAUSE,
                UploadControl::Cancel => CANCEL,
            };
            slot.control.store(wish, Ordering::Release);
        }
    }

    /// Forgets the picked file and returns the unfinished upload it leaves on the server. A
    /// running one stops by itself.
    fn clear(&self) -> Option<String> {
        let slot = self.slot().take()?;
        slot.control.store(CANCEL, Ordering::Release);
        slot.file?.upload.map(|upload| upload.id)
    }
}

/// Reads what the picked file is, without opening it.
pub fn describe(path: &Path, kind: ModFileKind) -> Result<(String, u64), CreatorError> {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if !extensions(kind).contains(&extension.as_str()) {
        return Err(CreatorError::bad_input(match kind {
            ModFileKind::Mod => "Pick a .wotwmod or .zip file.",
            ModFileKind::Overlay | ModFileKind::Tool => "Pick a .zip file.",
        }));
    }
    let size = fs::metadata(path)
        .ok()
        .filter(fs::Metadata::is_file)
        .map(|meta| meta.len())
        .ok_or_else(|| CreatorError::bad_input("That file can't be read."))?;
    if size == 0 {
        return Err(CreatorError::bad_input("That file is empty."));
    }
    if size > MAX_FILE_BYTES {
        return Err(CreatorError::bad_input("That file is over 5 GB."));
    }
    Ok((name, size))
}

pub fn extensions(kind: ModFileKind) -> &'static [&'static str] {
    match kind {
        ModFileKind::Mod => &["wotwmod", "zip"],
        ModFileKind::Overlay | ModFileKind::Tool => &["zip"],
    }
}

/// Keeps a picked file under a new handle, in place of an earlier one.
pub async fn keep(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    path: PathBuf,
    kind: ModFileKind,
) -> Result<PickedModFile, CreatorError> {
    let (name, size) = describe(&path, kind)?;
    let modified = modified_at(&path);
    let random = crate::platform::random_bytes::<16>().map_err(CreatorError::bad_input)?;
    let handle = URL_SAFE_NO_PAD.encode(random);
    forget(server, runtime).await;
    *runtime.files.slot() = Some(Slot {
        handle: handle.clone(),
        control: Arc::new(AtomicU8::new(RUN)),
        file: Some(PickedFile {
            path,
            name: name.clone(),
            size,
            modified,
            upload: None,
        }),
    });
    Ok(PickedModFile {
        handle,
        name,
        size_bytes: size,
    })
}

/// Lets go of the picked file and of what the server has of it.
pub async fn forget(server: &CreatorServer, runtime: &CreatorRuntime) {
    if let Some(id) = runtime.files.clear() {
        abort(server, runtime, &id).await;
    }
}

/// The same without telling the server: for signing out, where nothing may be sent any more.
pub fn forget_here(runtime: &CreatorRuntime) {
    let _ = runtime.files.clear();
}

/// `DELETE uploads/:id`. A failure is fine: the server throws unfinished uploads away itself.
async fn abort(server: &CreatorServer, runtime: &CreatorRuntime, id: &str) {
    let _: Result<Done, CreatorError> = server
        .as_creator(
            runtime,
            Method::DELETE,
            &format!("uploads/{id}"),
            &[],
            Body::Empty,
            None,
        )
        .await;
}

fn modified_at(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).and_then(|meta| meta.modified()).ok()
}

/// Sends the file, or goes on where it stopped. Calling it again after a pause or an error is
/// the retry; a file that is on the server already answers at once.
pub async fn upload(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    handle: &str,
    progress: &(dyn Fn(UploadProgress) + Send + Sync),
) -> Result<UploadResult, CreatorError> {
    let (mut file, control) = runtime.files.take(handle)?;
    let sending = Sending {
        server,
        runtime,
        handle,
        control: &control,
        progress,
    };
    let result = sending.run(&mut file).await;
    if matches!(&result, Ok(answer) if answer.outcome == UploadOutcome::Cancelled)
        && let Some(upload) = file.upload.take()
    {
        abort(server, runtime, &upload.id).await;
    }
    runtime.files.put_back(handle, file);
    result
}

struct Sending<'a> {
    server: &'a CreatorServer,
    runtime: &'a CreatorRuntime,
    handle: &'a str,
    control: &'a AtomicU8,
    progress: &'a (dyn Fn(UploadProgress) + Send + Sync),
}

fn stopped(outcome: UploadOutcome) -> UploadResult {
    UploadResult {
        outcome,
        manifest_id: None,
        manifest_version: None,
    }
}

impl Sending<'_> {
    fn wish(&self) -> Option<UploadOutcome> {
        match self.control.load(Ordering::Acquire) {
            PAUSE => Some(UploadOutcome::Paused),
            CANCEL => Some(UploadOutcome::Cancelled),
            _ => None,
        }
    }

    /// Waits for `work`, but gives up as soon as the creator pauses or cancels.
    async fn unless_stopped<T>(&self, work: impl Future<Output = T>) -> Result<T, UploadOutcome> {
        let mut work = std::pin::pin!(work);
        loop {
            if let Some(outcome) = self.wish() {
                return Err(outcome);
            }
            if let Ok(done) = tokio::time::timeout(CONTROL_POLL, work.as_mut()).await {
                return Ok(done);
            }
        }
    }

    fn tell(&self, file: &PickedFile, sent: u64) {
        (self.progress)(UploadProgress {
            handle: self.handle.to_string(),
            sent_bytes: sent.min(file.size),
            total_bytes: file.size,
        });
    }

    async fn run(&self, file: &mut PickedFile) -> Result<UploadResult, CreatorError> {
        if let Some(finished) = file.upload.as_ref().and_then(|u| u.finished.clone()) {
            return Ok(done(finished));
        }
        self.check_unchanged(file)?;
        self.resume_or_start(file).await?;
        loop {
            let upload = file.upload.as_ref().ok_or_else(CreatorError::unexpected)?;
            let number = upload.next_part;
            if number > upload.total_parts {
                break;
            }
            let offset = u64::from(number - 1) * upload.part_size;
            let length = upload.part_size.min(file.size - offset);
            self.tell(file, offset);
            let path = file.path.clone();
            let bytes = tokio::task::spawn_blocking(move || read_part(&path, offset, length))
                .await
                .map_err(|_| CreatorError::unexpected())?;
            self.check_unchanged(file)?;
            let bytes = bytes.map_err(|_| CreatorError::bad_input("That file can't be read."))?;
            let upload = file.upload.as_mut().ok_or_else(CreatorError::unexpected)?;
            if let Err(outcome) = self.send_part(&upload.id, number, &bytes).await? {
                return Ok(stopped(outcome));
            }
            upload.hasher.update(&bytes);
            upload.next_part += 1;
        }
        if let Some(outcome) = self.wish() {
            return Ok(stopped(outcome));
        }
        self.tell(file, file.size);
        self.complete(file).await
    }

    /// Goes on with the upload the server still has, or starts a new one.
    async fn resume_or_start(&self, file: &mut PickedFile) -> Result<(), CreatorError> {
        if let Some(upload) = &file.upload {
            let answer: Result<UploadInfo, CreatorError> = self
                .server
                .as_creator(
                    self.runtime,
                    Method::GET,
                    &format!("uploads/{}", upload.id),
                    &[],
                    Body::Empty,
                    None,
                )
                .await;
            match answer {
                Ok(info)
                    if info.status == "open"
                        && (1..upload.next_part).all(|n| info.received_parts.contains(&n)) =>
                {
                    return Ok(());
                }
                Err(error) if must_stop(&error) => return Err(error),
                // Expired, thrown away or not ours any more: send it from the beginning.
                _ => file.upload = None,
            }
        }

        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct StartBody<'a> {
            file_name: &'a str,
            declared_size_bytes: u64,
        }
        let name = short_name(&file.name);
        let info: UploadInfo = send(
            self.server,
            self.runtime,
            Method::POST,
            "uploads",
            &StartBody {
                file_name: &name,
                declared_size_bytes: file.size,
            },
        )
        .await?;
        let parts_fit = (1..=MAX_PART_BYTES).contains(&info.part_size_bytes)
            && info.total_parts <= MAX_PARTS
            && file.size.div_ceil(info.part_size_bytes) == u64::from(info.total_parts);
        if !parts_fit || check_id(&info.id).is_err() {
            return Err(CreatorError::unexpected());
        }
        file.upload = Some(Upload {
            id: info.id,
            part_size: info.part_size_bytes,
            total_parts: info.total_parts,
            next_part: 1,
            hasher: Sha256::new(),
            finished: None,
        });
        Ok(())
    }

    /// `PUT uploads/:id/parts/:n`, up to three times when the connection is the problem.
    async fn send_part(
        &self,
        upload_id: &str,
        number: u32,
        bytes: &[u8],
    ) -> Result<Result<(), UploadOutcome>, CreatorError> {
        let sha256 = hex(&Sha256::digest(bytes));
        let path = part_path(upload_id, number)?;
        let mut waits = RETRY_WAITS.iter();
        loop {
            let request = self.server.as_creator::<Done>(
                self.runtime,
                Method::PUT,
                &path,
                &[],
                Body::Raw {
                    content_type: "application/octet-stream".to_string(),
                    sha256: Some(sha256.clone()),
                    bytes: bytes.to_vec(),
                },
                Some(PART_TIMEOUT),
            );
            let error = match self.unless_stopped(request).await {
                Err(outcome) => return Ok(Err(outcome)),
                Ok(Ok(_)) => return Ok(Ok(())),
                Ok(Err(error)) => error,
            };
            let Some(wait) = waits.next().filter(|_| error.is(OFFLINE)) else {
                return Err(error);
            };
            if let Err(outcome) = self.unless_stopped(tokio::time::sleep(*wait)).await {
                return Ok(Err(outcome));
            }
        }
    }

    /// `POST uploads/:id/complete`, and the check that the server has exactly this file.
    async fn complete(&self, file: &mut PickedFile) -> Result<UploadResult, CreatorError> {
        let upload = file.upload.as_mut().ok_or_else(CreatorError::unexpected)?;
        let info: UploadInfo = self
            .server
            .as_creator(
                self.runtime,
                Method::POST,
                &format!("uploads/{}/complete", upload.id),
                &[],
                Body::Empty,
                Some(COMPLETE_TIMEOUT),
            )
            .await?;
        let ours = hex(&upload.hasher.clone().finalize());
        let same = info
            .final_sha256
            .as_deref()
            .is_some_and(|theirs| theirs.eq_ignore_ascii_case(&ours));
        if info.status != "completed" || !same {
            file.upload = None;
            return Err(CreatorError::new(
                "UPLOAD_DAMAGED",
                "The file did not arrive whole. Send it again.",
            ));
        }
        let finished = Finished {
            manifest_id: info.manifest_id,
            manifest_version: info.manifest_version,
        };
        upload.finished = Some(finished.clone());
        Ok(done(finished))
    }

    /// A file that was saved again halfway would arrive as a mix of two.
    fn check_unchanged(&self, file: &mut PickedFile) -> Result<(), CreatorError> {
        let meta = fs::metadata(&file.path).ok();
        let same = meta.is_some_and(|meta| {
            meta.is_file() && meta.len() == file.size && meta.modified().ok() == file.modified
        });
        if same {
            Ok(())
        } else {
            Err(CreatorError::new(
                "FILE_CHANGED",
                "The file changed since you picked it. Pick it again.",
            ))
        }
    }
}

fn done(finished: Finished) -> UploadResult {
    UploadResult {
        outcome: UploadOutcome::Done,
        manifest_id: finished.manifest_id,
        manifest_version: finished.manifest_version,
    }
}

/// These say nothing about the upload itself, so it is kept for the next try.
fn must_stop(error: &CreatorError) -> bool {
    error.is(OFFLINE) || error.is(LOCKED) || error.is(TOOLS_OFF) || error.is(SIGNIN_REQUIRED)
}

fn part_path(upload_id: &str, number: u32) -> Result<String, CreatorError> {
    let id = check_id(upload_id)?;
    if !(1..=MAX_PARTS).contains(&number) {
        return Err(CreatorError::bad_input("That part number is not valid."));
    }
    Ok(format!("uploads/{id}/parts/{number}"))
}

fn read_part(path: &Path, offset: u64, length: u64) -> std::io::Result<Vec<u8>> {
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = vec![0; usize::try_from(length).map_err(std::io::Error::other)?];
    file.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The server takes names up to 200 characters. A long one keeps its end, which has the type.
fn short_name(name: &str) -> String {
    let length = name.chars().count();
    name.chars().skip(length.saturating_sub(200)).collect()
}

/// `POST mods/:id/versions`: sends the uploaded file for review, or for the Trusted hold.
pub async fn send_version(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    mod_id: &str,
    new: &NewVersion,
) -> Result<CreatorSubmission, CreatorError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct VersionBody<'a> {
        version: &'a str,
        game_build: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        notes: Option<&'a str>,
        upload_session_id: &'a str,
        rights_confirmed: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<String>,
    }
    let id = check_mod_id(mod_id)?;
    let version = check_version(&new.version)?;
    check_build(new.game_build)?;
    let notes = new
        .notes
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty());
    if notes.is_some_and(|notes| notes.chars().count() > MAX_NOTES) {
        return Err(CreatorError::bad_input(format!(
            "Version notes can have up to {MAX_NOTES} characters."
        )));
    }
    if !new.rights_confirmed {
        return Err(CreatorError::bad_input(
            "Confirm that you may share this file.",
        ));
    }
    let code = new.code.as_deref().map(check_code).transpose()?;

    let (mut file, _) = runtime.files.take(&new.handle)?;
    let result = async {
        let upload = file
            .upload
            .as_ref()
            .filter(|upload| upload.finished.is_some())
            .ok_or_else(|| CreatorError::bad_input("Send the file first."))?;
        let answer: SentVersion = send(
            server,
            runtime,
            Method::POST,
            &format!("mods/{id}/versions"),
            &VersionBody {
                version,
                game_build: new.game_build,
                notes,
                upload_session_id: &upload.id,
                rights_confirmed: true,
                code,
            },
        )
        .await?;
        Ok(answer.submission)
    }
    .await;
    match &result {
        // The server has taken it over: there is nothing left to throw away.
        Ok(_) => {
            forget_here(runtime);
            return result;
        }
        // The server lost the file, so the next try has to send it again.
        Err(error) if error.code.starts_with("UPLOAD_") => file.upload = None,
        Err(_) => {}
    }
    runtime.files.put_back(&new.handle, file);
    result
}

/// `POST pictures` for each picked file. One that can't be used does not stop the others.
pub async fn add_pictures(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    paths: Vec<PathBuf>,
    room: usize,
) -> AddedPictures {
    let room = room.min(MAX_PICTURES);
    let mut added = AddedPictures::default();
    let mut problem = (paths.len() > room).then(|| {
        CreatorError::bad_input(format!(
            "A page has room for {MAX_PICTURES} pictures, so some were left out."
        ))
    });
    for path in paths.into_iter().take(room) {
        match add_picture(server, runtime, path).await {
            Ok(picture) => added.pictures.push(picture),
            Err(error) => {
                let stop = must_stop(&error);
                problem = Some(error);
                if stop {
                    break;
                }
            }
        }
    }
    added.problem = problem.map(|error| CreatorProblem {
        code: error.code,
        message: error.message,
    });
    added
}

async fn add_picture(
    server: &CreatorServer,
    runtime: &CreatorRuntime,
    path: PathBuf,
) -> Result<PendingPicture, CreatorError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PictureAnswer {
        pending_key: String,
    }
    let raw_name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let bytes = tokio::task::spawn_blocking(move || read_picture(&path))
        .await
        .map_err(|_| CreatorError::unexpected())??;
    let format = detect_image_format(&bytes)
        .ok_or_else(|| CreatorError::bad_input("Pictures must be PNG, JPEG or WebP."))?;
    let name = sanitize_file_name(&raw_name, Some(format.extension()));
    let preview_data_url = encode_data_url(format.content_type(), &bytes);
    let (content_type, body) = encode_multipart_form_data(
        &[],
        &[MultipartFile {
            field_name: "file".to_string(),
            file_name: name.clone(),
            content_type: format.content_type().to_string(),
            bytes,
        }],
    );
    let answer: PictureAnswer = server
        .as_creator(
            runtime,
            Method::POST,
            "pictures",
            &[],
            Body::Raw {
                content_type,
                sha256: None,
                bytes: body,
            },
            Some(PICTURE_TIMEOUT),
        )
        .await?;
    Ok(PendingPicture {
        key: answer.pending_key,
        name,
        preview_data_url,
    })
}

fn read_picture(path: &Path) -> Result<Vec<u8>, CreatorError> {
    let unreadable = |_| CreatorError::bad_input("That picture can't be read.");
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(unreadable)?
        .take(MAX_PICTURE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(unreadable)?;
    if bytes.len() as u64 > MAX_PICTURE_BYTES {
        return Err(CreatorError::bad_input("Pictures can be up to 15 MB."));
    }
    Ok(bytes)
}
