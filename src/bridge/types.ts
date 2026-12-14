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
