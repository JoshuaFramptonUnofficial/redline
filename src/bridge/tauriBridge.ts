import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { validateCatalogue } from "@/catalogue/validate";
import { tauriCreator } from "./tauriCreator";
import { tauriOpenRh, tauriVersions } from "./tauriOpenrh";
import type {
  AttachmentPreviewResult,
  Bridge,
  CacheStatus,
  CatalogueStatus,
  CleanCacheResult,
  ClipMediaResult,
  CloseGameResult,
  CloudSyncData,
  CloudSyncPushPayload,
  DefenderExceptionResult,
  DefenderPreference,
  DownloadCountsRecord,
  DraftAttachment,
  EditReportInput,
  FlagReportResult,
  FlushOutboxResult,
  FolderPickResult,
  GameFolderDetection,
  InstalledModsSnapshot,
  InstallModResult,
  InstallProgressEvent,
  LauncherSettings,
  LauncherUpdateDownload,
  LauncherUpdateStatus,
  LinuxLayout,
  MeTooResult,
  ModActionResult,
  MyReportsSnapshot,
  OverlayActionResult,
  OverlayFilesCheck,
  PagedBugReports,
  PausedDownloadInfo,
  PickAttachmentsResult,
  PlayerAccount,
  PlayerReportSummary,
  PlayerSupportSummary,
  PreparedLogSummary,
  QueuedSubmissionsSnapshot,
  SendQueuedResult,
  QueuedSupportRequest,
  ReportCountsRecord,
  SaveAttachmentResult,
  ScanFileResult,
  SetupSnapshot,
  SimilarBugReport,
  StartLoginResult,
  SubmitBugReportResult,
  SubmitSupportResult,
  SupportReplyResult,
  SupportThreadDetail,
  UpdatePreferences,
  WhereThingsAre,
  WinePrefixPickResult,
} from "./types";

// The catalogue's signature is checked on the Rust side, never here; this
// side only re-checks the shape of what crosses the bridge.

// The link's id reaches the interface two ways: an event while it is listening, and (once) the
// one that came with the start, which Rust holds until the interface says it is ready. The
// listeners come and go with the screens, so a link that arrives with none is kept for the next.
const OPEN_MOD_LINK_EVENT = "redline://open-mod-link";
const linkListeners = new Set<(modId: string) => void>();
let heldLink: string | null = null;
let linkStarted = false;

function deliverLink(modId: string): void {
  if (linkListeners.size === 0) {
    heldLink = modId;
    return;
  }
  for (const listener of [...linkListeners]) listener(modId);
}

function startLinkDelivery(): void {
  if (linkStarted) return;
  linkStarted = true;
  void (async () => {
    try {
      // Listen first, then say ready: Rust emits only after that, so no link is lost or doubled.
      await listen<string>(OPEN_MOD_LINK_EVENT, (event) => {
        if (typeof event.payload === "string") deliverLink(event.payload);
      });
      const waiting = await invoke<string | null>("deep_link_ready");
      if (typeof waiting === "string") deliverLink(waiting);
    } catch {
      linkStarted = false;
    }
  })();
}

// Asked for when it is used, not when this file loads: in a browser there is no window.
const own = () => getCurrentWindow();

function decodeBase64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function fetchCatalogueCommand(
  command: "get_catalogue" | "refresh_catalogue",
): Promise<CatalogueStatus> {
  try {
    const answer = await invoke<CatalogueStatus>(command);
    if (answer.state === "verified") {
      return {
        state: "verified",
        catalogue: validateCatalogue(answer.catalogue),
        stale: Boolean(answer.stale),
        expiredForDownloads: Boolean(answer.expiredForDownloads),
        offline: Boolean(answer.offline),
        source: answer.source,
      };
    }
    if (answer.state === "failed" && typeof answer.reason === "string") {
      return answer;
    }
    return { state: "failed", reason: "The mods list could not be read." };
  } catch (error) {
    // Command rejections from Rust arrive as plain strings; anything else is ours to describe.
    return {
      state: "failed",
      reason: typeof error === "string" ? error : "The mods list could not be read.",
    };
  }
}

