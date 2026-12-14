// The seam between the interface and the rest of the app: screens only ever
// call a Bridge, never the Tauri API and never fetch, so the interface stays
// cheap to change later.

import type { Catalogue, GameBuild } from "@/catalogue/types";

/** `verified` and `mock` both carry a catalogue the bridge has already validated. */
export type CatalogueStatus =
  | {
      state: "verified";
      catalogue: Catalogue;
      /** True when the cached catalogue is older than the freshness window or loaded offline. */
      stale?: boolean;
      /** True when the cached catalogue is older than 30 days and downloads must wait (F8). */
      expiredForDownloads?: boolean;
      /** True when the last live API refresh could not reach the server and fell back to cache. */
      offline?: boolean;
      source?: "live" | "cache" | "dev";
    }
  | { state: "failed"; reason: string }
  | {
      state: "mock";
      catalogue: Catalogue;
      stale?: boolean;
      expiredForDownloads?: boolean;
      source?: "mock";
    };

/** A validated game folder and what Redline learned about its build. */
export interface GameFolderValid {
  /** Shown to the player in Inter; never sent back to Rust as a command argument. */
  folderDisplay: string;
  source: "steam" | "manual";
  /** For Steam installs, always read from the manifest; for manual installs, null until picked. */
  build: number | null;
  /** True only for a Steam install whose manifest shows an update waiting. */
  updateWaiting: boolean;
}

/** Current game-folder setup state reported by Rust on startup and after setup actions. */
export type GameState =
  | { status: "unset"; suggested: GameFolderValid | null }
  | { status: "missing"; folderDisplay: string }
  | ({ status: "ready" } & GameFolderValid);

/** Everything the interface needs to decide between First Run and the main window. */
export interface SetupSnapshot {
  termsVersion: number;
  termsAcceptedVersion: number;
  crashReports: boolean;
  game: GameState;
  /** Known game builds from the verified signed catalogue, newest first. */
  knownBuilds: GameBuild[];
}

/** Result of opening the native Windows folder picker in Rust. */
export type FolderPickResult =
  | { outcome: "cancelled" }
  | { outcome: "invalid"; folderDisplay: string; reason: string }
  | ({ outcome: "valid" } & GameFolderValid);

/** First-run and game-folder commands; none take a path from the interface (F13). */
export interface SetupBridge {
  state(): Promise<SetupSnapshot>;
  acceptTerms(crashReports: boolean): Promise<SetupSnapshot>;
  pickGameFolder(): Promise<FolderPickResult>;
  confirmGameFolder(manualBuild: number | null): Promise<SetupSnapshot>;
  recheckGame(): Promise<SetupSnapshot>;
  /** Developer builds only: clears saved setup state so First Run can be tried again. */
  resetFirstRun?(): Promise<SetupSnapshot>;
}

/** Persisted favourite mod IDs; commands take only a mod ID and boolean (F13). */
export interface FavouritesBridge {
  list(): Promise<string[]>;
  set(modId: string, favourite: boolean): Promise<string[]>;
}

/** One mod found on disk in `LocalLow\FlipSwitch Games\War of the Worlds\Mods`. */
export interface InstalledModInfo {
  /** Validated mod ID read from `mod.json`. */
  id: string;
  /** Display name from `mod.json` (falls back to `id`). */
  displayName: string;
  /** Version string from `mod.json`. */
  version: string;
  /** Author from `mod.json` (may be empty). */
  author: string;
  /** Slot from `mod.json` (e.g. "tripod", "creature", "sound"). */
  slot: string;
  /** Whether enabled in `WotWMods\profile.json`. */
  enabled: boolean;
  /** True only when Windows Defender checked this exact file clean on this PC. */
  scanned: boolean;
  /** File size in bytes (0 for unpacked folders). */
  sizeBytes: number;
  /** True when the mod is an unpacked folder rather than a `.wotwmod` archive. */
  isFolder: boolean;
}

/** Snapshot of installed mods and game runtime state read from disk. */
export interface InstalledModsSnapshot {
  mods: InstalledModInfo[];
  /** True while `War of the Worlds.exe` is running. */
  gameRunning: boolean;
  /** Non-null if `profile.json` had an unknown or corrupt shape and Redline refused to edit it. */
  profileError: string | null;
  /** Mod IDs present in both user `Mods\` and `<GameFolder>\Mods` (the game refuses duplicates). */
  duplicateIds: string[];
}

export type InstallStage = "downloading" | "verifying" | "scanning" | "installing";

/** Progress event emitted by Rust during `install_mod`. */
export interface InstallProgressEvent {
  modId: string;
  stage: InstallStage;
  /** Integer 0 to 100. */
  percent: number;
}

