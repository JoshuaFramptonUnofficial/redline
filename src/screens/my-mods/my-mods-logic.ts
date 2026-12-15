import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModInfo,
  OtherGameFolderItem,
} from "@/bridge/types";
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
  /** Disk mod info (for a grouped pack tile, the first installed part's info). */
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
  /** True when this entry represents a grouped multi-part pack tile. */
  isPack: boolean;
  /** Installed part IDs covered by this pack (empty for non-pack entries). */
  installedPartIds: string[];
  /** Installed part IDs with a compatible unmarked update waiting (empty for non-pack entries). */
  updatablePartIds: string[];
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

export interface PackInstalledState {
  installed: boolean;
  installedPartIds: string[];
  enabled: boolean;
  allEnabled: boolean;
  anyEnabled: boolean;
  scanned: boolean;
  updateWaiting: boolean;
  updatablePartIds: string[];
  marked: boolean;
  needsNewerGame: boolean;
  version: string;
  installingPercent: number | null;
}

/**
 * True when a pack listing has all of its `required` parts installed on disk
 * (or at least one part installed when the pack has zero required parts).
 */
export function isPackInstalled(
  pack: CatalogueListing,
  installedById: ReadonlyMap<string, InstalledModInfo>,
): boolean {
  if (pack.kind !== "pack" || pack.parts.length === 0) return false;
  const requiredParts = pack.parts.filter((part) => part.required);
  if (requiredParts.length > 0) {
    return requiredParts.every((part) => installedById.has(part.modId));
  }
  return pack.parts.some((part) => installedById.has(part.modId));
}

/**
 * Resolves the rolled-up installed state of a multi-part pack from its installed
 * parts on disk and the signed catalogue (FIRST-BUILD-SPEC F2, F4, §4.3).
 */
export function resolvePackInstalledState(
  pack: CatalogueListing,
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo>,
  gameBuild: number | null,
  installing?: Readonly<Record<string, InstallProgressEvent>>,
): PackInstalledState {
  const installed = isPackInstalled(pack, installedById);

  const seenParts = new Set<string>();
  const installedPartIds: string[] = [];
  for (const part of pack.parts) {
    if (seenParts.has(part.modId)) continue;
    seenParts.add(part.modId);
    if (installedById.has(part.modId)) {
      installedPartIds.push(part.modId);
    }
  }

  const listingById = new Map<string, CatalogueListing>();
  for (const item of allListings) {
    listingById.set(item.id, item);
  }

  const allEnabled =
    installedPartIds.length > 0 &&
    installedPartIds.every((id) => installedById.get(id)?.enabled === true);
  const anyEnabled = installedPartIds.some(
    (id) => installedById.get(id)?.enabled === true,
  );
  // Green Defender shield only when EVERY installed part passed clean on this PC (F2).
  const scanned =
    installedPartIds.length > 0 &&
    installedPartIds.every((id) => installedById.get(id)?.scanned === true);

  const updatablePartIds: string[] = [];
  let marked = false;
  let needsNewerGame = false;

  for (const partId of installedPartIds) {
    const partMod = installedById.get(partId);
    if (!partMod) continue;
    const partListing = listingById.get(partId) ?? null;

    const updateStatus = resolveInstalledUpdate(
      partMod.version,
      partListing,
      gameBuild,
      allListings,
    );
    if (updateStatus.updateWaiting) {
      updatablePartIds.push(partId);
    }

    const partMarks = resolveInstalledVersionMarks(
      partMod.version,
      partListing,
      gameBuild,
    );
    if (partMarks.marked) marked = true;
    if (partMarks.needsNewerGame) needsNewerGame = true;
  }

  const packAvailability = resolveListingAvailability(pack, gameBuild, allListings);
  const sortedPackVersions = sortVersionsNewestFirst(pack.versions);
  const version =
    packAvailability.recommendedVersion?.version ??
    packAvailability.latestVersion?.version ??
    sortedPackVersions[0]?.version ??
    "";

  let installingPercent: number | null = installing?.[pack.id]?.percent ?? null;
  if (installingPercent === null && installing) {
    for (const part of pack.parts) {
      const partProgress = installing[part.modId];
      if (partProgress !== undefined) {
        installingPercent = partProgress.percent;
        break;
      }
    }
  }

  return {
    installed,
    installedPartIds,
    enabled: allEnabled,
    allEnabled,
    anyEnabled,
    scanned,
    updateWaiting: updatablePartIds.length > 0,
    updatablePartIds,
    marked,
    needsNewerGame,
    version,
    installingPercent,
  };
}

