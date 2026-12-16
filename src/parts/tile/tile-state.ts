// An overlay (files in the game folder) switches on and off like a mod.
export type TileKind = "mod" | "pack" | "tool" | "overlay";

/** What is true of one mod on this PC. A tile is told this, never how to look (docs/PLAN-02-THE-PARTS.md D11). */
export interface TileState {
  installed: boolean;
  on: boolean;
  kind: TileKind;
  update: boolean;
  marked: boolean;
  needsNewerGame: boolean;
  /**
   * A pack with a required part that is not on this PC. Drawn like a creator's "not working"
   * mark (tape and the amber warning) with its own hover text.
   */
  missingParts?: boolean;
  /**
   * The installed version was pulled from the list as unsafe. Drawn like "not working" too,
   * with its own hover text.
   */
  pulledUnsafe?: boolean;
  installing: number | null;
  favourite: boolean;
  scanned: boolean;
  gameRunning: boolean;
}

export type TilePicture = "full" | "dimmed" | "grey";
export type TileMark = "shield" | "update" | "warning" | "missing" | "unsafe" | "lock";
export type TileStrip = "none" | "switch" | "lock";

export interface TileLook {
  picture: TilePicture;
  outline: boolean;
  tape: boolean;
  marks: TileMark[];
  strip: TileStrip;
  showVersion: boolean;
  progress: boolean;
}

export const TILE_HOVER: Record<
  TileMark | "gameRunning" | "favourite" | "favourited" | "updateButton",
  string
> = {
  shield: "Defender found nothing known on this PC; mods are made by players.",
  update: "A newer version works on your game.",
  warning: "The maker says this version does not work on your game.",
  missing: "Some parts of this mod are missing. Open it to install them.",
  unsafe: "This version was pulled as unsafe. Update or remove it.",
  lock: "Made for a newer game build than yours.",
  gameRunning: "Close the game first",
  favourite: "Favourite",
  favourited: "Favourited",
  updateButton: "Update to a newer version that works on your game.",
};

export function resolveTile(state: TileState): TileLook {
  // A tile made for a newer game is locked and overrides every other state,
  // including the green shield (DESIGN-LANGUAGE.md section 14).
  if (state.needsNewerGame) {
    return {
      picture: "grey",
      outline: false,
      tape: true,
      marks: ["lock"],
      strip: "none",
      showVersion: state.installed,
      progress: false,
    };
  }

  const installing = state.installing !== null;
  // Tools run outside the game and have no switch, so they never wear the on-outline.
  const hasSwitch = state.installed && state.kind !== "tool" && !installing;

  let picture: TilePicture;
  if (installing) {
    picture = "dimmed";
  } else if (!state.installed || state.kind === "tool") {
    picture = "full";
  } else {
    picture = state.on ? "full" : "dimmed";
  }

  const marks: TileMark[] = [];
  // Only a file on this PC can have been checked by Defender (FIRST-BUILD-SPEC.md F2).
  if (state.installed && state.scanned) marks.push("shield");
  if (state.update && !installing) marks.push("update");
  if (state.marked) marks.push("warning");
  if (state.missingParts) marks.push("missing");
  if (state.pulledUnsafe) marks.push("unsafe");

  const strip: TileStrip = hasSwitch ? (state.gameRunning ? "lock" : "switch") : "none";

  return {
    picture,
    outline: hasSwitch && state.on,
    tape: state.marked || Boolean(state.missingParts) || Boolean(state.pulledUnsafe),
    marks,
    strip,
    showVersion: state.installed && !installing,
    progress: installing,
  };
}

export function tileLabel(
  state: TileState,
  title: string,
  creator: string,
  version?: string,
): string {
  const look = resolveTile(state);
  const parts: string[] = [creator ? `${title} by ${creator}` : title];

  if (state.installed) {
    if (state.kind === "tool") {
      if (!look.progress) parts.push("installed");
    } else if (!look.progress && !state.needsNewerGame) {
      parts.push(state.on ? "on" : "off");
    }
  } else if (!look.progress) {
    parts.push("not installed");
  }

  if (look.showVersion && version) parts.push(`version ${version}`);
  if (look.marks.includes("update")) parts.push("update waiting");
  if (look.marks.includes("warning")) parts.push("not working on your game");
  if (look.marks.includes("missing")) parts.push("parts missing");
  if (look.marks.includes("unsafe")) parts.push("pulled as unsafe");
  if (look.marks.includes("lock")) parts.push("needs a newer game");
  if (look.progress) parts.push("installing");
  if (state.favourite) parts.push("favourite");

  return parts.join(", ");
}
