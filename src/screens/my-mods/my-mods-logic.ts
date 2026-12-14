import type { InstallProgressEvent, InstalledModInfo } from "@/bridge/types";
import type { CatalogueListing, CatalogueVersion, ListingKind } from "@/catalogue/types";
import {
  resolveListingAvailability,
  sortVersionsNewestFirst,
  type ListingAvailability,
} from "@/screens/browse/catalogue-logic";
import { resolvePictureUrl } from "@/screens/browse/dev-pictures";

/**
 * Tiny dark matte 16:9 SVG placeholder for unlisted local mods with no cover art,
 * so tiles never render a broken image icon. Allowed by CSP `img-src data:`.
 */
export const LOCAL_MOD_PICTURE =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 160 90'%3E%3Crect width='160' height='90' fill='%23141518'/%3E%3C/svg%3E";

const DOTTED_VERSION_RE = /^v?(\d+(?:\.\d+)*)$/i;

/**
 * Compares two plain dotted numeric version strings (e.g. `"2.2.1"` vs `"2.10.0"`).
 * Returns positive if `a > b`, negative if `a < b`, `0` if equal, or `null` if either
 * string is not a simple dotted numeric version.
 */
function compareNumericVersions(a: string, b: string): number | null {
  const matchA = DOTTED_VERSION_RE.exec(a.trim());
  const matchB = DOTTED_VERSION_RE.exec(b.trim());
  if (!matchA || !matchB) return null;

  const partsA = matchA[1].split(".").map(Number);
  const partsB = matchB[1].split(".").map(Number);
  const len = Math.max(partsA.length, partsB.length);

  for (let i = 0; i < len; i += 1) {
    const numA = partsA[i] ?? 0;
    const numB = partsB[i] ?? 0;
    if (numA !== numB) return numA - numB;
  }

  return 0;
}

export interface InstalledUpdateStatus {
  updateWaiting: boolean;
  recommendedVersion: string | null;
}

/**
 * Checks whether a compatible, non-pulled, unmarked catalogue version is waiting
 * as an update for an installed mod version.
 */
export function resolveInstalledUpdate(
  installedVersion: string,
  listing: CatalogueListing | null,
  gameBuild: number | null,
  allListings?: readonly CatalogueListing[],
  precomputedAvailability?: ListingAvailability,
): InstalledUpdateStatus {
  if (!listing) {
    return { updateWaiting: false, recommendedVersion: null };
  }

  const availability =
    precomputedAvailability ??
    resolveListingAvailability(listing, gameBuild, allListings);

  if (availability.hiddenForBuild || !availability.recommendedVersion) {
    return { updateWaiting: false, recommendedVersion: null };
  }

  const recommended = availability.recommendedVersion;
  const trimmedInstalled = installedVersion.trim();

  if (!trimmedInstalled) {
    return { updateWaiting: true, recommendedVersion: recommended.version };
  }

  if (recommended.version === trimmedInstalled) {
    return { updateWaiting: false, recommendedVersion: recommended.version };
  }

  const sorted = sortVersionsNewestFirst(listing.versions);
  const recommendedIndex = sorted.findIndex(
    (entry) => entry.version === recommended.version,
  );
  const installedIndex = sorted.findIndex(
    (entry) => entry.version === trimmedInstalled,
  );

  if (installedIndex !== -1 && recommendedIndex !== -1) {
    // Only flag an update when the recommended compatible version is newer than what is installed.
    const isNewer = recommendedIndex < installedIndex;
    return {
      updateWaiting: isNewer,
      recommendedVersion: recommended.version,
    };
  }

  // Installed version is not listed in the catalogue (e.g. older pre-catalogue release
  // or a newer local dev build). Avoid flagging a downgrade if both parse cleanly.
  const cmp = compareNumericVersions(recommended.version, trimmedInstalled);
  const updateWaiting = cmp === null ? true : cmp > 0;

  return {
    updateWaiting,
    recommendedVersion: recommended.version,
  };
}