/**
 * Finds every OTHER installed pack that requires at least one mod in `targetModIds`,
 * used for the shared-part confirmation dialog (DESIGN-LANGUAGE §7 #6, F4).
 */
export function findAffectedInstalledPacks(
  targetModIds: readonly string[],
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo>,
  excludingPackId?: string,
): CatalogueListing[] {
  const targetSet = new Set(targetModIds);
  if (targetSet.size === 0) return [];

  const affected: CatalogueListing[] = [];
  for (const listing of allListings) {
    if (listing.kind !== "pack") continue;
    if (excludingPackId !== undefined && listing.id === excludingPackId) continue;
    if (!isPackInstalled(listing, installedById)) continue;
    if (listing.parts.some((part) => part.required && targetSet.has(part.modId))) {
      affected.push(listing);
    }
  }

  affected.sort((a, b) => {
    const titleDiff = a.title.localeCompare(b.title, undefined, {
      sensitivity: "base",
    });
    return titleDiff !== 0 ? titleDiff : a.id.localeCompare(b.id);
  });

  return affected;
}

/**
 * True when any currently enabled installed mod has its installed version marked
 * `notWorkingOn` for `gameBuild` (drives the Play disc amber warning badge, §8).
 */
export function hasEnabledMarkedMod(
  installedMods: readonly InstalledModInfo[],
  allListings: readonly CatalogueListing[],
  gameBuild: number | null,
): boolean {
  if (gameBuild === null) return false;

  const listingById = new Map<string, CatalogueListing>();
  for (const listing of allListings) {
    listingById.set(listing.id, listing);
  }

  for (const mod of installedMods) {
    if (!mod.enabled) continue;
    const listing = listingById.get(mod.id) ?? null;
    if (resolveInstalledVersionMarks(mod.version, listing, gameBuild).marked) {
      return true;
    }
  }

  return false;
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
 * Merges installed disk mods with catalogue metadata, groups installed multi-part
 * packs into one tile (hiding their covered parts from the top-level gallery), and
 * sorts with favourites pinned first, then alphabetically by title (case-insensitive,
 * tie-break by id). Deliberately never sorts by `enabled` so toggling never jumps.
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

  const installedById = new Map<string, InstalledModInfo>();
  for (const mod of mods) {
    installedById.set(mod.id, mod);
  }

  const duplicateSet = new Set(duplicateIds);
  const coveredByInstalledPack = new Set<string>();
  const packEntryIds = new Set<string>();
  const entries: InstalledModEntry[] = [];

  for (const listing of listings) {
    if (listing.kind !== "pack") continue;
    const packState = resolvePackInstalledState(
      listing,
      listings,
      installedById,
      gameBuild,
      installing,
    );
    if (!packState.installed) continue;

    const primaryPart = installedById.get(packState.installedPartIds[0]);
    if (!primaryPart) continue;

    packEntryIds.add(listing.id);
    for (const partId of packState.installedPartIds) {
      coveredByInstalledPack.add(partId);
    }

    entries.push({
      id: listing.id,
      installed: primaryPart,
      listing,
      matchedByMetadata: false,
      title: listing.title,
      creator: listing.creator,
      picture: resolvePictureUrl(listing.screenshots[0]),
      version: packState.version,
      kind: "pack",
      isPack: true,
      installedPartIds: packState.installedPartIds,
      updatablePartIds: packState.updatablePartIds,
      updateWaiting: packState.updateWaiting,
      recommendedVersion: packState.updateWaiting
        ? packState.version || "pack-update"
        : null,
      marked: packState.marked,
      needsNewerGame: packState.needsNewerGame,
      favourite: favourites.has(listing.id),
      scanned: packState.scanned,
      enabled: packState.enabled,
      installingPercent: packState.installingPercent,
      duplicate: packState.installedPartIds.some((id) => duplicateSet.has(id)),
    });
  }

  for (const installed of mods) {
    if (coveredByInstalledPack.has(installed.id) || packEntryIds.has(installed.id)) {
      continue;
    }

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

    entries.push({
      id: installed.id,
      installed,
      listing: exactListing,
      matchedByMetadata,
      title,
      creator,
      picture,
      version,
      kind,
      isPack: false,
      installedPartIds: [],
      updatablePartIds: [],
      updateWaiting: updateStatus.updateWaiting,
      recommendedVersion: updateStatus.recommendedVersion,
      marked: marks.marked,
      needsNewerGame: marks.needsNewerGame,
      favourite: favourites.has(installed.id),
      scanned: installed.scanned,
      enabled: installed.enabled,
      installingPercent: activeInstall ? activeInstall.percent : null,
      duplicate: duplicateSet.has(installed.id),
    });
  }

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

/** The description the mod file itself carries (plain text, already cleaned in Rust), or "". */
function modFileDescription(mod: InstalledModInfo): string {
  return mod.description?.trim() ?? "";
}

/**
 * True when the text shown for a local mod comes from its own file rather than from the
 * store: no catalogue listing matched it, and the file has a description. The page then
 * labels it "From the mod file".
 */
export function usesModFileDescription(
  mod: InstalledModInfo,
  matchedListing?: CatalogueListing | null,
): boolean {
  return !matchedListing && modFileDescription(mod).length > 0;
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
      (modFileDescription(mod) ||
        "Installed locally on this PC. Not listed in the catalogue."),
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

export interface DetectedOverlayEntry {
  listingId: string;
  title: string;
  creator: string;
  fileCount: number;
}

export interface GameFolderFindings {
  /** Overlays found in the game folder that a catalogue listing explains, A to Z. */
  matches: DetectedOverlayEntry[];
  /** Well-known overlay leftovers nothing explains, in the order Rust listed them. */
  others: OtherGameFolderItem[];
}

/**
 * Turns what Rust found in the game folder (ids only) into rows: the title and creator come
 * from the signed catalogue. A match whose listing is unknown, is not an overlay, or is already
 * installed through Redline is left out, and so is a repeated id.
 */
export function buildGameFolderFindings(
  detection: GameFolderDetection | null | undefined,
  listings: readonly CatalogueListing[],
  installedIds: ReadonlySet<string>,
): GameFolderFindings {
  if (!detection) return { matches: [], others: [] };
  const byId = new Map(listings.map((listing) => [listing.id, listing] as const));
  const seen = new Set<string>();
  const matches: DetectedOverlayEntry[] = [];
  for (const found of detection.matches) {
    if (seen.has(found.listingId) || installedIds.has(found.listingId)) continue;
    const listing = byId.get(found.listingId);
    if (!listing || listing.kind !== "overlay") continue;
    seen.add(found.listingId);
    matches.push({
      listingId: listing.id,
      title: listing.title,
      creator: listing.creator,
      fileCount: found.fileCount,
    });
  }
  matches.sort((a, b) => {
    const titleDiff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    return titleDiff !== 0 ? titleDiff : a.listingId.localeCompare(b.listingId);
  });

  const otherIds = new Set<string>();
  const others = detection.others.filter((item) => {
    if (otherIds.has(item.id)) return false;
    otherIds.add(item.id);
    return true;
  });
  return { matches, others };
}
