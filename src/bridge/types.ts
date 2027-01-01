// The seam between the interface and the rest of the app: screens only ever
// call a Bridge, never the Tauri API and never fetch, so the interface stays
// cheap to change later.

import type { Feature } from "@/count-use";
import type { Catalogue, GameBuild } from "@/catalogue/types";
import type { UiScaleSetting } from "@/lib/ui-scale";
import type { CreatorBridge } from "./creator";
import type { OpenRhBridge, VersionsBridge } from "./openrh";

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

export type LauncherTheme = "dark" | "light";
export type LauncherIntent = "playing" | "creating" | "research";

/** Everything the interface needs to decide between First Run and the main window. */
export interface SetupSnapshot {
  termsVersion: number;
  termsAcceptedVersion: number;
  crashReports: boolean;
  theme?: LauncherTheme;
  intent?: LauncherIntent | null;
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
  setTheme(theme: LauncherTheme): Promise<SetupSnapshot>;
  setIntent(intent: LauncherIntent | null): Promise<SetupSnapshot>;
  pickGameFolder(): Promise<FolderPickResult>;
  confirmGameFolder(manualBuild: number | null): Promise<SetupSnapshot>;
  recheckGame(): Promise<SetupSnapshot>;
  /** Developer builds only: clears saved setup state so First Run can be tried again. */
  resetFirstRun?(): Promise<SetupSnapshot>;
}

/** How far looking for the game's Wine prefix and data folder got (Linux). */
export type LinuxLayoutStatus = "found" | "neverRun" | "noPrefix" | "noGame" | "unsupported";

/** What looking for the game on Linux found. `unsupported` is the answer on Windows. Paths are for display only. */
export interface LinuxLayout {
  status: LinuxLayoutStatus;
  gameFolder: string | null;
  source: "steam" | "manual" | null;
  build: number | null;
  prefix: string | null;
  dataDir: string | null;
  /** The data folder as Windows writes it, for following mod authors' steps. */
  windowsPath: string | null;
  /** The Steam launch options line that overlays need under Wine. */
  launchOptions: string;
}

/** What the Wine prefix picker found. A found prefix is already remembered by Rust. */
export type WinePrefixPickResult =
  | { outcome: "cancelled" }
  | { outcome: "notAPrefix"; folderDisplay: string }
  | { outcome: "neverRun"; prefix: string }
  | { outcome: "found"; prefix: string; dataDir: string; windowsPath: string | null };

/** Where the game's files and Redline's own folders are (Settings, Linux). */
export interface WhereThingsAre {
  gameFolder: string | null;
  modsFolder: string | null;
  redlineConfigFolder: string | null;
  redlineDataFolder: string | null;
  windowsPath: string | null;
  launchOptions: string;
}

/** The Linux-only calls. On Windows `detectLayout` answers `unsupported` and the rest are not used. */
export interface LinuxBridge {
  /** With `apply` true a data folder found is remembered; false only looks. Takes no path (F13). */
  detectLayout(apply: boolean): Promise<LinuxLayout>;
  pickWinePrefix(): Promise<WinePrefixPickResult>;
  whereThingsAre(): Promise<WhereThingsAre>;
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
  /**
   * The mod file's own description from `mod.json`: plain text, at most 2000 characters, already
   * cleaned in Rust. Empty or absent when the file has none. Not store text: show it as text
   * only, with a "From the mod file" label.
   */
  description?: string;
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
  /**
   * SHA-256 (lower-case hex) of the `.wotwmod` file: the only thing the interface recognises a
   * mod by, since the id and name inside a file can be faked. Null or absent for an unpacked
   * folder and while the hash is still being worked out (`hashPending`).
   */
  sha256?: string | null;
  /**
   * True while Rust is still hashing this file in the background (files run up to 5 GB). The
   * interface shows the mod plainly, with no "Unknown mod" label, until `onModsHashed` fires.
   */
  hashPending?: boolean;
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
  /** Standalone tools unpacked under `%LOCALAPPDATA%\Redline\Tools`; they have no on/off switch. */
  tools: InstalledToolInfo[];
  /** Game-folder overlays Redline tracks by manifest; each can be switched on and off. */
  overlays: InstalledOverlayInfo[];
  /**
   * Packs installed through Redline (pack ids), written when a pack install finishes and
   * cleared when none of the pack's parts is left. A remembered pack keeps its tile.
   */
  installedPacks: string[];
}