export interface InstalledVersionMarks {
  marked: boolean;
  needsNewerGame: boolean;
}

/**
 * Resolves `notWorkingOn` and `needsNewerGame` marks for the specific installed version
 * of a mod against `gameBuild`.
 */
export function resolveInstalledVersionMarks(
  installedVersion: string,
  listing: CatalogueListing | null,
  gameBuild: number | null,
): InstalledVersionMarks {
  if (!listing || gameBuild === null) {
    return { marked: false, needsNewerGame: false };
  }

  const trimmed = installedVersion.trim();
  const record: CatalogueVersion | undefined = listing.versions.find(
    (entry) => entry.version === trimmed,
  );

  if (!record) {
    return { marked: false, needsNewerGame: false };
  }

  return {
    marked: record.notWorkingOn.includes(gameBuild),
    needsNewerGame: record.gameBuild > gameBuild,
  };
}

export interface InstalledModEntry {
  id: string;
  installed: InstalledModInfo;
  /** Exact ID catalogue match, if this mod's ID is in the signed catalogue. */
  listing: CatalogueListing | null;
  /** True when artwork/metadata came from a title fallback match rather than an exact ID match. */
  matchedByMetadata: boolean;
  title: string;
  creator: string;
  picture: string;
  version: string;
  kind: ListingKind;
  updateWaiting: boolean;
  recommendedVersion: string | null;
  marked: boolean;
  needsNewerGame: boolean;
  favourite: boolean;
  scanned: boolean;
  enabled: boolean;
  installingPercent: number | null;
  duplicate: boolean;
}

function normalizeMatchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findMetadataFallbackListing(
  installed: InstalledModInfo,
  listings: readonly CatalogueListing[],
): CatalogueListing | null {
  const normName = normalizeMatchText(installed.displayName);
  if (normName.length < 3) return null;

  const exactTitleMatches = listings.filter(
    (candidate) => normalizeMatchText(candidate.title) === normName,
  );
  if (exactTitleMatches.length === 1) {
    return exactTitleMatches[0];
  }

  // Fallback for edition variants (e.g. "Project 05 Revive - OG Movie Sounds" matching "Project 05 Revive").
  const prefixMatches = listings.filter((candidate) => {
    const candidateTitle = normalizeMatchText(candidate.title);
    return (
      candidateTitle.length >= 4 &&
      (normName.startsWith(`${candidateTitle} `) || candidateTitle.startsWith(`${normName} `))
    );
  });
  return prefixMatches.length === 1 ? prefixMatches[0] : null;
}

export interface BuildInstalledModEntriesOptions {
  mods: readonly InstalledModInfo[];
  listings: readonly CatalogueListing[];
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  installing?: Readonly<Record<string, InstallProgressEvent>>;
  duplicateIds?: readonly string[];
}

/**
 * Merges installed disk mods with catalogue metadata and sorts with favourites
 * pinned first, then alphabetically by title (case-insensitive, tie-break by id).
 * Deliberately never sorts by `enabled` so toggling a switch never moves a tile.
 */
