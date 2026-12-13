import type { GameBuild } from "@/catalogue/types";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Returns a new array sorted newest first: ISO date descending, then build number descending. */
export function sortBuildsNewestFirst(
  builds: readonly GameBuild[],
): GameBuild[] {
  return [...builds].sort((a, b) => {
    if (a.date !== b.date) {
      return b.date > a.date ? 1 : -1;
    }
    return b.build - a.build;
  });
}

/** Formats an ISO date ("2026-11-30") as "30 Nov 2026" (no leading zero on day). Falls back to input if malformed. */
export function formatShortDate(isoDate: string): string {
  const match = ISO_DATE_RE.exec(isoDate);
  if (!match) return isoDate;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return isoDate;
  }

  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return isoDate;
  }

  return `${day} ${SHORT_MONTHS[month - 1]} ${year}`;
}

/** Formats a known game build for menus and summaries, e.g. "27174492 · 30 Nov 2026 · current". */
export function formatBuildOption(entry: GameBuild): string {
  const parts = [String(entry.build)];
  const trimmedDate = entry.date.trim();
  if (trimmedDate) {
    parts.push(formatShortDate(trimmedDate));
  }
  const trimmedLabel = entry.label?.trim();
  if (trimmedLabel) {
    parts.push(trimmedLabel);
  }
  return parts.join(" · ");
}

/** Looks up a build entry by build number in the known-builds list. */
export function findKnownBuild(
  builds: readonly GameBuild[],
  build: number | null,
): GameBuild | undefined {
  if (build === null) return undefined;
  return builds.find((entry) => entry.build === build);
}
