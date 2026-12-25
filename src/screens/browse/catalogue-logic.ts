import { isBrokenOn } from "@/catalogue/broken-builds";
import { isListingFeatured } from "@/catalogue/labels";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import { kindId, kindLabel } from "./kinds";

export const APPROVED_IMAGE_ORIGIN = "https://files.wotwmods.download";

const MINUTES_MS = 60 * 1000;
const HOURS_MS = 60 * MINUTES_MS;
const DAYS_MS = 24 * HOURS_MS;
const MAX_HOVER_TEXT_LENGTH = 75;

/** Accepts only HTTPS image URLs served from the approved catalogue host. */
export function isApprovedImageUrl(url: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      parsed.origin === APPROVED_IMAGE_ORIGIN &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

/** True when `generatedAt` cannot be parsed or is older than `maxAgeHours` (default 24). */
export function isCatalogueStale(
  generatedAt: string,
  now: Date = new Date(),
  maxAgeHours = 24,
): boolean {
  const generatedMs = Date.parse(generatedAt);
  if (!Number.isFinite(generatedMs)) return true;

  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) return true;

  return nowMs - generatedMs > maxAgeHours * HOURS_MS;
}

/** True when `generatedAt` is unparseable or older than 30 days (downloads must wait, F8). */
export function isCatalogueExpiredForDownloads(
  generatedAt: string,
  now: Date = new Date(),
): boolean {
  return isCatalogueStale(generatedAt, now, 30 * 24);
}

/** Formats catalogue age in concise plain words (e.g. `"just now"`, `"3 hours old"`, `"2 days old"`). */
export function formatCatalogueAge(
  generatedAt: string,
  now: Date = new Date(),
): string {
  const generatedMs = Date.parse(generatedAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(generatedMs) || !Number.isFinite(nowMs)) {
    return "unknown age";
  }

  const diffMs = Math.max(0, nowMs - generatedMs);
  if (diffMs < MINUTES_MS) return "just now";

  const minutes = Math.floor(diffMs / MINUTES_MS);
  if (minutes < 60) {
    return minutes === 1 ? "1 minute old" : `${minutes} minutes old`;
  }

  const hours = Math.floor(diffMs / HOURS_MS);
  if (hours < 24) {
    return hours === 1 ? "1 hour old" : `${hours} hours old`;
  }

  const days = Math.floor(diffMs / DAYS_MS);
  return days === 1 ? "1 day old" : `${days} days old`;
}

export interface OfflineHoverTextOptions {
  networkOffline: boolean;
  generatedAt?: string | null;
  expiredForDownloads?: boolean;
  now?: Date;
}

/**
 * Produces one plain sentence (always <= 75 chars) describing offline or stale
 * catalogue status for the title bar `CloudOff` hover and quiet refresh bars.
 */
export function formatOfflineHoverText({
  networkOffline,
  generatedAt,
  expiredForDownloads,
  now = new Date(),
}: OfflineHoverTextOptions): string {
  const hasValidDate =
    typeof generatedAt === "string" &&
    generatedAt.trim().length > 0 &&
    Number.isFinite(Date.parse(generatedAt));

  const expired =
    Boolean(expiredForDownloads) ||
    (hasValidDate && isCatalogueExpiredForDownloads(generatedAt!, now));

  const age = hasValidDate ? formatCatalogueAge(generatedAt!, now) : null;

  let text: string;
  if (expired) {
    text = networkOffline
      ? "Offline · mods list is over 30 days old. Refresh to download."
      : "Mods list is over 30 days old. Refresh to download.";
  } else if (networkOffline) {
    if (age && age !== "just now") {
      text = `Offline · mods list is ${age}.`;
    } else if (age === "just now") {
      text = "Offline · mods list updated just now.";
    } else {
      text = "Offline. Showing cached mods list.";
    }
  } else if (age && age !== "just now") {
    text = `Mods list is ${age}. Refresh for updates.`;
  } else {
    text = "Showing cached mods list. Refresh for updates.";
  }

  if (text.length <= MAX_HOVER_TEXT_LENGTH) {
    return text;
  }

  return networkOffline
    ? "Offline. Showing cached mods list."
    : "Mods list is over 30 days old. Refresh to download.";
}

