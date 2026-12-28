import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { OpenRhBridge, VersionJob, VersionsBridge } from "./openrh";

export const tauriOpenRh: OpenRhBridge = {
  status: () => invoke("openrh_status"),
  setEnabled: (enabled) => invoke("openrh_set_enabled", { enabled }),
  readLog: (run, offset, head) => invoke("openrh_read_log", { run, offset, head }),
  settings: () => invoke("openrh_settings"),
  setSetting: (file, section, key, value) =>
    invoke("openrh_set_setting", { file, section, key, value }),
  resetSettings: (file) => invoke("openrh_reset_settings", { file }),
  setConsoleWindow: (shown) => invoke("openrh_set_console_window", { shown }),
  setPatchEnabled: (patchId, enabled) => invoke("openrh_set_patch_enabled", { patchId, enabled }),
  openFolder: (folder) => invoke("openrh_open_folder", { which: folder }),
};

export const tauriVersions: VersionsBridge = {
  list: () => invoke("versions_list"),
  pickPlace: () => invoke("versions_pick_place"),
  keep: () => invoke("versions_keep"),
  cancel: () => invoke("versions_cancel"),
  addExisting: () => invoke("versions_add_existing"),
  check: (id) => invoke("versions_check", { id }),
  remove: (id) => invoke("versions_remove", { id }),
  rename: (id, name) => invoke("versions_rename", { id, name }),
  find: (id) => invoke("versions_find", { id }),
  select: (target) => invoke("versions_select", { target }),
  openFolder: (id) => invoke("versions_open_folder", { id }),
  openSaveCopies: () => invoke("versions_open_save_copies"),
  onProgress(listener) {
    let disposed = false;
    const pending = listen<VersionJob>("redline://version-progress", (event) => {
      if (!disposed) listener(event.payload);
    });
    return () => {
      disposed = true;
      void pending.then((unlisten) => unlisten());
    };
  },
};
