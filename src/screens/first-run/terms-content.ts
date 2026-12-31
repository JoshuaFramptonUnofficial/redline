export interface TermsSection {
  readonly id: string;
  readonly heading: string;
  readonly body: string;
}

export interface LegalLink {
  readonly label: string;
  readonly href: string;
}

export const FULL_TERMS_ADDRESS = "wotwmods.download/terms";

export const LEGAL_NOTICE_LINKS: readonly LegalLink[] = [
  { label: "Terms of use", href: "https://wotwmods.download/terms/" },
  { label: "Privacy policy", href: "https://wotwmods.download/privacy/" },
  { label: "Creator terms", href: "https://wotwmods.download/creators/terms/" },
  { label: "Copyright & DMCA", href: "https://wotwmods.download/dmca/" },
];

export const CRASH_REPORT_FIELDS =
  "launcher version, game build, error and stack";

export const TERMS_SECTIONS: readonly TermsSection[] = [
  {
    id: "writes",
    heading: "What Redline writes",
    body: "Saves its settings in %APPDATA%\\Redline, puts installed .wotwmod files in the game's Mods folder, and edits WotWMods\\profile.json when you switch mods on or off. Game-folder overlays write only the files they declare; Redline never modifies the game's own files. If you keep a game version, it puts a full copy of the game (about 44 GB) in the folder you choose, and before it starts a kept version it copies your saves aside (the last 10 copies stay). On the OpenRH page it changes OpenRH's own settings, and switches it off by renaming one of its files.",
  },
  {
    id: "mods-and-tools",
    heading: "Mods, overlays and tools",
    body: "Mods, overlays and tools are made by players and are not promised safe, working or lawful. Tools and overlays are programs or game-folder add-ons used at your own risk. A Defender scan finds known malware only and is not a promise that a file is safe.",
  },
  {
    id: "network",
    heading: "What leaves this PC & privacy",
    body: "Fetches the signed mods list and downloads files you choose. Sends anonymous counts: that Redline was opened, which mod pages you view, and which parts of Redline you use that day, such as Play, Search or keeping a game version. You can turn these counts off in Settings. Bug reports and support messages are sent only when you submit them, using Cloudflare Turnstile to stop spam. Signing in with Discord is optional; if you do, your Discord name and avatar, favourites, loadouts and some settings are saved on our server. If you're a creator and use creator tools, the changes and files you send are saved on our server, and each use is logged for security.",
  },
  {
    id: "younger-players",
    heading: "Younger players",
    body: "If you are under 16, ask a parent or guardian before installing mods or sending a report.",
  },
];
