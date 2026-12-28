import type {
  OpenRhLastRun,
  OpenRhModule,
  OpenRhPatch,
  OpenRhSetting,
  OpenRhSettingsFile,
  OpenRhStatus,
  OpenRhValue,
} from "@/bridge/openrh";

/** The id of OpenRH's listing in the mods list (`openrh::LISTING_ID` in Rust). */
export const OPENRH_LISTING_ID = "openrh";

/**
 * How OpenRH can be had when it is not in the game folder: not listed yet, listed, or installed by
 * Redline and switched off as an overlay.
 */
export type OpenRhOffer = "none" | "install" | "switchOn";

/** `listed`: OpenRH is in the mods list. `overlayOn`: Redline's own copy; null without one. */
export function openRhOffer(listed: boolean, overlayOn: boolean | null): OpenRhOffer {
  if (overlayOn === false) return "switchOn";
  return listed ? "install" : "none";
}

export type LogLevel = "info" | "warning" | "error";
export type LogFilter = "all" | "warning" | "error";

export interface LogLine {
  /** Counts up for as long as one run is shown, so a row keeps its identity. */
  key: number;
  time: string;
  level: LogLevel;
  /** Who wrote it, such as `OpenRH`; empty for the loader itself. */
  source: string;
  text: string;
}

/** Most lines kept in the window; the rest are in the log file. */
export const MAX_LOG_LINES = 3000;

const TIME = /^\[(\d{2}:\d{2}:\d{2})(?:\.\d+)?\]\s?/;
const LEVEL = /^\[(WARNING|ERROR)\]\s?/;
const SOURCE = /^\[([^[\]]{1,60})\]\s?/;

/**
 * Adds raw log lines to the ones shown. Empty lines and rows of dashes are left out. A line
 * without a time belongs to the one before it (an error's stack), so it has that one's level.
 */
export function appendLogLines(shown: readonly LogLine[], raw: readonly string[]): LogLine[] {
  const out = [...shown];
  let key = (shown[shown.length - 1]?.key ?? -1) + 1;
  for (const line of raw) {
    let rest = line.trimEnd();
    const time = TIME.exec(rest);
    if (time) rest = rest.slice(time[0].length);
    if (/^[-=\s]*$/.test(rest)) continue;
    if (!time) {
      const level = out[out.length - 1]?.level ?? "info";
      out.push({ key: key++, time: "", level, source: "", text: rest });
      continue;
    }
    const level = LEVEL.exec(rest);
    if (level) rest = rest.slice(level[0].length);
    const source = SOURCE.exec(rest);
    if (source) rest = rest.slice(source[0].length);
    out.push({
      key: key++,
      time: time[1] ?? "",
      level: level ? (level[1] === "ERROR" ? "error" : "warning") : "info",
      source: source?.[1] ?? "",
      text: rest,
    });
  }
  return out.length > MAX_LOG_LINES ? out.slice(-MAX_LOG_LINES) : out;
}

export function filterLogLines(
  lines: readonly LogLine[],
  filter: LogFilter,
  query: string,
): LogLine[] {
  const wanted = query.trim().toLowerCase();
  return lines.filter(
    (line) =>
      (filter === "all" || line.level === "error" || line.level === filter) &&
      (wanted === "" ||
        line.text.toLowerCase().includes(wanted) ||
        line.source.toLowerCase().includes(wanted)),
  );
}

/** The lines as plain text, for pasting into a report. */
export function logText(lines: readonly LogLine[]): string {
  return lines
    .map((line) => {
      if (line.time === "") return line.text;
      const level = line.level === "info" ? "" : `[${line.level.toUpperCase()}] `;
      const source = line.source === "" ? "" : `[${line.source}] `;
      return `[${line.time}] ${level}${source}${line.text}`;
    })
    .join("\n");
}

const SHORT_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const SHORT_TIME = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });

/** `26 Dec, 21:18` on this PC's clock, or null for a text that is no date. */
export function formatRunDate(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return `${SHORT_DATE.format(date)}, ${SHORT_TIME.format(date)}`;
}

/** `2026-12-26_21-18-15.log` (the PC's own time) as `26 Dec, 21:18`. */
export function formatRunId(id: string): string {
  const parts = /^(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})/.exec(id);
  return (parts && formatRunDate(`${parts[1]}T${parts[2]}:${parts[3]}:00`)) ?? id;
}

