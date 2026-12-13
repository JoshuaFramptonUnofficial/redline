//! Redline's Rust side.
//!
//! The interface gets no plugin with file, network, shell or updater permissions
//! (FIRST-BUILD-SPEC F13). Every action is a command defined in this crate, and a
//! command takes an id, never a path or a web address.

pub mod catalogue;
mod window;

use serde::Serialize;

/// What the shell hands the interface when it asks for the mods list. The interface
/// only ever receives a catalogue that passed every check.
#[derive(Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
enum CatalogueStatus {
    /// A release build has no catalogue to check until the download and the cache
    /// exist (Plan 4), so until then only a developer build constructs this.
    #[cfg_attr(not(dev), allow(dead_code))]
    Verified {
        catalogue: catalogue::Catalogue,
    },
    Failed {
        reason: String,
    },
}

/// The mods list, checked before anything else sees it.
///
/// A developer build carries the test catalogue, signed with the public test key,
/// because there is no server yet. Any other build has no catalogue source until the
/// download and the cache exist (Plan 4), and never trusts the test key.
#[tauri::command]
fn get_catalogue() -> CatalogueStatus {
    #[cfg(dev)]
    {
        match test_catalogue() {
            Ok(catalogue) => CatalogueStatus::Verified { catalogue },
            Err(error) => CatalogueStatus::Failed {
                reason: error.to_string(),
            },
        }
    }
    #[cfg(not(dev))]
    {
        CatalogueStatus::Failed {
            reason: "The mods list is not available yet.".to_string(),
        }
    }
}

/// The test catalogue, put through the same check a downloaded one will get.
#[cfg(dev)]
fn test_catalogue() -> Result<catalogue::Catalogue, catalogue::CatalogueError> {
    use base64::Engine as _;

    const TEST_CATALOGUE: &str = include_str!("../../fixtures/catalogue/catalogue.json");
    const TEST_KEY: &str = include_str!("../../fixtures/catalogue/dev.pub");

    let bytes = base64::engine::general_purpose::STANDARD
        .decode(TEST_KEY.trim())
        .map_err(|_| catalogue::CatalogueError::BadSignature)?;
    let public_key: [u8; 32] = bytes
        .try_into()
        .map_err(|_| catalogue::CatalogueError::BadSignature)?;
    catalogue::parse_and_verify(
        TEST_CATALOGUE.as_bytes(),
        &catalogue::TrustedKey {
            key_id: "dev".to_string(),
            public_key,
        },
        None,
    )
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            window::create(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![get_catalogue])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