/** One standalone tool installed by Redline. `id` is the catalogue listing id. */
export interface InstalledToolInfo {
  id: string;
  version: string;
  sizeBytes: number;
  /** The file Open starts, relative to the tool's folder; null when the creator named none. */
  startFile: string | null;
  /** True only when Defender scanned this exact archive clean on this PC. */
  scanned: boolean;
  /** True when the player added a Defender exclusion instead of scanning. */
  excludedDefender: boolean;
  installedAt: string;
}

/** One game-folder overlay (MelonLoader, ReShade and the like). `id` is the catalogue listing id. */
export interface InstalledOverlayInfo {
  id: string;
  version: string;
  /**
   * SHA-256 (lower-case hex) of the ZIP Redline installed, the same hash the catalogue lists as
   * that version's `bundleSha256`. An adopted overlay (version "unknown") holds a fingerprint
   * of its files instead, which is never a ZIP hash.
   */
  sha256: string;
  sizeBytes: number;
  enabled: boolean;
  scanned: boolean;
  excludedDefender: boolean;
  installedAt: string;
  fileCount: number;
}

/** One catalogue overlay found in the game folder that Redline does not manage yet. */
export interface DetectedOverlay {
  /** The catalogue listing id; title and creator come from the catalogue. */
  listingId: string;
  /** How many of its files were recognised. */
  fileCount: number;
}

/** A well-known overlay folder or file nothing explains. A fixed id and label, never a path. */
export interface OtherGameFolderItem {
  id: string;
  label: string;
}

/** What a read-only look at the game folder found (overlays put there by hand). */
export interface GameFolderDetection {
  matches: DetectedOverlay[];
  others: OtherGameFolderItem[];
}

export type InstallStage = "downloading" | "paused" | "verifying" | "scanning" | "installing";

/** Progress event emitted by Rust during `install_mod`. */
export interface InstallProgressEvent {
  modId: string;
  stage: InstallStage;
  /** Integer 0 to 100. */
  percent: number;
  /** Bytes downloaded so far when known. */
  bytesDone?: number;
  /** Total expected download size in bytes when known. */
  bytesTotal?: number;
}

/** A paused partial download kept on disk for resume across pauses and restarts. */
export interface PausedDownloadInfo {
  listingId: string;
  version: string;
  expectedSha256: string;
  totalBytes: number;
  downloadedBytes: number;
  percent: number;
  kind: string;
}

export type ModActionResult =
  | { outcome: "ok"; snapshot: InstalledModsSnapshot }
  | { outcome: "gameRunning"; snapshot: InstalledModsSnapshot }
  | { outcome: "error"; reason: string; snapshot: InstalledModsSnapshot };

/**
 * What Redline did with a file of an overlay that the player had changed: kept where it is (an
 * update whose new version has the same file), saved aside (an update whose file differs, or
 * that dropped it), saved into Redline's copy for the next switch-on (switch off), or kept in
 * the Overlays folder (remove).
 */
export type KeptFate = "keptInPlace" | "movedAside" | "savedForLater" | "keptCopy";

/** One changed file of an overlay and its fate. `path` is relative to the game folder. */
export interface OverlayKeptFile {
  path: string;
  fate: KeptFate;
}