export function buildInstalledModEntries({
  mods,
  listings,
  gameBuild,
  favourites,
  installing = {},
  duplicateIds = [],
}: BuildInstalledModEntriesOptions): InstalledModEntry[] {
  const listingById = new Map<string, CatalogueListing>();
  for (const listing of listings) {
    listingById.set(listing.id, listing);
  }

  const duplicateSet = new Set(duplicateIds);

  const entries: InstalledModEntry[] = mods.map((installed) => {
    const exactListing = listingById.get(installed.id) ?? null;
    const fallbackListing = exactListing
      ? null
      : findMetadataFallbackListing(installed, listings);
    const matchedByMetadata = exactListing === null && fallbackListing !== null;
    const displayListing = exactListing ?? fallbackListing;
    const availability = exactListing
      ? resolveListingAvailability(exactListing, gameBuild, listings)
      : null;

    const title = exactListing?.title ?? (installed.displayName.trim() || installed.id);
    const creator =
      exactListing?.creator ??
      (installed.author.trim() || fallbackListing?.creator || "Local mod");
    const picture = displayListing ? resolvePictureUrl(displayListing.screenshots[0]) : "";
    const version =
      installed.version.trim() ||
      availability?.recommendedVersion?.version ||
      availability?.latestVersion?.version ||
      "";
    const kind: ListingKind = displayListing?.kind ?? "mod";

    const updateStatus = resolveInstalledUpdate(
      installed.version,
      exactListing,
      gameBuild,
      listings,
      availability ?? undefined,
    );
    const marks = resolveInstalledVersionMarks(
      installed.version,
      exactListing,
      gameBuild,
    );

    const activeInstall = installing[installed.id];

    return {
      id: installed.id,
      installed,
      listing: exactListing,
      matchedByMetadata,
      title,
      creator,
      picture,
      version,
      kind,
      updateWaiting: updateStatus.updateWaiting,
      recommendedVersion: updateStatus.recommendedVersion,
      marked: marks.marked,
      needsNewerGame: marks.needsNewerGame,
      favourite: favourites.has(installed.id),
      scanned: installed.scanned,
      enabled: installed.enabled,
      installingPercent: activeInstall ? activeInstall.percent : null,
      duplicate: duplicateSet.has(installed.id),
    };
  });

  entries.sort((a, b) => {
    if (a.favourite !== b.favourite) {
      return a.favourite ? -1 : 1;
    }
    const titleDiff = a.title.localeCompare(b.title, undefined, {
      sensitivity: "base",
    });
    return titleDiff !== 0 ? titleDiff : a.id.localeCompare(b.id);
  });

  return entries;
}

/** Case-insensitive search across title, creator, mod ID, and version. */
export function filterInstalledMods(
  entries: readonly InstalledModEntry[],
  search: string,
): InstalledModEntry[] {
  const query = search.trim().toLowerCase();
  if (!query) return [...entries];

  return entries.filter(
    (entry) =>
      entry.title.toLowerCase().includes(query) ||
      entry.creator.toLowerCase().includes(query) ||
      entry.id.toLowerCase().includes(query) ||
      entry.version.toLowerCase().includes(query),
  );
}

/** Counts installed mods that have a compatible catalogue update waiting. */
export function countWaitingUpdates(
  entries: readonly InstalledModEntry[],
): number {
  let count = 0;
  for (const entry of entries) {
    if (entry.updateWaiting) count += 1;
  }
  return count;
}

/**
 * Synthesizes a read-only `CatalogueListing` for a local mod not found in the catalogue,
 * so opening it from My Mods still opens a full Mod Page (Rule 6, F5).
 */
export function createLocalListingFallback(
  mod: InstalledModInfo,
  matchedListing?: CatalogueListing | null,
): CatalogueListing {
  const title = mod.displayName.trim() || mod.id;
  const creator = mod.author.trim() || matchedListing?.creator || "Local mod";
  const version = mod.version.trim();

  return {
    id: mod.id,
    kind: matchedListing?.kind ?? "mod",
    category: matchedListing?.category ?? (mod.slot.trim() || "mod"),
    title,
    creator,
    description:
      matchedListing?.description ??
      "Installed locally on this PC. Not listed in the catalogue.",
    coOwners: matchedListing?.coOwners ?? [],
    screenshots: matchedListing?.screenshots ?? [],
    parts: [],
    addons: [],
    donationLink: matchedListing?.donationLink ?? null,
    brokenForBuilds: [],
    versions: version
      ? [
          {
            version,
            gameBuild: 0,
            date: "",
            notes: "",
            bundleSha256: "",
            sizeBytes: mod.sizeBytes,
            fileUrl: "",
            fallbackUrl: null,
            pulled: null,
            notWorkingOn: [],
          },
        ]
      : [],
  };
}
