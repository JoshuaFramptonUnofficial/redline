import type {
  KeptVersion,
  VersionCheckResult,
  VersionJob,
  VersionsSnapshot,
} from "@/bridge/openrh";

export const EMPTY_VERSIONS: VersionsSnapshot = {
  supported: false,
  installedBuild: null,
  updateWaiting: false,
  kept: [],
  playTarget: "steam",
  job: null,
};

const DAY = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

export function formatKeptDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : DAY.format(date);
}

/** What a kept version is called: the player's name for it, else its build, else its folder. */
export function versionName(kept: KeptVersion): string {
  if (kept.name) return kept.name;
  if (kept.build !== null) return String(kept.build);
  return kept.folderDisplay.split(/[\\/]/).filter(Boolean).pop() ?? kept.folderDisplay;
}

/** The kept version Play starts, if it is one. */
export function selectedKept(versions: VersionsSnapshot): KeptVersion | null {
  return versions.kept.find((kept) => kept.id === versions.playTarget) ?? null;
}

/**
 * The build that Play starts, which is what "works on my game" has to go by. Null when nobody
 * knows it, as for a folder the player added.
 */
export function playedBuild(versions: VersionsSnapshot, installed: number | null): number | null {
  const kept = selectedKept(versions);
  return kept ? kept.build : installed;
}

/** The button beside Play shows once there is something to pick. */
export function hasVersionChoice(versions: VersionsSnapshot): boolean {
  return versions.supported && (versions.kept.length > 0 || versions.updateWaiting);
}

/** No copy kept and nothing waiting: the button beside Play is a + that shows how to keep one. */
export function invitesFirstCopy(versions: VersionsSnapshot): boolean {
  return versions.supported && versions.kept.length === 0 && !versions.updateWaiting;
}

export const MANAGE = "manage";

/** The installed build, when an update is about to replace it and no copy of it is kept. */
export function buildToKeep(versions: VersionsSnapshot): number | null {
  const { installedBuild, updateWaiting, kept } = versions;
  if (!updateWaiting || installedBuild === null) return null;
  return kept.some((version) => version.build === installedBuild) ? null : installedBuild;
}

export function totalBytes(kept: readonly KeptVersion[]): number {
  return kept.reduce((sum, version) => sum + version.sizeBytes, 0);
}

export interface VersionChoice {
  id: string;
  label: string;
  chosen: boolean;
}

export function versionChoices(versions: VersionsSnapshot): VersionChoice[] {
  const build = versions.installedBuild === null ? "" : ` ${versions.installedBuild}`;
  const choices = [
    { id: "steam", label: versions.updateWaiting ? "Update, then play" : `Steam's version${build}` },
  ];
  if (versions.updateWaiting) {
    choices.push({ id: "installed", label: `Skip the update${build ? `, play${build}` : ""}` });
  }
  for (const kept of versions.kept) {
    choices.push({
      id: kept.id,
      label: kept.available ? versionName(kept) : `${versionName(kept)} (drive not there)`,
    });
  }
  return choices.map((choice) => ({ ...choice, chosen: choice.id === versions.playTarget }));
}

/** What the button beside Play says; empty when Play does the usual thing. */
export function pickedLabel(versions: VersionsSnapshot): string {
  if (versions.playTarget === "installed") return "No update";
  const kept = selectedKept(versions);
  return kept ? versionName(kept) : "";
}

export function jobPercent(job: VersionJob): number {
  if (job.totalBytes <= 0) return 0;
  return Math.min(100, Math.floor((job.doneBytes / job.totalBytes) * 100));
}

export function describeCheck(result: VersionCheckResult): string {
  switch (result.outcome) {
    case "fine":
      return "All of the game's files are fine.";
    case "damaged": {
      const parts = [
        result.missing > 0 ? `${result.missing} missing` : "",
        result.changed > 0 ? `${result.changed} changed` : "",
      ].filter(Boolean);
      return `Damaged: ${parts.join(", ")}. Keep a new copy if Steam still has this version.`;
    }
    case "cancelled":
      return "Not checked.";
    case "failed":
      return result.reason;
  }
}