/**
 * Returns a new array sorted descending by ISO date string, breaking same-day ties
 * by placing later entries in the original catalogue array first.
 */
export function sortVersionsNewestFirst(
  versions: readonly CatalogueVersion[],
): CatalogueVersion[] {
  return versions
    .map((version, index) => ({ version, index }))
    .sort((a, b) => {
      if (a.version.date !== b.version.date) {
        return a.version.date < b.version.date ? 1 : -1;
      }
      return b.index - a.index;
    })
    .map((entry) => entry.version);
}

/**
 * True when a version is not pulled and can be installed on `gameBuild`
 * (or on any build when `gameBuild` is null).
 */
export function isVersionDownloadableOnBuild(
  version: CatalogueVersion,
  gameBuild: number | null,
): boolean {
  return (
    version.pulled === null &&
    (gameBuild === null ||
      (version.gameBuild <= gameBuild && !isBrokenOn(version, gameBuild)))
  );
}

export interface ListingAvailability {
  hiddenForBuild: boolean;
  latestVersion: CatalogueVersion | null;
  recommendedVersion: CatalogueVersion | null;
  needsNewerGame: boolean;
  requiredBuild: number | null;
  marked: boolean;
  latestIsMarked: boolean;
  latestNeedsNewerGame: boolean;
  worksOnGame: boolean;
}

function resolveListingAvailabilityInternal(
  listing: CatalogueListing,
  gameBuild: number | null,
  allListings: readonly CatalogueListing[] | undefined,
  visited: ReadonlySet<string>,
): ListingAvailability {
  const hiddenForBuild = gameBuild !== null && listing.brokenForBuilds.includes(gameBuild);
  const sorted = sortVersionsNewestFirst(listing.versions);
  const nonPulled = sorted.filter((version) => version.pulled === null);

  const latestVersion = nonPulled[0] ?? null;
  const ownRecommended =
    nonPulled.find((version) => isVersionDownloadableOnBuild(version, gameBuild)) ?? null;

  const latestIsMarked =
    latestVersion !== null &&
    gameBuild !== null &&
    isBrokenOn(latestVersion, gameBuild);
  const latestNeedsNewerGame =
    latestVersion !== null && gameBuild !== null && latestVersion.gameBuild > gameBuild;

  const hasCompatibleBuildVersion =
    gameBuild === null
      ? nonPulled.length > 0
      : nonPulled.some((version) => version.gameBuild <= gameBuild);
  const tooNewVersions =
    gameBuild === null ? [] : nonPulled.filter((version) => version.gameBuild > gameBuild);

  const ownNeedsNewerGame =
    ownRecommended === null && tooNewVersions.length > 0 && !hasCompatibleBuildVersion;
  const ownRequiredBuild = ownNeedsNewerGame
    ? Math.min(...tooNewVersions.map((version) => version.gameBuild))
    : null;
  const ownMarked =
    !ownNeedsNewerGame &&
    ownRecommended === null &&
    gameBuild !== null &&
    nonPulled.some(
      (version) => version.gameBuild <= gameBuild && isBrokenOn(version, gameBuild),
    );

  let recommendedVersion = ownRecommended;
  let needsNewerGame = ownNeedsNewerGame;
  let requiredBuild = ownRequiredBuild;
  let marked = ownMarked;

  if (listing.kind === "pack" && allListings !== undefined) {
    const requiredParts = listing.parts.filter((part) => part.required);
    if (requiredParts.length > 0) {
      const nextVisited = new Set(visited);
      nextVisited.add(listing.id);

      let partFailed = false;
      let partNeedsNewerGame = false;
      let partMarked = false;
      let blockingBuild: number | null = ownRequiredBuild;

      for (const part of requiredParts) {
        const partListing = allListings.find((item) => item.id === part.modId);
        if (!partListing || nextVisited.has(partListing.id)) {
          partFailed = true;
          continue;
        }

        const partAvailability = resolveListingAvailabilityInternal(
          partListing,
          gameBuild,
          allListings,
          nextVisited,
        );

        if (partAvailability.hiddenForBuild || partAvailability.recommendedVersion === null) {
          partFailed = true;
          if (partAvailability.needsNewerGame) {
            partNeedsNewerGame = true;
            if (partAvailability.requiredBuild !== null) {
              blockingBuild =
                blockingBuild === null
                  ? partAvailability.requiredBuild
                  : Math.max(blockingBuild, partAvailability.requiredBuild);
            }
          } else if (partAvailability.marked) {
            partMarked = true;
          }
        }
      }

      if (partFailed) {
        recommendedVersion = null;
        needsNewerGame = ownNeedsNewerGame || partNeedsNewerGame;
        requiredBuild = needsNewerGame ? blockingBuild : null;
        marked = !needsNewerGame && (ownMarked || partMarked);
      }
    }
  }

  const worksOnGame =
    !hiddenForBuild && !needsNewerGame && !marked && recommendedVersion !== null;

  return {
    hiddenForBuild,
    latestVersion,
    recommendedVersion,
    needsNewerGame,
    requiredBuild,
    marked,
    latestIsMarked,
    latestNeedsNewerGame,
    worksOnGame,
  };
}