/** True when OpenRH says nothing about this game build. Unknown builds are not judged. */
export function isUncheckedBuild(status: OpenRhStatus): boolean {
  return (
    status.gameBuild !== null &&
    status.checkedBuilds.length > 0 &&
    !status.checkedBuilds.includes(status.gameBuild)
  );
}

export type PatchLook = "on" | "off" | "broken";

export function patchLook(patch: OpenRhPatch): PatchLook {
  if (patch.state.startsWith("Applied")) return "on";
  return patch.state === "DisabledByConfig" ? "off" : "broken";
}

export interface ModuleGroup {
  id: string;
  name: string;
  version: string;
  author: string;
  /** `on`: it ran. `waiting`: it had nothing to do. `broken`: it did not start. */
  look: "on" | "waiting" | "broken";
  note: string | null;
  patches: OpenRhPatch[];
}

/** The last run's modules with their patches; patches of the loader itself come last. */
export function groupModules(run: OpenRhLastRun): ModuleGroup[] {
  const own = (id: string) => run.patches.filter((patch) => patch.moduleId === id);
  const look = (module: OpenRhModule): ModuleGroup["look"] =>
    module.status === "Active" ? "on" : module.status === "Dormant" ? "waiting" : "broken";
  const groups: ModuleGroup[] = run.modules.map((module) => ({
    id: module.id,
    name: module.name,
    version: module.version,
    author: module.author,
    look: look(module),
    note: module.note,
    patches: own(module.id),
  }));
  const known = new Set(run.modules.map((module) => module.id));
  const rest = run.patches.filter((patch) => !known.has(patch.moduleId));
  if (rest.length > 0) {
    groups.push({
      id: "openrh.core",
      name: "OpenRH itself",
      version: "",
      author: "",
      look: "on",
      note: null,
      patches: rest,
    });
  }
  return groups;
}

/** `example.pack.dev_menu_list` of `example.pack` as `Dev menu list`. */
export function patchName(patch: OpenRhPatch): string {
  const prefix = `${patch.moduleId}.`;
  const rest = patch.id.startsWith(prefix) ? patch.id.slice(prefix.length) : patch.id;
  return sentence(rest.replace(/[._-]+/g, " "));
}