export const tauriBridge: Bridge = {
  kind: "tauri",
  catalogue: () => fetchCatalogueCommand("get_catalogue"),
  refreshCatalogue: () => fetchCatalogueCommand("refresh_catalogue"),
  downloadCounts: () =>
    invoke<DownloadCountsRecord>("get_download_counts").catch(() => ({})),
  metrics: {
    pingLauncherOpen: () =>
      invoke<void>("ping_metrics", { event: "launcher_open", listingId: null }).catch(() => {}),
    pingModView: (listingId) =>
      invoke<void>("ping_metrics", { event: "mod_view", listingId }).catch(() => {}),
    pingFeature: (feature) =>
      invoke<void>("ping_metrics", { event: "feature_use", listingId: null, feature }).catch(
        () => {},
      ),
  },
  account: {
    getSession: () => invoke<PlayerAccount | null>("account_get_session").catch(() => null),
    startDiscordLogin: () => invoke<StartLoginResult>("account_start_discord_login"),
    cancelLogin: () => invoke<void>("account_cancel_login"),
    completeLogin: (code) => invoke<PlayerAccount>("account_complete_login", { code }),
    logout: () => invoke<void>("account_logout"),
    dismissPrompt: () => invoke<void>("account_dismiss_prompt"),
    onAuthCode(listener) {
      let disposed = false;
      const pending = listen<string>("redline://auth-code-link", (event) => {
        if (!disposed && typeof event.payload === "string") {
          listener(event.payload);
        }
      });
      return () => {
        disposed = true;
        void pending.then((unlisten) => unlisten());
      };
    },
    readyAuthDeepLink: () =>
      invoke<boolean>("auth_deep_link_ready").catch(() => false),
    pullSync: () => invoke<CloudSyncData>("account_pull_sync"),
    pushSync: (payload: CloudSyncPushPayload) =>
      invoke<CloudSyncData>("account_push_sync", { payload }),
    listReports: () => invoke<PlayerReportSummary[]>("account_list_reports"),
    editReport: (reportId: string, patch: EditReportInput) =>
      invoke<PlayerReportSummary>("account_edit_report", { reportId, patch }),
    deleteReport: (reportId: string) => invoke<void>("account_delete_report", { reportId }),
    listSupport: () => invoke<PlayerSupportSummary[]>("account_list_support"),
    getSupportThread: (ticketId: string) =>
      invoke<SupportThreadDetail>("account_get_support_thread", { ticketId }),
    replySupport: (ticketId: string, body: string) =>
      invoke<SupportReplyResult>("account_reply_support", { ticketId, body }),
  },
  creator: tauriCreator,
  favourites: {
    list: () => invoke<string[]>("get_favourites"),
    set: (modId, favourite) => invoke<string[]>("set_favourite", { modId, favourite }),
  },
  mods: {
    list: () => invoke<InstalledModsSnapshot>("list_installed_mods"),
    setEnabled: (modId, enabled) =>
      invoke<ModActionResult>("set_mod_enabled", { modId, enabled }),
    setManyEnabled: (modIds, enabled) =>
      invoke<ModActionResult>("set_mods_enabled", { modIds, enabled }),
    install: (modId, version, scanWithDefender, ignoreLowSpace) =>
      invoke<InstallModResult>("install_mod", {
        modId,
        version: version ?? null,
        scanWithDefender: scanWithDefender ?? null,
        ignoreLowSpace: ignoreLowSpace ?? null,
      }),
    installPack: (packId, partIds, scanWithDefender, ignoreLowSpace) =>
      invoke<InstallModResult>("install_pack", {
        packId,
        partIds,
        scanWithDefender: scanWithDefender ?? null,
        ignoreLowSpace: ignoreLowSpace ?? null,
      }),
    pauseInstall: (modId) => invoke<void>("pause_install", { modId }),
    listPausedDownloads: () =>
      invoke<PausedDownloadInfo[]>("list_paused_downloads").catch(() => []),
    cancelInstall: (modId) => invoke<void>("cancel_install", { modId }),
    remove: (modId) => invoke<ModActionResult>("remove_mod", { modId }),
    removeMany: (modIds) => invoke<ModActionResult>("remove_mods", { modIds }),
    openModsFolder: () => invoke<void>("open_mods_folder"),
    closeGame: () => invoke<CloseGameResult>("close_game"),
    launchGame: () => invoke<void>("launch_game"),
    defenderPreference: () => invoke<DefenderPreference>("get_defender_preference"),
    setDefenderPreference: (enabled) =>
      invoke<DefenderPreference>("set_defender_preference", { enabled }),
    scanFile: () => invoke<ScanFileResult>("scan_file"),
    updatePreferences: () => invoke<UpdatePreferences>("get_update_preferences"),
    setUpdatePreferences: (prefs) =>
      invoke<UpdatePreferences>("set_update_preferences", { prefs }),
    installTool: (toolId, version, defenderChoice, ignoreLowSpace) =>
      invoke<InstallModResult>("install_tool", {
        toolId,
        version,
        defenderChoice,
        ignoreLowSpace: ignoreLowSpace ?? null,
      }),
    openTool: (toolId) => invoke<void>("open_tool", { toolId }),
    openToolFolder: (toolId) => invoke<void>("open_tool_folder", { toolId }),
    removeTool: (toolId) => invoke<ModActionResult>("remove_tool", { toolId }),
    installOverlay: (overlayId, version, defenderChoice, enableAfter, ignoreLowSpace, automatic) =>
      invoke<InstallModResult>("install_overlay", {
        overlayId,
        version,
        defenderChoice,
        enableAfter,
        ignoreLowSpace: ignoreLowSpace ?? null,
        automatic: automatic ?? null,
      }),
    setOverlayEnabled: (overlayId, enabled) =>
      invoke<OverlayActionResult>("set_overlay_enabled", { overlayId, enabled }),
    removeOverlay: (overlayId) => invoke<OverlayActionResult>("remove_overlay", { overlayId }),
    overlayModifiedFiles: (overlayId) =>
      invoke<string[]>("overlay_modified_files", { overlayId }),
    checkOverlayFiles: (overlayId, repair) =>
      invoke<OverlayFilesCheck>("check_overlay_files", { overlayId, repair }),
    openOverlayFolder: () => invoke<void>("open_overlay_folder"),
    openSourceUrl: (listingId) => invoke<void>("open_listing_source_url", { listingId }),
    // Nothing found, or no way to look, is the same quiet answer: the section just stays hidden.
    detectGameFolderOverlays: () =>
      invoke<GameFolderDetection>("detect_game_folder_overlays").catch(
        (): GameFolderDetection => ({ matches: [], others: [] }),
      ),
    adoptDetectedOverlay: (listingId) =>
      invoke<OverlayActionResult>("adopt_detected_overlay", { listingId }),
    getDefenderExceptionFolders: (targets) =>
      invoke<string[]>("get_defender_exception_folders", { targets }),
    addDefenderException: (targets) =>
      invoke<DefenderExceptionResult>("add_defender_exception", { targets }),
    onModsHashed(listener) {
      let disposed = false;
      const pending = listen<null>("redline://mods-hashed", () => {
        if (!disposed) listener();
      });
      return () => {
        disposed = true;
        void pending.then((unlisten) => unlisten());
      };
    },
    onInstallProgress(listener) {
      let disposed = false;
      const pending = listen<InstallProgressEvent>("redline://install-progress", (event) => {
        if (!disposed) listener(event.payload);
      });
      return () => {
        disposed = true;
        void pending.then((unlisten) => unlisten());
      };
    },
  },
  reports: {
    list: (filter) => invoke<PagedBugReports>("list_bug_reports", { filter: filter ?? null }),
    counts: () => invoke<ReportCountsRecord>("get_report_counts").catch(() => ({})),
    findSimilar: (target, query, limit) =>
      invoke<SimilarBugReport[]>("find_similar_reports", {
        subject: target.subject,
        modId: target.subject === "mod" ? target.modId : null,
        query,
        limit: limit ?? null,
      }).catch(() => []),
    myReports: () => invoke<MyReportsSnapshot>("get_my_reports"),
    pickAttachments: (kind) => invoke<PickAttachmentsResult>("pick_report_attachments", { kind }),
    removeDraftAttachment: (attachmentId) =>
      invoke<DraftAttachment[]>("remove_draft_attachment", { attachmentId }),
    clearDraftAttachments: () => invoke<void>("clear_draft_attachments"),
    prepareRecentLog: () => invoke<PreparedLogSummary>("prepare_recent_log"),
    prepareLauncherLog: () => invoke<PreparedLogSummary>("prepare_launcher_log"),
    launcherVersion: () => invoke<string>("get_launcher_version").catch(() => "0.1.0"),
    submit: (input) => invoke<SubmitBugReportResult>("submit_bug_report", { input }),
    meToo: (reportId) => invoke<MeTooResult>("me_too_report", { reportId }),
    flag: (reportId, reason) => invoke<FlagReportResult>("flag_report", { reportId, reason }),
    getAttachmentPreview: (attachmentId) =>
      invoke<AttachmentPreviewResult | null>("get_report_attachment_preview", {
        attachmentId,
      }).catch(() => null),
    loadAttachmentPoster: (attachmentId) =>
      invoke<AttachmentPreviewResult | null>("load_report_attachment_poster", {
        attachmentId,
      }).catch(() => null),
    loadClip: (attachmentId) =>
      invoke<{ mimeType: string; base64: string } | null>("load_report_clip", {
        attachmentId,
      })
        .then((payload): ClipMediaResult | null => {
          if (
            !payload ||
            typeof payload.mimeType !== "string" ||
            typeof payload.base64 !== "string"
          ) {
            return null;
          }
          return {
            mimeType: payload.mimeType,
            bytes: decodeBase64ToBytes(payload.base64),
          };
        })
        .catch(() => null),
    saveAttachment: (attachmentId) =>
      invoke<SaveAttachmentResult>("save_report_attachment", { attachmentId }),
    flushOutbox: () => invoke<FlushOutboxResult>("flush_queued_submissions"),
    sendQueued: (queueId, turnstileToken) =>
      invoke<SendQueuedResult>("send_queued_report", { queueId, turnstileToken }),
    cancelQueued: (queueId) =>
      invoke<QueuedSubmissionsSnapshot>("cancel_queued_submission", { queueId }),
  },
  support: {
    submit: (input) => invoke<SubmitSupportResult>("submit_support_request", { input }),
    listQueued: () => invoke<QueuedSupportRequest[]>("list_queued_support_requests"),
    flushOutbox: () => invoke<FlushOutboxResult>("flush_queued_submissions"),
    sendQueued: (queueId, turnstileToken) =>
      invoke<SendQueuedResult>("send_queued_support", { queueId, turnstileToken }),
    cancelQueued: (queueId) =>
      invoke<QueuedSubmissionsSnapshot>("cancel_queued_submission", { queueId }),
  },
  setup: {
    state: () => invoke<SetupSnapshot>("get_setup_state"),
    acceptTerms: (crashReports) =>
      invoke<SetupSnapshot>("accept_terms", { crashReports }),
    setTheme: (theme) => invoke<SetupSnapshot>("set_theme", { theme }),
    setIntent: (intent) => invoke<SetupSnapshot>("set_intent", { intent }),
    pickGameFolder: () => invoke<FolderPickResult>("pick_game_folder"),
    confirmGameFolder: (manualBuild) =>
      invoke<SetupSnapshot>("confirm_game_folder", { manualBuild }),
    recheckGame: () => invoke<SetupSnapshot>("recheck_game"),
    ...(import.meta.env.DEV
      ? { resetFirstRun: () => invoke<SetupSnapshot>("reset_first_run") }
      : {}),
  },
  linux: {
    // Any failure reads as "not Linux": the interface then shows the Windows screens.
    detectLayout: (apply) =>
      invoke<LinuxLayout>("detect_linux_layout", { apply }).catch(
        (): LinuxLayout => ({
          status: "unsupported",
          gameFolder: null,
          source: null,
          build: null,
          prefix: null,
          dataDir: null,
          windowsPath: null,
          launchOptions: "",
        }),
      ),
    pickWinePrefix: () => invoke<WinePrefixPickResult>("pick_wine_prefix"),
    whereThingsAre: () => invoke<WhereThingsAre>("get_where_things_are"),
  },
  settings: {
    get: () => invoke<LauncherSettings>("get_launcher_settings"),
    set: (settings) => invoke<LauncherSettings>("set_launcher_settings", { settings }),
  },
  video: {
    open: (listingId) => invoke<void>("open_listing_video", { listingId }),
    embedId: (listingId) => invoke<string>("get_listing_video_id", { listingId }),
  },
  cache: {
    status: () => invoke<CacheStatus>("get_cache_status"),
    clean: () => invoke<CleanCacheResult>("clean_cache"),
  },
  updater: {
    // A missing server or key is an answer, not a failure: the interface shows "unavailable".
    check: () =>
      invoke<LauncherUpdateStatus>("check_launcher_update").catch(
        (error): LauncherUpdateStatus => ({
          state: "unavailable",
          reason: typeof error === "string" ? error : "Updates could not be checked.",
        }),
      ),
    download: () =>
      invoke<LauncherUpdateDownload>("download_launcher_update").catch(
        (error): LauncherUpdateDownload => ({
          outcome: "failed",
          reason: typeof error === "string" ? error : "The update could not be downloaded.",
        }),
      ),
    restartToInstall: () => invoke<void>("restart_to_install_update"),
    onProgress(listener) {
      let disposed = false;
      const pending = listen<{ percent: number }>("redline://update-progress", (event) => {
        if (!disposed) listener(event.payload.percent);
      });
      return () => {
        disposed = true;
        void pending.then((unlisten) => unlisten());
      };
    },
    onReady(listener) {
      let disposed = false;
      const pending = listen<LauncherUpdateStatus>("redline://update-ready", (event) => {
        if (!disposed) listener(event.payload);
      });
      return () => {
        disposed = true;
        void pending.then((unlisten) => unlisten());
      };
    },
  },
  openrh: tauriOpenRh,
  versions: tauriVersions,
  window: {
    // A window with a bar of its own has the system's buttons; one without has none.
    drawsButtons: async () => !(await own().isDecorated()),
    minimize: () => own().minimize(),
    toggleMaximize: () => own().toggleMaximize(),
    close: () => own().close(),
    maximized: () => own().isMaximized(),
    onMaximizedChange(listener) {
      const stopped = own().onResized(async () => {
        listener(await own().isMaximized());
      });
      return () => {
        void stopped.then((stop) => stop());
      };
    },
    async size() {
      const [inner, scale] = await Promise.all([own().innerSize(), own().scaleFactor()]);
      return { width: inner.width / scale, height: inner.height / scale };
    },
    onSizeChange(listener) {
      const stopped = own().onResized(() => listener());
      return () => {
        void stopped.then((stop) => stop());
      };
    },
    setUiScale: (factor) => invoke<void>("set_ui_scale", { factor }),
  },
  deepLink: {
    onOpenMod(listener) {
      linkListeners.add(listener);
      startLinkDelivery();
      if (heldLink !== null) {
        const waiting = heldLink;
        heldLink = null;
        queueMicrotask(() => deliverLink(waiting));
      }
      return () => {
        linkListeners.delete(listener);
      };
    },
  },
};
