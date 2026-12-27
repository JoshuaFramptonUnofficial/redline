/** The OpenRH page and kept game versions, as they cross the bridge (Rust: `openrh/`, `versions/`). */

/** `conflict`: both names of the loader file are there. `missing`: neither, or another program's. */
export type OpenRhSwitch = "on" | "off" | "conflict" | "missing";

export interface OpenRhModule {
  id: string;
  name: string;
  version: string;
  author: string;
  /** `Active`, `Dormant` or another word of the loader's. */
  status: string;
  note: string | null;
}

export interface OpenRhPatch {
  id: string;
  moduleId: string;
  /** `Applied`, `AppliedUncheckedBuild` or a `Disabled…` word. */
  state: string;
  reason: string | null;
}

/** What the last start with OpenRH did. */
export interface OpenRhLastRun {
  startedAtUtc: string;
  steamBuildId: number | null;
  modules: OpenRhModule[];
  legacyMelonMods: unknown[];
  patches: OpenRhPatch[];
}

/** One older log. The id is its file name, `2026-12-26_21-18-15.log`. */
export interface OpenRhLogRun {
  id: string;
  sizeBytes: number;
}

export interface OpenRhStatus {
  /** OpenRH's own files are in the game folder, whoever put them there. */
  found: boolean;
  switch: OpenRhSwitch;
  /** Other files that load MelonLoader too. With one there, "off" is not off. */
  otherLoaders: string[];
  version: string | null;
  checkedBuilds: number[];
  /** The build of the game version this is about. */
  gameBuild: number | null;
  /** The kept game version this is about; null for the Steam install. */
  versionName: string | null;
  gameRunning: boolean;
  /** The loader also opens its own window beside the game. */
  consoleWindow: boolean;
  disabledPatches: string[];
  lastRun: OpenRhLastRun | null;
  runs: OpenRhLogRun[];
}

/** The state after a change; `error` says why nothing changed. */
export interface OpenRhChange {
  error: string | null;
  status: OpenRhStatus;
}

export interface OpenRhLogChunk {
  /** Names the run the lines belong to; handed back with the next question. */
  head: string;
  offset: number;
  /** The lines replace what was shown before. */
  fresh: boolean;
  /** The beginning of a very long log was left out. */
  cut: boolean;
  lines: string[];
}

export type OpenRhValue =
  | { type: "bool"; value: boolean }
  | { type: "int"; value: number }
  | { type: "float"; value: number }
  | { type: "text"; value: string };

export interface OpenRhSetting {
  section: string;
  key: string;
  description: string;
  value: OpenRhValue;
}

/** `core`, `loader`, or a module by its id. */
export interface OpenRhSettingsFile {
  id: string;
  settings: OpenRhSetting[];
}

export type OpenRhFolder = "logs" | "mods" | "settings" | "sounds" | "loadingScreens";

/** Everything here is about the game version Play starts. No call takes a path (F13). */
export interface OpenRhBridge {
  status(): Promise<OpenRhStatus>;
  setEnabled(enabled: boolean): Promise<OpenRhChange>;
  /** What was written since `offset`; null when there is no log. `run` is `latest` or a run's id. */
  readLog(run: string, offset: number, head: string | null): Promise<OpenRhLogChunk | null>;
  settings(): Promise<OpenRhSettingsFile[]>;
  setSetting(
    file: string,
    section: string,
    key: string,
    value: OpenRhValue,
  ): Promise<OpenRhChange>;
  /** A mod's settings go back to normal; the loader writes its file again when the game closes. */
  resetSettings(file: string): Promise<OpenRhChange>;
  /** Also during play: the loader reads it only when the game starts. */
  setConsoleWindow(shown: boolean): Promise<OpenRhChange>;
  setPatchEnabled(patchId: string, enabled: boolean): Promise<OpenRhChange>;
  openFolder(folder: OpenRhFolder): Promise<void>;
}