export type ModActionResult =
  | { outcome: "ok"; snapshot: InstalledModsSnapshot }
  | { outcome: "gameRunning"; snapshot: InstalledModsSnapshot }
  | { outcome: "error"; reason: string; snapshot: InstalledModsSnapshot };

export type InstallModResult =
  | {
      outcome: "installed";
      snapshot: InstalledModsSnapshot;
      scanned: boolean;
      /** Non-null when Defender could not run and the mod was installed without a shield. */
      defenderNotice: string | null;
    }
  | { outcome: "gameRunning"; snapshot: InstalledModsSnapshot }
  | { outcome: "cancelled"; snapshot: InstalledModsSnapshot }
  | { outcome: "failed"; reason: string; snapshot: InstalledModsSnapshot };

export interface DefenderPreference {
  /** True once the player has answered the first-download Defender prompt. */
  prompted: boolean;
  /** Whether downloads are scanned with Windows Defender (`MpCmdRun.exe`). */
  enabled: boolean;
}

/**
 * What "Scan a file…" (Settings) found. Defender finds known malware only and is never
 * called a promise of safety (CONCEPT.md section 2).
 */
export type ScanFileResult =
  | { outcome: "cancelled" }
  | { outcome: "clean"; fileName: string }
  | { outcome: "threat"; fileName: string }
  | { outcome: "unavailable"; fileName: string; reason: string };

/** Saved auto-update preferences (FIRST-BUILD-SPEC F6). */
export interface UpdatePreferences {
  /** Global opt-in auto-update switch (defaults false). */
  autoUpdateEnabled: boolean;
  /** Per-mod override: true = always auto-update, false = never auto-update. */
  perModOverrides: Record<string, boolean>;
  /** Opt-in warning that saves pin exact mod versions before updating or rolling back. */
  saveVersionWarning: boolean;
}

export type CloseGameResult =
  | { outcome: "closed" }
  | { outcome: "notRunning" }
  | { outcome: "stillRunning"; reason: string };

/** Mod installation, switching, removal, folder opening and Steam launch; zero paths or URLs (F13). */
export interface ModsBridge {
  list(): Promise<InstalledModsSnapshot>;
  setEnabled(modId: string, enabled: boolean): Promise<ModActionResult>;
  setManyEnabled(modIds: string[], enabled: boolean): Promise<ModActionResult>;
  install(
    modId: string,
    version?: string | null,
    scanWithDefender?: boolean | null,
  ): Promise<InstallModResult>;
  installPack(
    packId: string,
    partIds: string[],
    scanWithDefender?: boolean | null,
  ): Promise<InstallModResult>;
  cancelInstall(modId: string): Promise<void>;
  remove(modId: string): Promise<ModActionResult>;
  removeMany(modIds: string[]): Promise<ModActionResult>;
  openModsFolder(): Promise<void>;
  closeGame(): Promise<CloseGameResult>;
  launchGame(): Promise<void>;
  defenderPreference(): Promise<DefenderPreference>;
  setDefenderPreference(enabled: boolean): Promise<DefenderPreference>;
  /** Scans one `.wotwmod` or `.zip` the player picks, with nothing installed or removed. */
  scanFile(): Promise<ScanFileResult>;
  updatePreferences(): Promise<UpdatePreferences>;
  setUpdatePreferences(prefs: UpdatePreferences): Promise<UpdatePreferences>;
  onInstallProgress(listener: (event: InstallProgressEvent) => void): () => void;
}

/** Display-only download counts returned by the API (`GET /downloads/counts`). */
export interface DownloadCountSummary {
  total: number;
  recent7d: number;
  byVersion?: Record<string, number>;
}

export type DownloadCountsRecord = Record<string, DownloadCountSummary>;

export type ReportSubject = "mod" | "launcher";
export type ReportStatus = "open" | "known" | "fixed";
export type ReportKnownKind = "accepted" | "wont_fix";
export type ReportSort = "newest" | "oldest" | "me_too";

export type SimilarReportsTarget =
  | { subject: "mod"; modId: string }
  | { subject: "launcher" };

export interface PublicReportAttachment {
  id: string;
  kind: "image" | "clip";
  fileName: string;
  contentType: string;
  sizeBytes: number;
  url: string;
}

export interface BugReport {
  id: string;
  subject: ReportSubject;
  modId: string | null;
  launcherVersion: string | null;
  version: string | null;
  gameBuild: number | null;
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string | null;
  status: ReportStatus;
  knownKind: ReportKnownKind | null;
  fixedInVersion: string | null;
  isGameBug: boolean;
  notWorkingOnBuild: boolean;
  creatorReply: string | null;
  creatorReplyAt: string | null;
  meTooCount: number;
  createdAt: string;
  updatedAt: string;
  attachments: PublicReportAttachment[];
}

