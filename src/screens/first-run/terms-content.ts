export interface TermsSection {
  readonly id: string;
  readonly heading: string;
  readonly body: string;
}

export const FULL_TERMS_ADDRESS = "wotwmods.download/terms";

export const CRASH_REPORT_FIELDS =
  "launcher version, game build, error and stack";

export const TERMS_SECTIONS: readonly TermsSection[] = [
  {
    id: "writes",
    heading: "What Redline writes",
    body: "Saves its settings in %APPDATA%\\Redline, puts installed .wotwmod files in the game's Mods folder, and edits WotWMods\\profile.json when you switch mods on or off. Never modifies the game's own files.",
  },
  {
    id: "mods-and-tools",
    heading: "Mods and tools",
    body: "Mods are made by players and are not promised safe, working or lawful. A tool is a program made by players and is used at your own risk. A Defender scan finds known malware only and is not a promise that a mod is safe.",
  },
  {
    id: "network",
    heading: "What leaves this PC",
    body: "Fetches the signed mods list and downloads mods you choose. Bug reports and support messages are sent only when you submit them.",
  },
  {
    id: "younger-players",
    heading: "Younger players",
    body: "If you are under 16, ask a parent or guardian before installing mods or sending a report.",
  },
];