/**
 * Resolves compatibility and recommended version for one listing on `gameBuild`.
 * When `allListings` is supplied, packs also validate every required part.
 */
export function resolveListingAvailability(
  listing: CatalogueListing,
  gameBuild: number | null,
  allListings?: readonly CatalogueListing[],
): ListingAvailability {
  return resolveListingAvailabilityInternal(listing, gameBuild, allListings, new Set());
}

export type BrowseSort = "popular" | "downloads" | "newest" | "updated";
export type BrowseViewMode = "tiles" | "list";

export interface BrowseFilters {
  worksOnMyGame: boolean;
  favouritesOnly: boolean;
  kinds: string[];
  search: string;
  sort: BrowseSort;
}

export const DEFAULT_BROWSE_FILTERS: BrowseFilters = {
  worksOnMyGame: true,
  favouritesOnly: false,
  kinds: [],
  search: "",
  sort: "popular",
};

export type DownloadCountsMap = Record<string, { total: number; recent7d: number }>;

/** One listing's download numbers as the API gives them (`byVersion` is optional). */
export interface DownloadNumbers {
  total: number;
  recent7d: number;
  byVersion?: Record<string, number>;
}

/**
 * The numbers shown and sorted by for one listing. The launcher reports a download for each part
 * a pack installs, under the part's own id, so a pack's numbers are the SUM over its parts plus
 * the pack's own (if the API has any). A part listed twice counts once. A pack's by-version
 * breakdown is left out: its parts' version numbers are not the pack's. Undefined when there are
 * no numbers at all.
 */
export function resolveDownloadNumbers(
  listing: CatalogueListing,
  allListings: readonly CatalogueListing[],
  counts: Readonly<Record<string, DownloadNumbers>>,
): DownloadNumbers | undefined {
  const own = counts[listing.id];
  if (listing.kind !== "pack") return own;

  const known = new Set(allListings.map((item) => item.id));
  const seen = new Set<string>([listing.id]);
  let total = own?.total ?? 0;
  let recent7d = own?.recent7d ?? 0;
  let any = own !== undefined;
  for (const part of listing.parts) {
    if (seen.has(part.modId) || !known.has(part.modId)) continue;
    seen.add(part.modId);
    const partCounts = counts[part.modId];
    if (!partCounts) continue;
    any = true;
    total += partCounts.total;
    recent7d += partCounts.recent7d;
  }
  return any ? { total, recent7d } : undefined;
}