/** What "Check files" on an overlay's page found. */
export interface OverlayFilesCheck {
  /** How many files the overlay has. */
  total: number;
  /** Gone, for example taken away by an antivirus program (game-folder paths). */
  missing: string[];
  /** Changed by the player; a repair never touches these. */
  changed: string[];
  /**
   * Redline's own copy lost some too: only a new download helps. With nothing in `missing`, that
   * copy is gone as a whole.
   */
  needsDownload: boolean;
}

/**
 * Switching an overlay on can also be refused: another enabled overlay owns one of its files.
 * Switching off or removing lists the player's changed files that were saved or kept.
 */
export type OverlayActionResult =
  | { outcome: "ok"; snapshot: InstalledModsSnapshot; keptFiles?: OverlayKeptFile[] }
  | { outcome: "gameRunning"; snapshot: InstalledModsSnapshot }
  | { outcome: "error"; reason: string; snapshot: InstalledModsSnapshot }
  /** `conflictWith`: the id of the overlay that is on and holds one of the files. */
  | {
      outcome: "conflict";
      reason: string;
      conflictWith?: string | null;
      snapshot: InstalledModsSnapshot;
    };

export type InstallModResult =
  | {
      outcome: "installed";
      snapshot: InstalledModsSnapshot;
      scanned: boolean;
      /** Non-null when Defender could not run and the mod was installed without a shield. */
      defenderNotice: string | null;
      /** Overlays only: the player's changed files an update kept or set aside. */
      keptFiles?: OverlayKeptFile[];
    }
  | { outcome: "gameRunning"; snapshot: InstalledModsSnapshot }
  | {
      outcome: "paused";
      downloadedBytes: number;
      totalBytes: number;
      percent: number;
      snapshot: InstalledModsSnapshot;
    }
  | { outcome: "cancelled"; snapshot: InstalledModsSnapshot }
  /** Less than twice the file's size is free on the destination drive (F10); nothing was written. */
  | {
      outcome: "lowDiskSpace";
      freeBytes: number;
      requiredBytes: number;
      snapshot: InstalledModsSnapshot;
    }
  /** `conflictWith`: the id of the overlay that is on and holds one of the files. */
  | {
      outcome: "conflict";
      reason: string;
      conflictWith?: string | null;
      snapshot: InstalledModsSnapshot;
    }
  /**
   * Automatic overlay updates only: a file the player changed would have to be moved aside, so
   * nothing was changed and the update waits for the player's own Update.
   */
  | { outcome: "waitingForPlayer"; reason: string; snapshot: InstalledModsSnapshot }
  /**
   * The elevated Defender exclusion did not complete, so nothing was downloaded.
   * `uacCancelled` is true when the player declined Windows's administrator prompt.
   */
  | {
      outcome: "defenderCancelled";
      reason: string;
      uacCancelled: boolean;
      snapshot: InstalledModsSnapshot;
    }
  | { outcome: "failed"; reason: string; snapshot: InstalledModsSnapshot };

/**
 * How the player answered the Tool/Overlay Defender heads-up: scan the download with Windows
 * Defender (`"scan"`), install right away without scanning (`"withoutScan"`), or legacy `"exception"`.
 */
export type DefenderChoice = "scan" | "withoutScan" | "exception";

/** What a Defender exclusion is for; Rust derives the folders itself (F13). */
export type DefenderExceptionTarget = { kind: "tool" | "overlay"; id: string };

