import { listingLabels } from "@/catalogue/labels";
import type { CatalogueListing, NewsPost } from "@/catalogue/types";
import {
  formatCatalogueAge,
  formatOfflineHoverText,
  isCatalogueExpiredForDownloads,
  resolveListingAvailability,
  sortVersionsNewestFirst,
  withPackDownloadTotals,
  type DownloadCountsMap,
  type OfflineHoverTextOptions,
  type ResolvedBrowseListing,
} from "@/screens/browse/catalogue-logic";
import type { InstalledModEntry } from "@/screens/my-mods/my-mods-logic";

export {
  formatCatalogueAge,
  formatOfflineHoverText,
  isCatalogueExpiredForDownloads,
  type OfflineHoverTextOptions,
};

export type HomeTrendingSort = "popular" | "downloads";

export interface SelectHomeTrendingOptions {
  gameBuild: number | null;
  sort: HomeTrendingSort;
  downloadCounts?: DownloadCountsMap;
  favourites?: ReadonlySet<string>;
  limit?: number;
}

export interface SelectHomeFeaturedOptions {
  gameBuild: number | null;
  downloadCounts?: DownloadCountsMap;
  favourites?: ReadonlySet<string>;
}

/**
 * Selects up to `limit` (default 5) installed entries for the Home "Your Mods"
 * shelf, preserving the favourites-first alphabetical order from `buildInstalledModEntries`.
 */
export function selectHomeYourMods(
  entries: readonly InstalledModEntry[],
  limit = 5,
): InstalledModEntry[] {
  const cap = Math.max(0, Math.floor(limit));
  return entries.slice(0, cap);
}

/**
 * Selects news posts sorted newest-first by `date`, preserving original order on ties.
 * When `limit` is omitted, returns all posts; when provided, returns at most `limit`.
 */
export function selectHomeNews(
  news: readonly NewsPost[],
  limit?: number,
): NewsPost[] {
  if (news.length === 0) return [];
  const cap = limit === undefined ? undefined : Math.max(0, Math.floor(limit));
  if (cap === 0) return [];

  const sorted = news
    .map((post, index) => ({
      post,
      index,
      parsedMs: Date.parse(post.date),
    }))
    .sort((a, b) => {
      const aValid = Number.isFinite(a.parsedMs);
      const bValid = Number.isFinite(b.parsedMs);
      if (aValid && bValid && a.parsedMs !== b.parsedMs) {
        return b.parsedMs - a.parsedMs;
      }
      if (aValid !== bValid) {
        return aValid ? -1 : 1;
      }
      if (a.post.date !== b.post.date) {
        return a.post.date < b.post.date ? 1 : -1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.post);

  return cap === undefined ? sorted : sorted.slice(0, cap);
}

function latestVersionDate(listing: CatalogueListing): string {
  const sorted = sortVersionsNewestFirst(listing.versions);
  const nonPulled = sorted.find((version) => version.pulled === null);
  return nonPulled?.date ?? sorted[0]?.date ?? "";
}

function compareDateDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

function compareTitleAsc(a: CatalogueListing, b: CatalogueListing): number {
  const diff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

/**
 * Selects up to `limit` (default 4) community trending listings for Home.
 * Always hides `brokenForBuilds`, `needsNewerGame`, and `marked` listings and pack-only parts,
 * and deliberately does NOT reorder by favourites (shows community trending). A pack is ranked
 * by the summed downloads of its parts.
 */
export function selectHomeTrending(
  listings: readonly CatalogueListing[],
  options: SelectHomeTrendingOptions,
): ResolvedBrowseListing[] {
  const cap = Math.max(0, Math.floor(options.limit ?? 4));
  if (cap === 0 || listings.length === 0) return [];

  const counts = withPackDownloadTotals(listings, options.downloadCounts ?? {});
  const favourites = options.favourites;

  const eligible: ResolvedBrowseListing[] = [];
  for (const listing of listings) {
    if (listing.packOnly) continue;
    const availability = resolveListingAvailability(
      listing,
      options.gameBuild,
      listings,
    );
    if (availability.hiddenForBuild || !availability.worksOnGame) continue;

    eligible.push({
      listing,
      availability,
      favourite: favourites ? favourites.has(listing.id) : false,
    });
  }

  eligible.sort((a, b) => {
    const countDiff =
      options.sort === "popular"
        ? (counts[b.listing.id]?.recent7d ?? 0) -
          (counts[a.listing.id]?.recent7d ?? 0)
        : (counts[b.listing.id]?.total ?? 0) -
          (counts[a.listing.id]?.total ?? 0);
    if (countDiff !== 0) return countDiff;

    const dateDiff = compareDateDesc(
      latestVersionDate(a.listing),
      latestVersionDate(b.listing),
    );
    return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
  });

  return eligible.slice(0, cap);
}

/**
 * Selects at most 1 featured listing for the Home spotlight.
 * Only considers non-`packOnly`, compatible listings carrying the `"featured"` label.
 * When multiple listings are featured, picks the highest-ranked by total downloads desc,
 * latest version date desc, then title asc.
 */
export function selectHomeFeatured(
  listings: readonly CatalogueListing[],
  options: SelectHomeFeaturedOptions,
): ResolvedBrowseListing | null {
  if (listings.length === 0) return null;

  const counts = withPackDownloadTotals(listings, options.downloadCounts ?? {});
  const favourites = options.favourites;

  const eligible: ResolvedBrowseListing[] = [];
  for (const listing of listings) {
    if (listing.packOnly) continue;
    if (!listingLabels(listing).includes("featured")) continue;

    const availability = resolveListingAvailability(
      listing,
      options.gameBuild,
      listings,
    );
    if (availability.hiddenForBuild || !availability.worksOnGame) continue;

    eligible.push({
      listing,
      availability,
      favourite: favourites ? favourites.has(listing.id) : false,
    });
  }

  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    const countDiff =
      (counts[b.listing.id]?.total ?? 0) - (counts[a.listing.id]?.total ?? 0);
    if (countDiff !== 0) return countDiff;

    const dateDiff = compareDateDesc(
      latestVersionDate(a.listing),
      latestVersionDate(b.listing),
    );
    return dateDiff !== 0 ? dateDiff : compareTitleAsc(a.listing, b.listing);
  });

  return eligible[0];
}
