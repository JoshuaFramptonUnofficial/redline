//! Creator tools: a creator edits their own mods from the launcher.
//!
//! Signing in to Redline changes nothing on a mod. A creator unlocks these tools first, with a
//! 2FA code or a second trip to Discord, and gets a separate creator session for it. Its token
//! lives in this module's memory only: never on disk, in a log, in an error or in an answer to
//! the interface. Closing Redline, signing out or the server ends it.
//!
//! The interface asks for named actions with checked plain fields. It never gives an address, a
//! token or a path.

pub mod api;
pub mod commands;
pub mod files;
pub mod mods;
pub mod reports;
pub mod session;
#[cfg(test)]
mod tests;
pub mod types;

pub use api::{CreatorError, CreatorServer};
pub use session::CreatorRuntime;

/// Emitted once each time an open creator session ends, whatever ended it. No payload.
pub const LOCKED_EVENT: &str = "redline://creator-locked";

/// Emitted while a mod file is sent, with [`types::UploadProgress`].
pub const UPLOAD_PROGRESS_EVENT: &str = "redline://creator-upload-progress";