export type DefenderExceptionResult =
  | { outcome: "added" }
  /** The player cancelled Windows's own administrator prompt: no exception was added. */
  | { outcome: "uacCancelled" }
  /** `folders` is only shown, in the by-hand steps. */
  | { outcome: "failed"; reason: string; folders?: string[] };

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
    ignoreLowSpace?: boolean,
  ): Promise<InstallModResult>;
  installPack(
    packId: string,
    partIds: string[],
    scanWithDefender?: boolean | null,
    ignoreLowSpace?: boolean,
  ): Promise<InstallModResult>;
  pauseInstall(modId: string): Promise<void>;
  listPausedDownloads(): Promise<PausedDownloadInfo[]>;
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
  /** Tools unpack to Redline's own folder and are never run by the install (F14). */
  installTool(
    toolId: string,
    version: string | null,
    defenderChoice: DefenderChoice,
    ignoreLowSpace?: boolean,
  ): Promise<InstallModResult>;
  openTool(toolId: string): Promise<void>;
  openToolFolder(toolId: string): Promise<void>;
  removeTool(toolId: string): Promise<ModActionResult>;
  /**
   * Overlays install switched off unless `enableAfter` (used for required dependencies). An
   * update of an overlay that is on keeps its state, and the result lists the player's changed
   * files it kept or set aside. `automatic` is the background update: it never asks, never runs
   * while the game does, and answers `waitingForPlayer` instead of moving a changed file aside.
   */
  installOverlay(
    overlayId: string,
    version: string | null,
    defenderChoice: DefenderChoice,
    enableAfter: boolean,
    ignoreLowSpace?: boolean,
    automatic?: boolean,
  ): Promise<InstallModResult>;
  setOverlayEnabled(overlayId: string, enabled: boolean): Promise<OverlayActionResult>;
  /** The player's changed files are kept in the Overlays folder and listed in the result. */
  removeOverlay(overlayId: string): Promise<OverlayActionResult>;
  /** Files of an installed overlay the player changed (game-folder paths); changes nothing. */
  overlayModifiedFiles(overlayId: string): Promise<string[]>;
  /**
   * Looks for files of an installed overlay that are gone. With `repair` the missing ones are put
   * back from Redline's own copy; what that copy lacks too is still `missing` in the answer.
   */
  checkOverlayFiles(overlayId: string, repair: boolean): Promise<OverlayFilesCheck>;
  openOverlayFolder(): Promise<void>;
  /** Opens a listing's allowlisted source code link in the player's browser (takes listing id only, F13). */
  openSourceUrl(listingId: string): Promise<void>;
  /** Looks (read only) for catalogue overlays dropped into the game folder by hand. */
  detectGameFolderOverlays(): Promise<GameFolderDetection>;
  /**
   * Takes over a detected overlay so Redline manages it like any other: its files are copied,
   * never moved, and it is recorded as on with the version "unknown". Needs the game closed.
   */
  adoptDetectedOverlay(listingId: string): Promise<OverlayActionResult>;
  /** Computes the exact folder paths for manual Windows Defender exclusions (no PowerShell or UAC). */
  getDefenderExceptionFolders(targets: DefenderExceptionTarget[]): Promise<string[]>;
  /** Asks Windows for administrator rights (UAC, once for all of them); may come back cancelled. */
  addDefenderException(targets: DefenderExceptionTarget[]): Promise<DefenderExceptionResult>;
  onInstallProgress(listener: (event: InstallProgressEvent) => void): () => void;
  /**
   * Fires when Rust has finished hashing some files that were pending in the last `list()`, so
   * the list should be read again.
   */
  onModsHashed(listener: () => void): () => void;
}

/** Display-only download counts returned by the API (`GET /downloads/counts`). */
export interface DownloadCountSummary {
  total: number;
  recent7d: number;
  byVersion?: Record<string, number>;
}

export type DownloadCountsRecord = Record<string, DownloadCountSummary>;