export interface PagedBugReports {
  items: BugReport[];
  total: number;
  page: number;
  pageSize: number;
  /** True when the server could not be reached and results could not be refreshed. */
  offline?: boolean;
}

export interface SimilarBugReport {
  id: string;
  title: string;
  status: ReportStatus;
  meTooCount: number;
  createdAt: string;
}

export interface ListReportsFilter {
  /** Filter by subject ("mod" or "launcher"). */
  subject?: ReportSubject | null;
  /** Single mod ID (mutually exclusive with `modIds`). */
  modId?: string | null;
  /** Multiple mod IDs (for example, installed mods). */
  modIds?: string[] | null;
  status?: ReportStatus | null;
  sort?: ReportSort;
  includeGameBugs?: boolean;
  page?: number;
  pageSize?: number;
}

export type ReportCountsRecord = Record<string, number>;

export interface DraftAttachment {
  /** Opaque Rust-generated ID; never a local filesystem path (F13). */
  id: string;
  kind: "image" | "clip";
  fileName: string;
  contentType: string;
  sizeBytes: number;
  /** Inline `data:` URI preview for images only (null for clips). */
  previewDataUrl: string | null;
}

export interface PickAttachmentsResult {
  attachments: DraftAttachment[];
  /** Non-null when one or more chosen files failed validation (wrong type, too large, over limit). */
  rejectedReason: string | null;
}

export interface LogRedactionCounts {
  usernames: number;
  steamIds: number;
  emails: number;
  ips: number;
}

export interface PreparedLogSummary {
  available: boolean;
  fileName: string | null;
  sizeBytes: number;
  lineCount: number;
  truncated: boolean;
  redactions: LogRedactionCounts;
  /** Scrubbed preview text for the player to inspect before sending. */
  previewText: string;
}

export interface SubmitBugReportInput {
  subject: ReportSubject;
  modId: string | null;
  launcherVersion?: string | null;
  version: string | null;
  gameBuild: number | null;
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string | null;
  notWorkingOnBuild: boolean;
  /** Opaque staged draft attachment IDs from `pickAttachments`. */
  attachmentIds: string[];
  /** Include the prepared scrubbed recent game log (private to creator and admin). */
  attachLog: boolean;
  /** Include the prepared scrubbed Redline launcher log (private to admin). */
  attachLauncherLog: boolean;
  /** Optional Cloudflare Turnstile verification token. */
  turnstileToken?: string | null;
}

export type SubmitBugReportResult =
  | {
      outcome: "submitted";
      id: string;
      status: "open";
      createdAt: string;
    }
  | {
      outcome: "queued";
      queueId: string;
      createdAt: string;
    }
  | {
      outcome: "turnstileRequired";
      message: string;
    }
  | {
      outcome: "rateLimited";
      message: string;
      retryAfterSecs: number | null;
    }
  | {
      outcome: "failed";
      message: string;
      requestId: string | null;
    };

export interface MeTooResult {
  reportId: string;
  meTooCount: number;
  alreadyCounted: boolean;
}

export type FlagReportResult =
  | { outcome: "flagged" }
  | { outcome: "rateLimited"; message: string; retryAfterSecs: number | null }
  | { outcome: "failed"; message: string };

export interface AttachmentPreviewResult {
  contentType: string;
  dataUrl: string;
}

export type SaveAttachmentResult =
  | { outcome: "saved"; fileName: string }
  | { outcome: "cancelled" }
  | { outcome: "failed"; message: string };

export interface QueuedBugReport {
  queueId: string;
  subject: ReportSubject;
  modId: string | null;
  launcherVersion: string | null;
  version: string | null;
  gameBuild: number | null;
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string | null;
  notWorkingOnBuild: boolean;
  attachmentCount: number;
  hasLog: boolean;
  hasLauncherLog: boolean;
  createdAt: string;
  lastError: string | null;
  needsVerification: boolean;
}

export interface MyReportsSnapshot {
  /** Live reports returned by `GET /reports/batch` for IDs stored on this PC. */
  reports: BugReport[];
  /** Locally queued offline reports waiting to send. */
  queued: QueuedBugReport[];
  /** Report IDs this PC has already clicked "Me too" on. */
  meTooIds: string[];
  /** Report IDs this PC has already flagged. */
  flaggedIds: string[];
  /** True when the server could not be reached to refresh live statuses. */
  offline: boolean;
}

