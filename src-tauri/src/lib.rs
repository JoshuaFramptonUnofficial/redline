//! Redline's Rust side.
//!
//! The interface gets no plugin with file, network, shell or updater permissions
//! (FIRST-BUILD-SPEC F13). Every action is a command defined in this crate, and a
//! command takes an id, never a path or a web address.

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
