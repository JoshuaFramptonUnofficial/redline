import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  type AddedPictures,
  type CreatorBridge,
  type CreatorBuild,
  type CreatorModSummary,
  type CreatorReport,
  type CreatorStatus,
  type CreatorSubmission,
  type OpenedMod,
  type PickedModFile,
  type SavedMod,
  type UnlockedSession,
  type UploadProgress,
  type UploadResult,
  toCreatorError,
} from "./creator";

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (cause) {
    throw toCreatorError(cause);
  }
}

function subscribe<T>(event: string, listener: (payload: T) => void): () => void {
  let disposed = false;
  const pending = listen<T>(event, (message) => {
    if (!disposed) listener(message.payload);
  });
  return () => {
    disposed = true;
    void pending.then((unlisten) => unlisten());
  };
}

function changeAsAdmin(reportId: string, change: Record<string, unknown>): Promise<CreatorReport> {
  return call<CreatorReport>("admin_change_report", { reportId, change });
}

export const tauriCreator: CreatorBridge = {
  status: () => call<CreatorStatus>("creator_status"),
  open: () => call<UnlockedSession>("creator_open"),
  onLocked: (listener) => subscribe<unknown>("redline://creator-locked", () => listener()),

  listMods: () => call<CreatorModSummary[]>("creator_list_mods"),
  openMod: (modId) => call<OpenedMod>("creator_open_mod", { modId }),
  saveMod: (modId, changes) => call<SavedMod>("creator_save_mod", { modId, changes }),
  saveVersion: (modId, version, changes) =>
    call<SavedMod>("creator_save_version", { modId, version, changes }),
  savePictures: (modId, revision, order) =>
    call<SavedMod>("creator_save_pictures", { modId, revision, order }),
  addPictures: (room) => call<AddedPictures>("creator_add_pictures", { room }),

  pickModFile: (kind) => call<PickedModFile | null>("creator_pick_mod_file", { kind }),
  uploadModFile: (handle) => call<UploadResult>("creator_upload_mod_file", { handle }),
  onUploadProgress: (listener) =>
    subscribe<UploadProgress>("redline://creator-upload-progress", listener),
  controlUpload: (handle, wish) => call<void>("creator_control_upload", { handle, wish }),
  forgetModFile: () => call<void>("creator_forget_mod_file"),
  sendVersion: (modId, newVersion) =>
    call<CreatorSubmission>("creator_send_version", { modId, newVersion }),

  listSubmissions: () => call<CreatorSubmission[]>("creator_list_submissions"),
  cancelSubmission: (submissionId) => call<void>("creator_cancel_submission", { submissionId }),
  listBuilds: () => call<CreatorBuild[]>("creator_list_builds"),

  listReports: (modId) => call<CreatorReport[]>("creator_list_reports", { modId }),
  openReport: (reportId) => call<CreatorReport>("creator_open_report", { reportId }),
  replyReport: (reportId, reply) =>
    call<CreatorReport>("creator_reply_report", { reportId, reply }),
  setReportStatus: (reportId, change) =>
    call<CreatorReport>("creator_set_report_status", {
      reportId,
      status: change.status,
      knownKind: change.knownKind ?? null,
      fixedInVersion: change.fixedInVersion ?? null,
    }),
  setReportResolution: (reportId, resolution, reason) =>
    call<CreatorReport>("creator_set_report_resolution", {
      reportId,
      resolution,
      reason: reason ?? null,
    }),
  setReportGameBug: (reportId, isGameBug) =>
    call<CreatorReport>("creator_set_report_game_bug", { reportId, isGameBug }),
  setReportSuggestion: (reportId, isSuggestion) =>
    call<CreatorReport>("creator_set_report_suggestion", { reportId, isSuggestion }),

  admin: {
    openReport: (reportId) => call<CreatorReport>("admin_open_report", { reportId }),
    replyReport: (reportId, reply) =>
      call<CreatorReport>("admin_reply_report", { reportId, reply }),
    setReportStatus: (reportId, change) =>
      changeAsAdmin(reportId, { kind: "status", ...change }),
    setReportResolution: (reportId, resolution, reason) =>
      changeAsAdmin(reportId, { kind: "resolution", resolution, reason: reason ?? null }),
    setReportGameBug: (reportId, value) => changeAsAdmin(reportId, { kind: "gameBug", value }),
    setReportSuggestion: (reportId, value) =>
      changeAsAdmin(reportId, { kind: "suggestion", value }),
  },

  openPortal: () => call<void>("creator_open_portal"),
};