export type SupportTopic =
  | "install"
  | "download"
  | "vpn_block"
  | "appeal"
  | "other";

export interface SubmitSupportInput {
  topic: SupportTopic;
  description: string;
  contact: string | null;
  turnstileToken?: string | null;
}

export type SubmitSupportResult =
  | {
      outcome: "submitted";
      id: string;
      status: "new";
      createdAt: string;
    }
  | {
      outcome: "queued";
      queueId: string;
      createdAt: string;
    }
  | {
      outcome: "turnstileRequired";
      message: string;
    }
  | {
      outcome: "rateLimited";
      message: string;
      retryAfterSecs: number | null;
    }
  | {
      outcome: "failed";
      message: string;
      requestId: string | null;
    };

export interface QueuedSupportRequest {
  queueId: string;
  topic: SupportTopic;
  description: string;
  contact: string | null;
  createdAt: string;
  lastError: string | null;
  needsVerification: boolean;
}

export interface QueuedSubmissionsSnapshot {
  reports: QueuedBugReport[];
  support: QueuedSupportRequest[];
}

export interface FlushOutboxResult {
  sentReports: number;
  sentSupport: number;
  remainingReports: QueuedBugReport[];
  remainingSupport: QueuedSupportRequest[];
}

/** Bug reports board, anonymous submission, attachments, log scrubbing and offline outbox (F9, F13). */
export interface ReportsBridge {
  list(filter?: ListReportsFilter): Promise<PagedBugReports>;
  counts(): Promise<ReportCountsRecord>;
  findSimilar(
    target: SimilarReportsTarget,
    query: string,
    limit?: number,
  ): Promise<SimilarBugReport[]>;
  myReports(): Promise<MyReportsSnapshot>;
  pickAttachments(kind: "image" | "clip"): Promise<PickAttachmentsResult>;
  removeDraftAttachment(attachmentId: string): Promise<DraftAttachment[]>;
  clearDraftAttachments(): Promise<void>;
  prepareRecentLog(): Promise<PreparedLogSummary>;
  prepareLauncherLog(): Promise<PreparedLogSummary>;
  launcherVersion(): Promise<string>;
  submit(input: SubmitBugReportInput): Promise<SubmitBugReportResult>;
  meToo(reportId: string): Promise<MeTooResult>;
  flag(reportId: string, reason: string): Promise<FlagReportResult>;
  getAttachmentPreview(attachmentId: string): Promise<AttachmentPreviewResult | null>;
  saveAttachment(attachmentId: string): Promise<SaveAttachmentResult>;
  flushOutbox(): Promise<FlushOutboxResult>;
  cancelQueued(queueId: string): Promise<QueuedSubmissionsSnapshot>;
}

/** Support form submission and offline outbox (F15, F13). */
export interface SupportBridge {
  submit(input: SubmitSupportInput): Promise<SubmitSupportResult>;
  listQueued(): Promise<QueuedSupportRequest[]>;
  flushOutbox(): Promise<FlushOutboxResult>;
  cancelQueued(queueId: string): Promise<QueuedSubmissionsSnapshot>;
}

export interface Bridge {
  /** "tauri" in the real app window, "mock" in a plain browser. */
  readonly kind: "tauri" | "mock";
  catalogue(): Promise<CatalogueStatus>;
  /** Fetches, verifies, and caches the signed catalogue from the API (falls back to cache offline). */
  refreshCatalogue(): Promise<CatalogueStatus>;
  /** Display-only download counts from the API; returns `{}` gracefully when offline. */
  downloadCounts(): Promise<DownloadCountsRecord>;
  /** Persisted favourited listing IDs. */
  readonly favourites: FavouritesBridge;
  /** Installed mods, switching, downloads, removal and Steam game launch. */
  readonly mods: ModsBridge;
  /** Bug reports board, submission, attachments, log scrubbing and offline queue. */
  readonly reports: ReportsBridge;
  /** Support request form and offline queue. */
  readonly support: SupportBridge;
  /** First-run terms, folder picker and game build detection. */
  readonly setup: SetupBridge;
  /** The window the interface is shown in. */
  readonly window: WindowBridge;
}

/** What the title bar needs of the window itself. */
export interface WindowBridge {
  /**
   * True when the title bar has to draw the window's buttons itself, because
   * the system draws none (docs/PLAN-02-THE-PARTS.md, D1).
   */
  drawsButtons(): Promise<boolean>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  /** True while the window fills the screen. The maximise button shows another glyph then. */
  maximized(): Promise<boolean>;
  /** Calls `listener` when the window is maximised or restored. Returns what stops the calls. */
  onMaximizedChange(listener: (maximized: boolean) => void): () => void;
}
