import { invoke } from "@tauri-apps/api/core";
import type { OpenRhBridge } from "./openrh";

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
