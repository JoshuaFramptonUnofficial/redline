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
      source?: "cache" | "dev";
    }
  | { state: "failed"; reason: string }
  | {
      state: "mock";
      catalogue: Catalogue;
      stale?: boolean;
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

export interface Bridge {
  /** "tauri" in the real app window, "mock" in a plain browser. */
  readonly kind: "tauri" | "mock";
  catalogue(): Promise<CatalogueStatus>;
  /** Re-checks the cached/signed catalogue (and fetches from the API once Plan 7 lands). */
  refreshCatalogue(): Promise<CatalogueStatus>;
  /** Persisted favourited listing IDs. */
  readonly favourites: FavouritesBridge;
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
