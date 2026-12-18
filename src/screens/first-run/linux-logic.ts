import type { LinuxLayout, WinePrefixPickResult } from "@/bridge/types";

// Words and small decisions for the Linux build (PLAN-16). Windows never reaches any of this:
// there the bridge answers `unsupported` and every screen stays as it was.

/** True when the bridge says this is a Linux system (it answers `unsupported` anywhere else). */
export function isLinuxLayout(layout: LinuxLayout | null): layout is LinuxLayout {
  return layout !== null && layout.status !== "unsupported";
}

/** The calm amber line for a layout that is not found yet, or null when there is nothing to say. */
export function describeLinuxLayout(layout: LinuxLayout): string | null {
  switch (layout.status) {
    case "neverRun":
      return "Start the game once so it makes its folder, then check again.";
    case "noPrefix":
      return "No Wine prefix found for this game. Choose the one it runs in.";
    case "noGame":
      return "No game found. Choose your War of the Worlds folder.";
    case "found":
    case "unsupported":
      return null;
  }
}

/** "Steam" or "Not from Steam", for the Found it card. */
export function describeLinuxSource(source: LinuxLayout["source"]): string | null {
  if (source === "steam") return "Steam";
  if (source === "manual") return "Not from Steam";
  return null;
}

/** What to say after the Wine prefix picker, or null when the player cancelled. */
export function describePrefixPick(result: WinePrefixPickResult): string | null {
  switch (result.outcome) {
    case "cancelled":
      return null;
    case "notAPrefix":
      return "That isn't a Wine prefix. Pick the folder that has drive_c in it.";
    case "neverRun":
      return "The game hasn't run in that prefix yet. Start it once, then try again.";
    case "found":
      return "Using that prefix.";
  }
}

/** The layout after the picker: a found prefix replaces the old one, a prefix the game never ran in too. */
export function applyPrefixPick(layout: LinuxLayout, result: WinePrefixPickResult): LinuxLayout {
  if (result.outcome === "found") {
    return {
      ...layout,
      status: "found",
      prefix: result.prefix,
      dataDir: result.dataDir,
      windowsPath: result.windowsPath,
    };
  }
  if (result.outcome === "neverRun") {
    return { ...layout, status: "neverRun", prefix: result.prefix, dataDir: null, windowsPath: null };
  }
  return layout;
}

/** The notice about Steam's launch options shows on Linux while any overlay is installed. */
export function showLaunchOptionsNotice(
  linux: boolean,
  launchOptions: string,
  overlayCount: number,
): boolean {
  return linux && launchOptions.length > 0 && overlayCount > 0;
}

export const LAUNCH_OPTIONS_SENTENCE =
  "Overlays like these need this in the game's Steam launch options (Steam > game > Properties > Launch Options).";

/** The notice for an install that was not scanned: Windows' own wording from Rust, or Linux's. */
export function defenderNoticeText(notice: string, linux: boolean): string {
  return linux ? "No virus scanner is built in on Linux, so this mod wasn't scanned." : notice;
}