export type ReportSubject = "mod" | "launcher" | "suggestion";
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
  /** True when the server has re-encoded and sanitized the attachment for safe inline playback. */
  sanitized?: boolean;
  /** Optional relative poster thumbnail route (`"/attachments/:id/poster"`) for sanitized clips. */
  posterUrl?: string | null;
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
  /** An idea for the mod it names, not a bug. General suggestions have subject "suggestion". */
  isSuggestion?: boolean;
  notWorkingOnBuild: boolean;
  creatorReply: string | null;
  creatorReplyAt: string | null;
  adminReply?: string | null;
  adminReplyAt?: string | null;
  meTooCount: number;
  authorDisplayName?: string | null;
  editedAt?: string | null;
  isMine?: boolean;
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
  /** Filter by subject ("mod", "launcher" or "suggestion"). */
  subject?: ReportSubject | null;
  /** Single mod ID (mutually exclusive with `modIds`). */
  modId?: string | null;
  /** Multiple mod IDs (for example, installed mods). */
  modIds?: string[] | null;
  status?: ReportStatus | null;
  sort?: ReportSort;
  includeGameBugs?: boolean;
  /** Only suggestions: the general ones and the ones about a mod. */
  suggestionsOnly?: boolean;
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
  /** Mod reports only: an idea for the mod, sent without steps, logs or a not-working mark. */
  isSuggestion?: boolean;
  /** Opaque staged draft attachment IDs from `pickAttachments`. */
  attachmentIds: string[];
  /** Include the prepared scrubbed recent game log (private to creator and admin). */
  attachLog: boolean;
  /** Include the prepared scrubbed Redline launcher log (private to admin). */
  attachLauncherLog: boolean;
  /** When signed in, optionally display the player's Discord name on this report (default false). */
  showAuthorName?: boolean;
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

