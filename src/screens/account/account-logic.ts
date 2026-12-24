import type {
  BugReport,
  CloudPreferences,
  LauncherSettings,
  PlayerReportSummary,
  StartPage,
  SupportTicketStatus,
  SupportTopic,
  UpdatePreferences,
} from "@/bridge/types";
import type { UiScaleSetting } from "@/lib/ui-scale";

export function getDisplayInitial(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) return "?";
  return trimmed.charAt(0).toUpperCase();
}

export function formatSyncTimestamp(iso: string | null): string {
  if (!iso) return "Not synced yet";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "Synced";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(parsed));
  } catch {
    return iso;
  }
}

export function formatSupportTopicLabel(topic: SupportTopic): string {
  switch (topic) {
    case "install":
      return "Install issue";
    case "download":
      return "Download issue";
    case "vpn_block":
      return "VPN or network block";
    case "appeal":
      return "Appeal";
    case "other":
      return "Other";
  }
}

export function formatSupportStatusLabel(status: SupportTicketStatus): string {
  switch (status) {
    case "new":
      return "New";
    case "answered":
      return "Answered";
    case "closed":
      return "Closed";
  }
}

const SCALE_TO_NUMBER: Record<string, number> = {
  "90": 0.9,
  "100": 1.0,
  "110": 1.1,
  "125": 1.25,
  "150": 1.5,
};

function mapStartPageToCloud(page: StartPage): "home" | "browse" | "myMods" {
  return page === "my-mods" ? "myMods" : page;
}

function mapStartPageFromCloud(
  page: "home" | "browse" | "myMods" | undefined,
  fallback: StartPage,
): StartPage {
  if (page === "myMods") return "my-mods";
  if (page === "home" || page === "browse") return page;
  return fallback;
}

function mapTextScaleFromCloud(
  scale: number | undefined,
  fallback: UiScaleSetting,
): UiScaleSetting {
  if (typeof scale !== "number" || !Number.isFinite(scale)) return fallback;
  const pct = Math.round(scale * 100);
  const candidates: Array<{ value: number; setting: UiScaleSetting }> = [
    { value: 90, setting: "90" },
    { value: 100, setting: "100" },
    { value: 110, setting: "110" },
    { value: 125, setting: "125" },
    { value: 150, setting: "150" },
  ];
  let best = candidates[0];
  let bestDiff = Math.abs(pct - best.value);
  for (const item of candidates) {
    const diff = Math.abs(pct - item.value);
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return bestDiff <= 15 ? best.setting : fallback;
}

/** Converts local launcher settings + update prefs to the strict allowlisted cloud preferences payload. */
export function localToCloudPreferences(
  settings: LauncherSettings,
  updatePrefs: UpdatePreferences,
): CloudPreferences {
  const prefs: CloudPreferences = {
    theme: settings.theme === "light" ? "light" : "dark",
    startPage: mapStartPageToCloud(settings.startPage),
    autoDownloadUpdates: settings.autoDownloadLauncherUpdates ?? true,
    modAutoUpdate: updatePrefs.autoUpdateEnabled ? "all" : "off",
  };
  if (settings.uiScale !== "auto" && settings.uiScale in SCALE_TO_NUMBER) {
    prefs.textScale = SCALE_TO_NUMBER[settings.uiScale];
  }
  return prefs;
}

/** Applies cloud preferences onto local settings & update prefs without touching PC-local fields. */
export function applyCloudPreferences(
  cloud: CloudPreferences,
  currentSettings: LauncherSettings,
  currentUpdatePrefs: UpdatePreferences,
): { settings: LauncherSettings; updatePrefs: UpdatePreferences } {
  const nextSettings: LauncherSettings = {
    ...currentSettings,
    theme: cloud.theme === "light" || cloud.theme === "dark" ? cloud.theme : currentSettings.theme,
    startPage: mapStartPageFromCloud(cloud.startPage, currentSettings.startPage),
    uiScale: mapTextScaleFromCloud(cloud.textScale, currentSettings.uiScale),
    autoDownloadLauncherUpdates:
      typeof cloud.autoDownloadUpdates === "boolean"
        ? cloud.autoDownloadUpdates
        : currentSettings.autoDownloadLauncherUpdates,
  };
  const nextUpdatePrefs: UpdatePreferences = {
    ...currentUpdatePrefs,
    autoUpdateEnabled:
      cloud.modAutoUpdate === "all"
        ? true
        : cloud.modAutoUpdate === "off"
          ? false
          : currentUpdatePrefs.autoUpdateEnabled,
  };
  return { settings: nextSettings, updatePrefs: nextUpdatePrefs };
}

/** Deduplicated union of local and cloud favourites (preserving order). */
export function mergeFavourites(local: readonly string[], cloud: readonly string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const id of [...local, ...cloud]) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  return merged;
}

/** Builds a safe loadout ID from a name + timestamp (no slashes, <= 64 chars). */
export function makeLoadoutId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  const stamp = Date.now().toString(36);
  return `loadout-${slug || "preset"}-${stamp}`.slice(0, 64);
}

/** Converts a PlayerReportSummary into a BugReport suitable for opening ReportDetailPage. */
export function playerReportToBugReport(item: PlayerReportSummary): BugReport {
  return {
    id: item.id,
    subject: item.subject,
    modId: item.modId,
    launcherVersion: item.launcherVersion,
    version: item.version,
    gameBuild: item.gameBuild,
    title: item.title,
    description: item.description,
    steps: item.steps,
    reporterDiscord: null,
    status: item.status,
    knownKind: item.knownKind,
    fixedInVersion: item.fixedInVersion,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: item.creatorReply,
    creatorReplyAt: item.creatorReplyAt,
    adminReply: item.adminReply,
    adminReplyAt: item.adminReplyAt,
    meTooCount: item.meTooCount,
    authorDisplayName: item.authorDisplayName,
    editedAt: item.editedAt,
    isMine: true,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    attachments: [],
  };
}