/**
 * `counts` with every pack's entry replaced by its summed numbers (see `resolveDownloadNumbers`),
 * so a sort by downloads or by recent downloads treats a pack as the sum of what it installs.
 */
export function withPackDownloadTotals(
  allListings: readonly CatalogueListing[],
  counts: Readonly<Record<string, DownloadNumbers>>,
): DownloadCountsMap {
  const summed: Record<string, DownloadNumbers> = { ...counts };
  for (const listing of allListings) {
    if (listing.kind !== "pack") continue;
    const numbers = resolveDownloadNumbers(listing, allListings, counts);
    if (numbers) summed[listing.id] = numbers;
  }
  return summed;
}

export interface ResolvedBrowseListing {
  listing: CatalogueListing;
  availability: ListingAvailability;
  favourite: boolean;
}

export interface FilterListingsOptions {
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  downloadCounts?: DownloadCountsMap;
}

function latestVersionDate(listing: CatalogueListing): string {
  const sorted = sortVersionsNewestFirst(listing.versions);
  const nonPulled = sorted.find((version) => version.pulled === null);
  return nonPulled?.date ?? sorted[0]?.date ?? "";
}

function earliestVersionDate(listing: CatalogueListing): string {
  let earliest = "";
  for (const version of listing.versions) {
    if (earliest === "" || version.date < earliest) {
      earliest = version.date;
    }
  }
  return earliest;
}

function compareDateDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

