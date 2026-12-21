import type {
  CacheStatus,
  LauncherTheme,
  LauncherUpdateStatus,
  StartPage,
  UpdatePreferences,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { UI_SCALE_PERCENTS, type UiScaleSetting } from "@/lib/ui-scale";

export const THEME_OPTIONS: { id: LauncherTheme; label: string }[] = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
];

export function isLauncherTheme(value: string): value is LauncherTheme {
  return value === "dark" || value === "light";
}

export const LEGAL_LINKS: readonly { label: string; href: string }[] = [
  { label: "Terms of use", href: "https://wotwmods.download/terms/" },
  { label: "Privacy policy", href: "https://wotwmods.download/privacy/" },
  { label: "Creator terms", href: "https://wotwmods.download/creators/terms/" },
  { label: "Copyright & DMCA", href: "https://wotwmods.download/dmca/" },
];

export const START_PAGE_OPTIONS: { id: StartPage; label: string }[] = [
  { id: "home", label: "Home" },
  { id: "browse", label: "Browse" },
  { id: "my-mods", label: "My Mods" },
];

/** The "Interface size" choices: Auto, then the fixed percentages. */
export const UI_SCALE_OPTIONS: { id: UiScaleSetting; label: string }[] = [
  { id: "auto", label: "Auto" },
  ...UI_SCALE_PERCENTS.map((percent) => ({
    id: String(percent) as UiScaleSetting,
    label: `${percent}%`,
  })),
];

export function isStartPage(value: string): value is StartPage {
  return value === "home" || value === "browse" || value === "my-mods";
}

/** How full the PackageCache gauge is against the 10 GB line: 0 to 100, whole numbers. */
export function cacheGaugePercent(status: CacheStatus): number {
  if (status.thresholdBytes <= 0) return 0;
  const percent = Math.round((status.totalBytes / status.thresholdBytes) * 100);
  return Math.min(100, Math.max(0, percent));
}

/** What a packaged install (deb, rpm, AUR, Flatpak) is told: Redline cannot replace itself there. */
export const PACKAGED_UPDATE_TEXT =
  "A new version is out. Update it the way you installed Redline.";

/**
 * True when the download was refused because this copy came from a package manager. The Rust
 * updater says so in words ("Update it the way you installed it."); that is the only signal.
 */
export function isPackagedUpdateReason(reason: string): boolean {
  return /the way you installed/i.test(reason);
}

/** The one-line answer the Settings "Launcher updates" row shows. */
export function describeLauncherUpdate(
  status: LauncherUpdateStatus | null,
  launcherVersion: string,
  updateByHand = false,
): string {
  if (status === null) return `Redline ${launcherVersion}.`;
  switch (status.state) {
    case "upToDate":
      return `Redline ${launcherVersion}. No updates at this time.`;
    case "unavailable":
      return `Redline ${launcherVersion}. No updates at this time.`;
    case "available":
      if (updateByHand && !status.downloaded) return PACKAGED_UPDATE_TEXT;
      return status.downloaded
        ? `Redline ${status.version} is ready. Restart to install it.`
        : `Redline ${status.version} is available.`;
  }
}

export interface ModOverrideEntry {
  id: string;
  title: string;
  mode: "always" | "never";
}

/**
 * Mods set to Always or Never update, with their titles (the id when the listing is not in the
 * catalogue), sorted by title. Mods on the global setting are not listed.
 */
export function listModOverrides(
  prefs: UpdatePreferences,
  listings: readonly CatalogueListing[],
): ModOverrideEntry[] {
  const titles = new Map(listings.map((listing) => [listing.id, listing.title] as const));
  return Object.entries(prefs.perModOverrides)
    .map(([id, always]) => ({
      id,
      title: titles.get(id) ?? id,
      mode: always ? ("always" as const) : ("never" as const),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}