/** `F18_TopSpeed` as `F18 top speed`. */
export function settingName(key: string): string {
  return sentence(
    key
      .replace(/_+/g, " ")
      .replace(/([a-z\d])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2"),
  );
}

function sentence(text: string): string {
  const words = text.trim().split(/\s+/);
  return words
    .map((word, index) => {
      if (/^[A-Z\d]+$/.test(word)) return word;
      const lower = word.toLowerCase();
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(" ");
}

/** What a typed text means for a setting of this kind; null when it is not a value for it. */
export function parseSettingText(current: OpenRhValue, text: string): OpenRhValue | null {
  const trimmed = text.trim();
  if (current.type === "text") return { type: "text", value: trimmed };
  if (current.type === "bool" || trimmed === "") return null;
  const number = Number(trimmed.replace(",", "."));
  if (!Number.isFinite(number)) return null;
  if (current.type === "int") {
    return Number.isSafeInteger(number) ? { type: "int", value: number } : null;
  }
  return { type: "float", value: number };
}

/** A number as a person would write it: the files hold 59.599998474121094 for 59.6. */
export function settingText(value: OpenRhValue): string {
  return value.type === "float" ? String(Number(value.value.toPrecision(6))) : String(value.value);
}

/** True when the text has every typed word, in any order. */
export function hasWords(text: string, query: string): boolean {
  const lower = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => lower.includes(word));
}

/** The settings whose name, help or file name has every typed word; files without one are left out. */
export function searchSettings(
  files: readonly OpenRhSettingsFile[],
  query: string,
  nameOf: (file: string) => string,
): OpenRhSettingsFile[] {
  return files
    .map((file) => ({
      ...file,
      settings: file.settings.filter((setting) => {
        const { name, help } = describeSetting(file.id, setting);
        return hasWords(`${nameOf(file.id)} ${name} ${help}`, query);
      }),
    }))
    .filter((file) => file.settings.length > 0);
}

/** True for a setting that holds a key, such as `SniperViewKey` or `F18_KeyGear`. */
export function isKeySetting(setting: OpenRhSetting): boolean {
  return setting.value.type === "text" && /Key$|_Key[A-Z]/.test(setting.key);
}

/** Only the overlay's key may be pressed together with Ctrl, Shift or Alt. */
export function allowsCombination(file: string): boolean {
  return file === "openrh.overlay";
}

/** The browser's key names that the game's keyboard (Unity's Input System) calls something else. */
const GAME_KEYS: Record<string, string> = {
  ArrowUp: "UpArrow",
  ArrowDown: "DownArrow",
  ArrowLeft: "LeftArrow",
  ArrowRight: "RightArrow",
  ShiftLeft: "LeftShift",
  ShiftRight: "RightShift",
  ControlLeft: "LeftCtrl",
  ControlRight: "RightCtrl",
  AltLeft: "LeftAlt",
  AltRight: "RightAlt",
  BracketLeft: "LeftBracket",
  BracketRight: "RightBracket",
  Equal: "Equals",
  NumpadAdd: "NumpadPlus",
  NumpadSubtract: "NumpadMinus",
  NumpadDecimal: "NumpadPeriod",
  NumpadEqual: "NumpadEquals",
};
const SAME_KEYS =
  /^(Digit\d|Numpad\d|F([1-9]|1[0-2])|Space|Enter|Tab|Backquote|Quote|Semicolon|Comma|Period|Slash|Backslash|Minus|Backspace|PageUp|PageDown|Home|End|Insert|Delete|CapsLock|NumLock|ScrollLock|Pause|NumpadEnter|NumpadDivide|NumpadMultiply)$/;

export interface PressedKey {
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * What OpenRH writes for a pressed key, such as `Backquote` or `Ctrl+Insert`. Null for a key it does
 * not know or that Windows needs itself (the overlay's own picker refuses the same ones).
 */
export function pressedKeyName(event: PressedKey, combination: boolean): string | null {
  const { code } = event;
  const isModifier = /^(Shift|Control|Alt)(Left|Right)$/.test(code);
  if (combination && isModifier) return null;
  const letter = /^Key([A-Z])$/.exec(code);
  const key = letter?.[1] ?? GAME_KEYS[code] ?? (SAME_KEYS.test(code) ? code : null);
  if (key === null || !combination) return key;
  if (event.altKey && /^(F4|Tab|Enter|Space)$/.test(key)) return null;
  return `${event.ctrlKey ? "Ctrl+" : ""}${event.shiftKey ? "Shift+" : ""}${event.altKey ? "Alt+" : ""}${key}`;
}

/** `Ctrl+Digit1` as `Ctrl + 1`. */
export function keyLabel(stored: string): string {
  if (stored.trim() === "") return "None";
  return stored
    .split("+")
    .map((part) => settingName(part.trim().replace(/^Digit(?=\d$)/, "")))
    .join(" + ");
}

/** A setting's name and help: Redline's own words where it has them, else the mod's. */
export function describeSetting(
  file: string,
  setting: OpenRhSetting,
): { name: string; help: string } {
  return (
    KNOWN_SETTINGS[`${file}/${setting.key}`] ?? {
      name: settingName(setting.key),
      help: setting.description,
    }
  );
}

/** Names and one-line help for the settings Redline knows. */
export const KNOWN_SETTINGS: Record<string, { name: string; help: string }> = {
  "core/AllowUncheckedBuildPatches": {
    name: "Run after a game update",
    help: "Patches that still fit run before OpenRH was checked on the new version.",
  },
  "loader/capture_player_logs": {
    name: "Show the game's own log",
    help: "Everything the game writes goes to the terminal too.",
  },
  "loader/debug_mode": {
    name: "Detailed log",
    help: "For finding a problem. The game starts slower.",
  },
  "loader/max_logs": { name: "Logs to keep", help: "Older ones are deleted by the loader." },
  "openrh.overlay/OverlayKey": { name: "Overlay key", help: "Opens OpenRH in the game." },
  "openrh.overlay/TextSize": { name: "Overlay text size", help: "1 is normal." },
};