function compareTitleAsc(a: CatalogueListing, b: CatalogueListing): number {
  const diff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

function matchesKind(listing: CatalogueListing, kinds: readonly string[]): boolean {
  if (kinds.length === 0) return true;
  if (kinds.includes("tool") && listing.kind === "tool") return true;
  if (kinds.includes("overlay") && listing.kind === "overlay") return true;
  return kinds.includes(kindId(listing.category));
}

function matchesSearch(listing: CatalogueListing, query: string): boolean {
  if (!query) return true;
  if (listing.title.toLowerCase().includes(query)) return true;
  if (listing.creator.toLowerCase().includes(query)) return true;
  if (listing.coOwners.some((owner) => owner.toLowerCase().includes(query))) return true;
  if (listing.description.toLowerCase().includes(query)) return true;
  if (listing.category.toLowerCase().includes(query)) return true;
  if (kindLabel(listing.category, listing.kind).toLowerCase().includes(query)) return true;
  return false;
}

/**
 * Filters and sorts catalogue listings for Browse.
 * Always hides `brokenForBuilds` listings and pack-only parts (a pack's own mods are reached
 * through the pack's page), and always pins favourites to the top while preserving the chosen
 * sort order within favourites and non-favourites. In the default `popular` sort, listings with
 * the `"featured"` label float above non-featured listings while preserving their relative order.
 * A pack sorts by the summed downloads of its parts.
 */
export function filterAndSortListings(
  listings: readonly CatalogueListing[],
  filters: BrowseFilters,
  options: FilterListingsOptions,
): ResolvedBrowseListing[] {
  const query = filters.search.trim().toLowerCase();
  const counts = withPackDownloadTotals(listings, options.downloadCounts ?? {});

  const resolved: ResolvedBrowseListing[] = [];
  for (const listing of listings) {
    if (listing.packOnly) continue;
    const availability = resolveListingAvailability(listing, options.gameBuild, listings);
    if (availability.hiddenForBuild) continue;
    if (filters.worksOnMyGame && !availability.worksOnGame) continue;

    const favourite = options.favourites.has(listing.id);
    if (filters.favouritesOnly && !favourite) continue;
    if (!matchesKind(listing, filters.kinds)) continue;
    if (!matchesSearch(listing, query)) continue;

    resolved.push({ listing, availability, favourite });
  }

  resolved.sort((a, b) => {
    if (a.favourite !== b.favourite) {
      return a.favourite ? -1 : 1;
    }

    switch (filters.sort) {
      case "popular": {
        const aFeatured = isListingFeatured(a.listing);
        const bFeatured = isListingFeatured(b.listing);
        if (aFeatured !== bFeatured) {
          return aFeatured ? -1 : 1;
        }
        const recentDiff = (counts[b.listing.id]?.recent7d ?? 0) - (counts[a.listing.id]?.recent7d ?? 0);
        if (recentDiff !== 0) return recentDiff;
        const dateDiff = compareDateDesc(
          latestVersionDate(a.listing),
          latestVersionDate(b.listing),
        );
        return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
      }
      case "downloads": {
        const totalDiff = (counts[b.listing.id]?.total ?? 0) - (counts[a.listing.id]?.total ?? 0);
        if (totalDiff !== 0) return totalDiff;
        const dateDiff = compareDateDesc(
          latestVersionDate(a.listing),
          latestVersionDate(b.listing),
        );
        return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
      }
      case "newest": {
        const dateDiff = compareDateDesc(
          earliestVersionDate(a.listing),
          earliestVersionDate(b.listing),
        );
        return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
      }
      case "updated": {
        const dateDiff = compareDateDesc(
          latestVersionDate(a.listing),
          latestVersionDate(b.listing),
        );
        return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
      }
    }
  });

  return resolved;
}

/** True when any filter differs from its default state (sort does not count as an active filter). */
export function hasActiveFilters(filters: BrowseFilters): boolean {
  return (
    filters.worksOnMyGame !== DEFAULT_BROWSE_FILTERS.worksOnMyGame ||
    filters.favouritesOnly !== DEFAULT_BROWSE_FILTERS.favouritesOnly ||
    filters.kinds.length > 0 ||
    filters.search.trim().length > 0
  );
}

/** What the app knows of its catalogue when a `wotwmods://mod/<id>` link arrives. */
export type DeepLinkCatalogue =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ready"; listings: readonly CatalogueListing[] };

export interface DeepLinkContext {
  catalogue: DeepLinkCatalogue;
  /** The game build Browse filters by; a listing broken on it is not shown in Browse. */
  gameBuild: number | null;
  /** True while first-run or the change-folder flow owns the window: the link waits for it. */
  setupInProgress: boolean;
  /** True while a form holding typed text or a question to the player is open: the link never discards it. */
  needsFinishing: boolean;
}

/** What the app does with a link. A `wait` is asked again when the context changes. */
export type DeepLinkOutcome =
  | { action: "wait" }
  | { action: "open"; listingId: string }
  | { action: "notice"; message: string };

export const DEEP_LINK_UNKNOWN_NOTICE = "That mod isn't in Redline's list.";
export const DEEP_LINK_FINISH_NOTICE = "Finish or close this first.";
export const DEEP_LINK_OFFLINE_NOTICE = "Redline's list isn't available right now.";

/**
 * Decides what a `wotwmods://mod/<id>` link does. It only ever opens a mod's page: the answer
 * is a listing id taken from the catalogue (never the link's own text), a wait, or a plain notice.
 * A part that is only offered inside a pack, and a listing hidden for the player's game build,
 * are not shown in Browse, so a link does not show them either.
 */
export function resolveDeepLink(modId: string, context: DeepLinkContext): DeepLinkOutcome {
  if (context.catalogue.state === "loading" || context.setupInProgress) {
    return { action: "wait" };
  }
  if (context.needsFinishing) {
    return { action: "notice", message: DEEP_LINK_FINISH_NOTICE };
  }
  if (context.catalogue.state === "failed") {
    return { action: "notice", message: DEEP_LINK_OFFLINE_NOTICE };
  }
  const { listings } = context.catalogue;
  const listing = listings.find((item) => item.id === modId);
  if (
    !listing ||
    listing.packOnly ||
    resolveListingAvailability(listing, context.gameBuild, listings).hiddenForBuild
  ) {
    return { action: "notice", message: DEEP_LINK_UNKNOWN_NOTICE };
  }
  return { action: "open", listingId: listing.id };
}