export interface ClipMediaResult {
  mimeType: string;
  bytes: Uint8Array;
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
  isSuggestion?: boolean;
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

/** How "Verify and send" of one queued item ended. */
export type SendQueuedOutcome =
  | "sent"
  | "needsVerification"
  | "rateLimited"
  | "unreachable"
  | "failed";

export interface SendQueuedResult {
  outcome: SendQueuedOutcome;
  /** A plain sentence when the item was not sent. */
  message: string | null;
  retryAfterSecs: number | null;
  /** The queue as it stands now. */
  snapshot: QueuedSubmissionsSnapshot;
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
  loadAttachmentPoster(attachmentId: string): Promise<AttachmentPreviewResult | null>;
  loadClip(attachmentId: string): Promise<ClipMediaResult | null>;
  saveAttachment(attachmentId: string): Promise<SaveAttachmentResult>;
  flushOutbox(): Promise<FlushOutboxResult>;
  cancelQueued(queueId: string): Promise<QueuedSubmissionsSnapshot>;
  /**
   * Sends one queued item with a fresh human-check token ("Verify and send"). The token is used
   * once, for this request only, and never stored.
   */
  sendQueued(queueId: string, turnstileToken: string): Promise<SendQueuedResult>;
}

/** Support form submission and offline outbox (F15, F13). */
export interface SupportBridge {
  submit(input: SubmitSupportInput): Promise<SubmitSupportResult>;
  listQueued(): Promise<QueuedSupportRequest[]>;
  flushOutbox(): Promise<FlushOutboxResult>;
  cancelQueued(queueId: string): Promise<QueuedSubmissionsSnapshot>;
  /**
   * Sends one queued item with a fresh human-check token ("Verify and send"). The token is used
   * once, for this request only, and never stored.
   */
  sendQueued(queueId: string, turnstileToken: string): Promise<SendQueuedResult>;
}

export type StartPage = "home" | "browse" | "my-mods";

/** Launcher options kept in `state.json` (F12); every one applies at once. */
export interface LauncherSettings {
  startPage: StartPage;
  /** The frosted-glass look; off draws plain panels. */
  glassEnabled: boolean;
  /** Opt-in: Redline clears unused PackageCache folders by itself (keeps current and previous). */
  cacheAutoClean: boolean;
  /** Opt-in crash reports. */
  crashReports: boolean;
  /**
   * On by default: a listing's video plays inside Redline (a frame from youtube-nocookie.com,
   * loaded only after the player presses play) instead of opening the browser. A settings file
   * without it reads as on; an explicit choice is kept.
   */
  videoInApp: boolean;
  /** Minimise Redline when Play starts the game; absent means off. */
  minimizeOnPlay?: boolean;
  /** The anonymous usage counts; absent means on. */
  usageCounts?: boolean;
  /**
   * Interface size: `"auto"` (follows the window's size) or a fixed percentage as text, one of
   * 90, 100, 110, 125, 150, 175, 200. A settings file without it reads as auto.
   */
  uiScale: UiScaleSetting;
  /** Interface colour theme (`"dark"` or `"light"`). Defaults to `"dark"`. */
  theme?: LauncherTheme;
  /** Local-only walkthrough answer (`"playing"`, `"creating"`, `"research"`, or `null`). */
  intent?: LauncherIntent | null;
  /** Download verified launcher updates in the background and ask before restarting. Defaults to `true`. */
  autoDownloadLauncherUpdates?: boolean;
  /** Launcher version the player chose to skip, if any. */
  skippedUpdateVersion?: string | null;
  /** True once the player dismissed (or completed) the one-time Discord sign-in prompt. */
  accountPromptDismissed?: boolean;
}

export interface SettingsBridge {
  get(): Promise<LauncherSettings>;
  set(settings: LauncherSettings): Promise<LauncherSettings>;
}

/** What the game's PackageCache folder holds (F10). */
export interface CacheStatus {
  /** False when the folder does not exist yet. */
  available: boolean;
  totalBytes: number;
  /** Bytes in verified folders that no installed mod uses. */
  reclaimableBytes: number;
  entryCount: number;
  reclaimableCount: number;
  thresholdBytes: number;
  /** True above 10 GB: Redline then offers a clean-up. */
  overThreshold: boolean;
}

export type CleanCacheResult =
  | { outcome: "cleaned"; freedBytes: number; removedCount: number; status: CacheStatus }
  | { outcome: "nothingToClean"; status?: CacheStatus }
  | { outcome: "gameRunning"; status?: CacheStatus }
  | { outcome: "error"; reason: string };

export interface CacheBridge {
  status(): Promise<CacheStatus>;
  clean(): Promise<CleanCacheResult>;
}

/** Answer of the launcher's own update check (F11); the check never throws for a missing server. */
export type LauncherUpdateStatus =
  | { state: "upToDate" }
  | { state: "unavailable"; reason: string }
  | {
      state: "available";
      version: string;
      notes: string;
      /** A security update the player cannot skip. */
      required: boolean;
      /** True once the installer is downloaded and waits for a restart. */
      downloaded: boolean;
    };

export type LauncherUpdateDownload =
  | { outcome: "ready"; version: string }
  | { outcome: "failed"; reason: string }
  | { outcome: "unavailable" };

export interface UpdaterBridge {
  check(): Promise<LauncherUpdateStatus>;
  download(): Promise<LauncherUpdateDownload>;
  /** Closes Redline and runs the downloaded installer. */
  restartToInstall(): Promise<void>;
  onProgress(listener: (percent: number) => void): () => void;
  /** Fires when a background-downloaded launcher update is verified and ready to install. */
  onReady(listener: (status: LauncherUpdateStatus) => void): () => void;
}

/** Privacy-friendly fire-and-forget usage pings (ephemeral daily token; no persistent user ID). */
export interface MetricsBridge {
  pingLauncherOpen(): Promise<void>;
  pingModView(listingId: string): Promise<void>;
  pingFeature(feature: Feature): Promise<void>;
}

/** Role badges linked to a signed-in Discord player account. */
export interface PlayerRoles {
  creator: boolean;
  admin: boolean;
}

/** Optional signed-in Discord player account summary. */
export interface PlayerAccount {
  id: string;
  discordId: string;
  displayName: string;
  avatarUrl: string | null;
  roles: PlayerRoles;
  createdAt: string;
}

export interface StartLoginResult {
  authorizeUrl: string;
  expiresAt: string;
}

/** A mod loadout synced by catalogue mod IDs only (never game files or local paths). */
export interface CloudLoadout {
  id: string;
  name: string;
  enabledModIds: string[];
  updatedAt: string;
}

/** Allowlisted non-path launcher preferences synced across PCs. */
export interface CloudPreferences {
  theme?: "dark" | "light";
  startPage?: "home" | "browse" | "myMods";
  textScale?: number;
  autoCheckUpdates?: boolean;
  autoDownloadUpdates?: boolean;
  modAutoUpdate?: "all" | "ask" | "off";
}

export interface CloudSyncData {
  favourites: string[];
  loadouts: CloudLoadout[];
  preferences: CloudPreferences;
  version: number;
  updatedAt: string | null;
}

export interface CloudSyncPushPayload {
  favourites: string[];
  loadouts: CloudLoadout[];
  preferences: CloudPreferences;
}

export interface PlayerReportSummary {
  id: string;
  subject: ReportSubject;
  modId: string | null;
  version: string | null;
  launcherVersion: string | null;
  gameBuild: number | null;
  title: string;
  description: string;
  steps: string;
  status: ReportStatus;
  knownKind: ReportKnownKind | null;
  fixedInVersion: string | null;
  isSuggestion?: boolean;
  showAuthorName: boolean;
  authorDisplayName: string | null;
  creatorReply: string | null;
  creatorReplyAt: string | null;
  adminReply: string | null;
  adminReplyAt: string | null;
  meTooCount: number;
  editedAt: string | null;
  createdAt: string;
  updatedAt: string;
  canEdit: boolean;
}

export interface EditReportInput {
  title?: string;
  description?: string;
  steps?: string;
  showAuthorName?: boolean;
  /** Turns a mod report into a suggestion for that mod, or back into a bug. */
  isSuggestion?: boolean;
}

export type SupportTicketStatus = "new" | "answered" | "closed";

export interface PlayerSupportSummary {
  id: string;
  topic: SupportTopic;
  subject: string;
  description: string;
  status: SupportTicketStatus;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  messageCount: number;
  lastReplyRole: "player" | "admin" | null;
  lastReplyAt: string | null;
}

export interface SupportThreadTicket {
  id: string;
  topic: SupportTopic;
  subject: string;
  description: string;
  contact: string | null;
  status: SupportTicketStatus;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface SupportThreadMessage {
  id: string;
  senderRole: "player" | "admin";
  senderName: string;
  body: string;
  createdAt: string;
}

export interface SupportThreadDetail {
  ticket: SupportThreadTicket;
  messages: SupportThreadMessage[];
}

export interface SupportReplyResult {
  message: SupportThreadMessage;
  status: SupportTicketStatus;
}

/** Optional Discord player account, cloud sync, report editing, and two-way support threads. */
export interface AccountBridge {
  getSession(): Promise<PlayerAccount | null>;
  startDiscordLogin(): Promise<StartLoginResult>;
  /** Stops waiting for the started sign-in. */
  cancelLogin(): Promise<void>;
  /** Finishes the sign-in this window started; without one it is refused. */
  completeLogin(code: string): Promise<PlayerAccount>;
  logout(): Promise<void>;
  dismissPrompt(): Promise<void>;
  /** Calls `listener` with the code from the browser's link, only while a sign-in is waiting. */
  onAuthCode(listener: (code: string) => void): () => void;
  /**
   * Says this window is listening. True, once, when Redline was started by a sign-in link: it was
   * closed during the sign-in, which has to be started again.
   */
  readyAuthDeepLink(): Promise<boolean>;
  pullSync(): Promise<CloudSyncData>;
  pushSync(payload: CloudSyncPushPayload): Promise<CloudSyncData>;
  listReports(): Promise<PlayerReportSummary[]>;
  editReport(reportId: string, patch: EditReportInput): Promise<PlayerReportSummary>;
  deleteReport(reportId: string): Promise<void>;
  listSupport(): Promise<PlayerSupportSummary[]>;
  getSupportThread(ticketId: string): Promise<SupportThreadDetail>;
  replySupport(ticketId: string, body: string): Promise<SupportReplyResult>;
}

export interface Bridge {
  /** "tauri" in the real app window, "mock" in a plain browser. */
  readonly kind: "tauri" | "mock";
  catalogue(): Promise<CatalogueStatus>;
  /** Fetches, verifies, and caches the signed catalogue from the API (falls back to cache offline). */
  refreshCatalogue(): Promise<CatalogueStatus>;
  /** Display-only download counts from the API; returns `{}` gracefully when offline. */
  downloadCounts(): Promise<DownloadCountsRecord>;
  /** Privacy-friendly launcher open and mod view pings. */
  readonly metrics: MetricsBridge;
  /** Optional Discord player account, cloud sync, report editing, and support conversations. */
  readonly account: AccountBridge;
  /** Creator tools: a creator edits their own mods. */
  readonly creator: CreatorBridge;
  /** Persisted favourited listing IDs. */
  readonly favourites: FavouritesBridge;
  /** Installed mods, switching, downloads, removal and Steam game launch. */
  readonly mods: ModsBridge;
  /** The OpenRH page: its switch, its log, its settings. */
  readonly openrh: OpenRhBridge;
  /** Kept copies of the game, and which one Play starts. */
  readonly versions: VersionsBridge;
  /** Bug reports board, submission, attachments, log scrubbing and offline queue. */
  readonly reports: ReportsBridge;
  /** Support request form and offline queue. */
  readonly support: SupportBridge;
  /** First-run terms, folder picker and game build detection. */
  readonly setup: SetupBridge;
  /** Finding the game's Wine prefix and the Linux folders; Windows answers `unsupported`. */
  readonly linux: LinuxBridge;
  /** Start page, frosted glass, cache auto-clean and crash reports (F12). */
  readonly settings: SettingsBridge;
  /** A listing's YouTube video: open in the browser, or the id for the in-Redline player. */
  readonly video: VideoBridge;
  /** PackageCache gauge and safe clean-up (F10). */
  readonly cache: CacheBridge;
  /** The launcher's own updates (F11). */
  readonly updater: UpdaterBridge;
  /** The window the interface is shown in. */
  readonly window: WindowBridge;
  /** The `wotwmods://mod/<id>` link: it only ever asks for one mod's page. */
  readonly deepLink: DeepLinkBridge;
}

/**
 * The `wotwmods://mod/<id>` link ("Open in Redline" on the website). Rust checks the link and
 * passes on only an id of the right shape; whether that id is in the signed catalogue, and may
 * be shown, is for the interface to decide. A link never installs, switches, removes or downloads
 * anything, never opens a web address and never carries a path or a token.
 */
export interface DeepLinkBridge {
  /**
   * Calls `listener` with the id from each link, also with the one Redline was started by (a cold
   * start), which is held until the first listener is there. Returns what stops the calls.
   */
  onOpenMod(listener: (modId: string) => void): () => void;
}

/**
 * A listing's YouTube video. Both calls take only the listing id: Rust finds the video in the
 * verified catalogue, so no web address ever comes from the interface.
 */
export interface VideoBridge {
  /** The default way: opens the video in the player's own browser. */
  open(listingId: string): Promise<void>;
  /**
   * The checked 11-character id for the in-Redline player. Refused while
   * `videoInApp` is off. The interface checks the pattern again before it builds the frame.
   */
  embedId(listingId: string): Promise<string>;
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
  /**
   * The window's size as the page would see it at zoom 1: the physical size divided by the
   * screen's scale. It does not change with the interface size, unlike `innerWidth`.
   */
  size(): Promise<{ width: number; height: number }>;
  /** Calls `listener` whenever the window is resized. Returns what stops the calls. */
  onSizeChange(listener: () => void): () => void;
  /** Zooms the whole interface (the webview) to `factor`; Rust keeps it between 0.75 and 2.5. */
  setUiScale(factor: number): Promise<void>;
}
