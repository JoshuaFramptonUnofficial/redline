import { isBrokenOn } from "@/catalogue/broken-builds";
import { creatorLine } from "@/catalogue/creators";
import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModInfo,
  OtherGameFolderItem,
  UpdatePreferences,
} from "@/bridge/types";
import {
  planRequiredDependencies,
  type InstalledLookup as DependencyLookup,
} from "@/catalogue/dependencies";
import {
  hiddenPartsOf,
  isCoveredHiddenPart,
  isHiddenPart,
  ownersOfHiddenPart,
} from "@/catalogue/hidden-parts";
import { needsNewerRedline } from "@/catalogue/redline-version";
import { isUnknownMod, type InstalledItem } from "@/catalogue/installed-match";
import type { CatalogueListing, CatalogueVersion, ListingKind } from "@/catalogue/types";
import type { TileState } from "@/parts/tile";
import {
  resolveListingAvailability,
  sortVersionsNewestFirst,
  type ListingAvailability,
} from "@/screens/browse/catalogue-logic";
import { resolvePictureUrl } from "@/screens/browse/dev-pictures";
import { linkedItemsById } from "@/screens/install-flow/install-chain";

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

/**
 * Whether a mod is updated by itself. The rule, in order:
 *  1. a choice made on the mod's own page (`perModOverrides[modId]`) wins;
 *  2. otherwise the choice made on the page of a pack that shows it: when several packs hold the
 *     part and any of them says Off, the part is not updated (a part is never updated against a
 *     pack's Off); otherwise Always;
 *  3. otherwise the global setting.
 * A pack's own id is never updated as a mod: its choice only reaches its parts through step 2.
 */
export function resolveAutoUpdate(
  prefs: Pick<UpdatePreferences, "autoUpdateEnabled" | "perModOverrides">,
  modId: string,
  packIds: readonly string[] = [],
): boolean {
  const own = prefs.perModOverrides[modId];
  if (own !== undefined) return own;
  const packChoices = packIds
    .map((packId) => prefs.perModOverrides[packId])
    .filter((choice): choice is boolean => choice !== undefined);
  if (packChoices.length > 0) return packChoices.every((choice) => choice);
  return prefs.autoUpdateEnabled;
}

export interface InstalledUpdateStatus {
  updateWaiting: boolean;
  recommendedVersion: string | null;
}

/**
 * What an update check needs to know about the installed copy: its version string and, for an
 * overlay, the SHA-256 of the ZIP it was installed from. A plain string is a version alone.
 */
export type InstalledVersionRef = string | { version: string; sha256?: string | null };

/** The version an overlay takes when it was linked, not installed, so no file is known. */
export const ADOPTED_OVERLAY_VERSION = "unknown";

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** True for an overlay Redline linked from the game folder: nothing to compare it with. */
export function isAdoptedOverlayVersion(version: string): boolean {
  return version.trim().toLowerCase() === ADOPTED_OVERLAY_VERSION;
}

/**
 * Overlay update rules, applied to the version the catalogue recommends. An overlay is updated
 * by its file as well as its version string: the same version with a different file hash is an
 * update. A linked overlay ("unknown") has nothing comparable and is never offered an update.
 * An overlay installed before Redline recorded the ZIP hash is compared by version alone.
 * Returns null when the version strings differ and the ordinary version rules decide.
 */
function resolveOverlayHashUpdate(
  installedVersion: string,
  installedSha256: string | null | undefined,
  recommended: CatalogueVersion,
): InstalledUpdateStatus | null {
  if (isAdoptedOverlayVersion(installedVersion)) {
    return { updateWaiting: false, recommendedVersion: recommended.version };
  }
  if (installedVersion !== recommended.version) return null;
  const installedHash = installedSha256?.trim().toLowerCase() ?? "";
  const catalogueHash = recommended.bundleSha256.trim().toLowerCase();
  const comparable = SHA256_HEX.test(installedHash) && SHA256_HEX.test(catalogueHash);
  return {
    updateWaiting: comparable && installedHash !== catalogueHash,
    recommendedVersion: recommended.version,
  };
}

/**
 * Checks whether a compatible, non-pulled, unmarked catalogue version is waiting
 * as an update for an installed mod version. An overlay is also compared by its file hash
 * (see `resolveOverlayHashUpdate`), which needs the installed copy given as an object.
 */
export function resolveInstalledUpdate(
  installed: InstalledVersionRef,
  listing: CatalogueListing | null,
  gameBuild: number | null,
  allListings?: readonly CatalogueListing[],
  precomputedAvailability?: ListingAvailability,
): InstalledUpdateStatus {
  const installedVersion = typeof installed === "string" ? installed : installed.version;
  const installedSha256 = typeof installed === "string" ? null : installed.sha256;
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

  if (listing.kind === "overlay" && trimmedInstalled) {
    const byHash = resolveOverlayHashUpdate(trimmedInstalled, installedSha256, recommended);
    if (byHash) return byHash;
  }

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
    marked: isBrokenOn(record, gameBuild),
    needsNewerGame: record.gameBuild > gameBuild,
  };
}

/** The hidden parts of an installed mod that have an update, each with the version to install. */
export function waitingHiddenParts(
  listing: CatalogueListing,
  listings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledItem>,
  gameBuild: number | null,
): { part: CatalogueListing; version: string }[] {
  return hiddenPartsOf(listing, listings).flatMap((part) => {
    const item = installedById.get(part.id);
    if (!item) return [];
    const status = resolveInstalledUpdate(item, part, gameBuild, listings);
    return status.updateWaiting && status.recommendedVersion
      ? [{ part, version: status.recommendedVersion }]
      : [];
  });
}

/** What an unknown mod is called under its title: Redline cannot say who made the file. */
export const UNKNOWN_MOD_CREATOR = "Unknown mod";

export interface InstalledModEntry {
  /** The id the switch and Remove act on: a listing's id, a pack's id, or the id inside an unknown file. */
  id: string;
  /**
   * What opening this entry's page uses. Equal to `id`, except for an unknown mod or one still
   * waiting for its hash: its id may be a catalogue listing's id (anyone can write it into a
   * file), so its page is asked for under a name no listing can have.
   */
  openId: string;
  /** Disk mod info (for a grouped pack tile, the first installed part's info). */
  installed: InstalledModInfo;
  /** The catalogue listing recognised by the file's hash; null for an unknown mod. */
  listing: CatalogueListing | null;
  /** True for a file that matches no version in the catalogue (never linked to a listing). */
  unknown: boolean;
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
  /** Required parts of this pack that are not on this PC (empty for non-pack entries). */
  missingRequiredPartIds: string[];
  updateWaiting: boolean;
  recommendedVersion: string | null;
  marked: boolean;
  needsNewerGame: boolean;
  /** The installed version was pulled from the list as unsafe (the copy on this PC stays). */
  pulledUnsafe: boolean;
  favourite: boolean;
  scanned: boolean;
  enabled: boolean;
  installingPercent: number | null;
  duplicate: boolean;
}

/** What a tile is told about an entry: the one place an entry becomes a `TileState`. */
export function entryTileState(entry: InstalledModEntry, gameRunning: boolean): TileState {
  return {
    installed: true,
    on: entry.enabled,
    kind: entry.kind,
    update: entry.updateWaiting,
    marked: entry.marked,
    needsNewerGame: entry.needsNewerGame,
    missingParts: entry.missingRequiredPartIds.length > 0,
    pulledUnsafe: entry.pulledUnsafe,
    installing: entry.installingPercent,
    favourite: entry.favourite,
    scanned: entry.scanned,
    gameRunning,
  };
}

export interface PackInstalledState {
  /** The pack has its tile: installed through Redline, or one of its parts is on this PC. */
  installed: boolean;
  /** The pack's parts that are on this PC (hash-recognised), in the pack's order. */
  installedPartIds: string[];
  /** Required parts that are not on this PC. Optional parts never count. */
  missingRequiredPartIds: string[];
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

function uniquePartIds(pack: CatalogueListing): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const part of pack.parts) {
    if (seen.has(part.modId)) continue;
    seen.add(part.modId);
    ids.push(part.modId);
  }
  return ids;
}

/**
 * The packs that have a tile on this PC, by id. `installedById` holds only mods recognised by
 * their file hash. Rules, in order:
 *  - a pack installed through Redline (`rememberedPackIds`) always has its tile, while at least
 *    one of its parts is still on this PC;
 *  - any other pack has its tile when one of its parts is on this PC, but a part never gives two
 *    tiles: among those packs the one with the most parts present is shown (catalogue order on a
 *    tie), and the others only when they have a part the shown ones do not cover.
 */
export function resolveShownPacks(
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo>,
  rememberedPackIds: readonly string[] = [],
): ReadonlySet<string> {
  const remembered = new Set(rememberedPackIds);
  const candidates: { id: string; present: string[]; order: number }[] = [];
  allListings.forEach((listing, order) => {
    if (listing.kind !== "pack") return;
    const present = uniquePartIds(listing).filter((id) => installedById.has(id));
    if (present.length > 0) candidates.push({ id: listing.id, present, order });
  });

  const shown = new Set<string>();
  const covered = new Set<string>();
  for (const candidate of candidates) {
    if (!remembered.has(candidate.id)) continue;
    shown.add(candidate.id);
    candidate.present.forEach((id) => covered.add(id));
  }

  const rest = candidates
    .filter((candidate) => !shown.has(candidate.id))
    .sort((a, b) => b.present.length - a.present.length || a.order - b.order);
  for (const candidate of rest) {
    if (candidate.present.every((id) => covered.has(id))) continue;
    shown.add(candidate.id);
    candidate.present.forEach((id) => covered.add(id));
  }
  return shown;
}

/**
 * True when a pack has its tile: Redline installed it, or one of its parts is on this PC (found
 * by the hash of its file), and no other pack already shows that part (see `resolveShownPacks`).
 */
export function isPackInstalled(
  pack: CatalogueListing,
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo>,
  rememberedPackIds: readonly string[] = [],
): boolean {
  if (pack.kind !== "pack" || pack.parts.length === 0) return false;
  return resolveShownPacks(allListings, installedById, rememberedPackIds).has(pack.id);
}

/**
 * Resolves the rolled-up installed state of a multi-part pack from its installed
 * parts on disk and the signed catalogue (FIRST-BUILD-SPEC F2, F4, §4.3).
 */
export function resolvePackInstalledState(
  pack: CatalogueListing,
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo> & { readonly hashesPending?: boolean },
  gameBuild: number | null,
  installing?: Readonly<Record<string, InstallProgressEvent>>,
  rememberedPackIds: readonly string[] = [],
): PackInstalledState {
  const installed = isPackInstalled(pack, allListings, installedById, rememberedPackIds);

  const installedPartIds = uniquePartIds(pack).filter((id) => installedById.has(id));

  // Only a required part can be missing: an optional part that is not on this PC is a choice.
  // While a file's hash is still being worked out that file may be the part, so nothing is
  // missing yet: the warning waits until every file is known (a file that cannot be read stops
  // counting as pending, so it always settles).
  const requiredIds = new Set(pack.parts.filter((part) => part.required).map((part) => part.modId));
  const missingRequiredPartIds = installedById.hashesPending
    ? []
    : uniquePartIds(pack).filter((id) => requiredIds.has(id) && !installedById.has(id));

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
      partMod,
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
    missingRequiredPartIds,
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
 * Finds every OTHER pack with a tile that requires at least one mod in `targetModIds`,
 * used for the shared-part confirmation dialog (DESIGN-LANGUAGE §7 #6, F4).
 */
export function findAffectedInstalledPacks(
  targetModIds: readonly string[],
  allListings: readonly CatalogueListing[],
  installedById: ReadonlyMap<string, InstalledModInfo>,
  excludingPackId?: string,
  rememberedPackIds: readonly string[] = [],
): CatalogueListing[] {
  const targetSet = new Set(targetModIds);
  if (targetSet.size === 0) return [];

  const shown = resolveShownPacks(allListings, installedById, rememberedPackIds);
  const affected: CatalogueListing[] = [];
  for (const listing of allListings) {
    if (listing.kind !== "pack") continue;
    if (excludingPackId !== undefined && listing.id === excludingPackId) continue;
    if (!shown.has(listing.id)) continue;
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
 * `notWorkingOn` for `gameBuild` (drives the Play disc amber warning badge, §8). Only a mod
 * recognised by its hash can be marked: an unknown file has no catalogue record.
 */
export function hasEnabledMarkedMod(
  installedMods: readonly InstalledItem[],
  allListings: readonly CatalogueListing[],
  gameBuild: number | null,
): boolean {
  if (gameBuild === null) return false;

  const listingById = new Map<string, CatalogueListing>();
  for (const listing of allListings) {
    listingById.set(listing.id, listing);
  }

  for (const mod of installedMods) {
    if (!mod.enabled || mod.listingId === null) continue;
    const listing = listingById.get(mod.listingId) ?? null;
    if (resolveInstalledVersionMarks(mod.version, listing, gameBuild).marked) {
      return true;
    }
  }

  return false;
}

export interface BuildInstalledModEntriesOptions {
  mods: readonly InstalledItem[];
  listings: readonly CatalogueListing[];
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  installing?: Readonly<Record<string, InstallProgressEvent>>;
  duplicateIds?: readonly string[];
  /** Packs installed through Redline (`InstalledModsSnapshot.installedPacks`). */
  installedPacks?: readonly string[];
}

/** The name an unknown mod's page is asked for: no listing id can start with it. */
const LOCAL_OPEN_PREFIX = "local:";

/** The id a page is asked for when it opens an unknown or still-checking mod. */
export function localOpenId(modId: string): string {
  return `${LOCAL_OPEN_PREFIX}${modId}`;
}

/** The mod id inside a `localOpenId`, or null for any other id. */
export function parseLocalOpenId(openId: string): string | null {
  return openId.startsWith(LOCAL_OPEN_PREFIX) ? openId.slice(LOCAL_OPEN_PREFIX.length) : null;
}

/**
 * A pack's parts go on and off together. The game lets only one mod hold some slots (the tripod
 * skin, and the exclusive content profiles), so switching one mod on can switch another off. When
 * the one switched off is a part of a pack, the rest of that pack's parts that are still on would
 * be left half working: this names them so they can be switched off in the same move.
 *
 * `before` and `after` are the installed items around the change and `requestedIds` what was
 * asked for. A mod that was on, is off now and was not asked for is "displaced". Left alone:
 * the requested mods themselves, and a part that another pack, one not displaced, also lists
 * (that pack still needs it). Slots that are not exclusive never displace anything, so a change
 * to them gives an empty list.
 */
export function findPartsToSwitchOffWithDisplaced({
  before,
  after,
  requestedIds,
  listings,
  installedPacks = [],
}: {
  before: readonly InstalledItem[];
  after: readonly InstalledItem[];
  requestedIds: readonly string[];
  listings: readonly CatalogueListing[];
  installedPacks?: readonly string[];
}): string[] {
  const requested = new Set(requestedIds);
  const afterById = linkedItemsById(after);
  const wasOn = new Set(before.filter((item) => item.enabled).map((item) => item.id));
  const displaced = new Set(
    [...wasOn].filter((id) => {
      const now = afterById.get(id);
      return now !== undefined && !now.enabled && !requested.has(id);
    }),
  );
  if (displaced.size === 0) return [];

  const shown = resolveShownPacks(listings, afterById, installedPacks);
  const packs = listings.filter((listing) => listing.kind === "pack" && shown.has(listing.id));
  const isDisplaced = (pack: CatalogueListing) =>
    uniquePartIds(pack).some((id) => displaced.has(id));
  const stillNeeded = new Set(
    packs.filter((pack) => !isDisplaced(pack)).flatMap((pack) => uniquePartIds(pack)),
  );

  const toSwitchOff = new Set<string>();
  for (const pack of packs.filter(isDisplaced)) {
    for (const id of uniquePartIds(pack)) {
      if (afterById.get(id)?.enabled && !requested.has(id) && !stillNeeded.has(id)) {
        toSwitchOff.add(id);
      }
    }
  }
  return [...toSwitchOff];
}

/**
 * Finds shown packs that were switched off (displaced) because activating `requestedIds`
 * took over an exclusive slot they used. Sorted alphabetically by title for stable display.
 */
export function findDisplacedInstalledPacks({
  before,
  after,
  requestedIds,
  listings,
  installedPacks = [],
  activatingId,
}: {
  before: readonly InstalledItem[];
  after: readonly InstalledItem[];
  requestedIds: readonly string[];
  listings: readonly CatalogueListing[];
  installedPacks?: readonly string[];
  activatingId?: string;
}): CatalogueListing[] {
  const requested = new Set(requestedIds);
  const afterById = linkedItemsById(after);
  const wasOn = new Set(before.filter((item) => item.enabled).map((item) => item.id));
  const displaced = new Set(
    [...wasOn].filter((id) => {
      const now = afterById.get(id);
      return now !== undefined && !now.enabled && !requested.has(id);
    }),
  );
  if (displaced.size === 0) return [];

  const shown = resolveShownPacks(listings, afterById, installedPacks);
  const packs = listings.filter(
    (listing) =>
      listing.kind === "pack" &&
      shown.has(listing.id) &&
      listing.id !== activatingId &&
      uniquePartIds(packPartsOrEmpty(listing)).some((id) => displaced.has(id)),
  );
  packs.sort((a, b) => {
    const titleDiff = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    return titleDiff !== 0 ? titleDiff : a.id.localeCompare(b.id);
  });
  return packs;
}

function packPartsOrEmpty(listing: CatalogueListing): CatalogueListing {
  return listing;
}

/**
 * Builds a clear, player-facing notice when switching a mod or pack ON caused one or more
 * other installed packs to be switched OFF because they shared an exclusive slot.
 */
export function formatDisplacedPacksNotice(
  displacedPacks: readonly Pick<CatalogueListing, "title">[],
  newTitle: string,
): string | null {
  if (displacedPacks.length === 0) return null;
  const trimmedNew = newTitle.trim() || "another mod";
  const titles = displacedPacks.map((pack) => pack.title);
  const list =
    titles.length === 1
      ? titles[0]
      : titles.length === 2
        ? `${titles[0]} and ${titles[1]}`
        : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;
  return `Switched off ${list} because ${trimmedNew} uses the same slot.`;
}

/**
 * Merges installed disk mods with catalogue metadata, groups installed multi-part
 * packs into one tile (hiding their covered parts from the top-level gallery), and
 * sorts with favourites pinned first, then alphabetically by title (case-insensitive,
 * tie-break by id). Deliberately never sorts by `enabled` so toggling never jumps.
 *
 * A mod is linked to a listing only when its file hash matched one (`item.listingId`); every
 * other file is an unknown mod with its own name and description, or, while its hash is still
 * being worked out, a plain tile with nothing said about it.
 */
export function buildInstalledModEntries({
  mods,
  listings,
  gameBuild,
  favourites,
  installing = {},
  duplicateIds = [],
  installedPacks = [],
}: BuildInstalledModEntriesOptions): InstalledModEntry[] {
  const listingById = new Map<string, CatalogueListing>();
  for (const listing of listings) {
    listingById.set(listing.id, listing);
  }

  const installedById = linkedItemsById(mods);

  const duplicateSet = new Set(duplicateIds);
  const shownPacks = resolveShownPacks(listings, installedById, installedPacks);
  const coveredByInstalledPack = new Set<string>();
  const entries: InstalledModEntry[] = [];

  for (const listing of listings) {
    if (listing.kind !== "pack" || !shownPacks.has(listing.id)) continue;
    const packState = resolvePackInstalledState(
      listing,
      listings,
      installedById,
      gameBuild,
      installing,
      installedPacks,
    );

    const primaryPart = installedById.get(packState.installedPartIds[0]);
    if (!primaryPart) continue;

    for (const partId of packState.installedPartIds) {
      coveredByInstalledPack.add(partId);
    }

    entries.push({
      id: listing.id,
      openId: listing.id,
      installed: primaryPart,
      listing,
      unknown: false,
      title: listing.title,
      creator: creatorLine(listing),
      picture: resolvePictureUrl(listing.screenshots[0]),
      version: packState.version,
      kind: "pack",
      isPack: true,
      installedPartIds: packState.installedPartIds,
      updatablePartIds: packState.updatablePartIds,
      missingRequiredPartIds: packState.missingRequiredPartIds,
      updateWaiting: packState.updateWaiting,
      recommendedVersion: packState.updateWaiting
        ? packState.version || "pack-update"
        : null,
      marked: packState.marked,
      needsNewerGame: packState.needsNewerGame,
      pulledUnsafe: false,
      favourite: favourites.has(listing.id),
      scanned: packState.scanned,
      enabled: packState.enabled,
      installingPercent: packState.installingPercent,
      duplicate: packState.installedPartIds.some((id) => duplicateSet.has(id)),
    });
  }

  const catalogueUnavailable = listings.length === 0;

  for (const item of mods) {
    if (item.listingId !== null && coveredByInstalledPack.has(item.listingId)) continue;
    // A hidden part has no row of its own while its mod is here.
    if (
      item.listingId !== null &&
      isCoveredHiddenPart(item.listingId, listings, (id) => installedById.has(id))
    ) {
      continue;
    }

    if (item.listingId === null) {
      // Not recognised by its hash (or still being hashed): the file's own name, nothing from
      // the catalogue, never an update or a mark. When offline with a missing/damaged catalogue
      // cache (`listings` is empty), a file with valid `mod.json` metadata keeps its real
      // display name and author instead of being labelled "Unknown mod".
      const displayName = item.displayName.trim();
      const author = item.author.trim();
      const hasLocalManifest = displayName.length > 0 || author.length > 0;
      const unknown = isUnknownMod(item) && !(catalogueUnavailable && hasLocalManifest);
      entries.push({
        id: item.id,
        openId: localOpenId(item.id),
        installed: item,
        listing: null,
        unknown,
        title: displayName || item.id.trim() || UNKNOWN_MOD_CREATOR,
        creator: unknown ? UNKNOWN_MOD_CREATOR : author,
        picture: "",
        version: item.version.trim(),
        kind: "mod",
        isPack: false,
        installedPartIds: [],
        updatablePartIds: [],
        missingRequiredPartIds: [],
        updateWaiting: false,
        recommendedVersion: null,
        marked: false,
        needsNewerGame: false,
        pulledUnsafe: false,
        favourite: favourites.has(item.id),
        scanned: item.scanned,
        enabled: item.enabled,
        installingPercent: installing[item.id] ? installing[item.id].percent : null,
        duplicate: duplicateSet.has(item.id),
      });
      continue;
    }

    const listing = listingById.get(item.listingId) ?? null;
    const availability = listing
      ? resolveListingAvailability(listing, gameBuild, listings)
      : null;

    const version =
      item.version.trim() ||
      availability?.recommendedVersion?.version ||
      availability?.latestVersion?.version ||
      "";
    const kind: ListingKind = listing?.kind ?? unlistedKind(item);

    const updateStatus = resolveInstalledUpdate(
      item,
      listing,
      gameBuild,
      listings,
      availability ?? undefined,
    );
    const partUpdate = listing
      ? waitingHiddenParts(listing, listings, installedById, gameBuild)[0]
      : undefined;
    const marks = resolveInstalledVersionMarks(item.version, listing, gameBuild);

    const activeInstall = installing[item.id];

    entries.push({
      id: item.id,
      openId: item.id,
      installed: item,
      listing,
      unknown: false,
      title: listing?.title ?? (item.displayName.trim() || item.id),
      creator:
        listing
          ? creatorLine(listing)
          : item.author.trim() || (catalogueUnavailable ? "" : unlistedCreator(kind)),
      picture: listing ? resolvePictureUrl(listing.screenshots[0]) : "",
      version,
      kind,
      isPack: false,
      installedPartIds: [],
      updatablePartIds: [],
      missingRequiredPartIds: [],
      updateWaiting: updateStatus.updateWaiting || partUpdate !== undefined,
      recommendedVersion: updateStatus.recommendedVersion ?? partUpdate?.version ?? null,
      marked: marks.marked,
      needsNewerGame: marks.needsNewerGame,
      pulledUnsafe: item.pulled === "unsafe",
      favourite: favourites.has(item.id),
      scanned: item.scanned,
      enabled: item.enabled,
      installingPercent: activeInstall ? activeInstall.percent : null,
      duplicate: duplicateSet.has(item.id),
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

/** Mods, packs and overlays have the auto-update choice on their page; a tool does not. */
export function hasAutoUpdateMenu(kind: ListingKind): boolean {
  return kind === "mod" || kind === "pack" || kind === "overlay";
}

/**
 * An update that Redline must not start by itself: it would need something that is not on this PC
 * yet, or a newer Redline. It stays on offer and the Update button asks.
 */
export function updateWaitsForPlayer(
  listing: CatalogueListing,
  listings: readonly CatalogueListing[],
  lookup: DependencyLookup,
  redlineVersion: string | null,
): boolean {
  if (needsNewerRedline(listing, redlineVersion)) return true;
  const plan = planRequiredDependencies(listing.id, listings, lookup);
  return (
    plan.toInstall.length > 0 ||
    plan.missingFromCatalogue.length > 0 ||
    plan.onlyInPacks.length > 0
  );
}

/** An overlay update the background loop may start. */
export interface OverlayAutoUpdatePick {
  listingId: string;
  /** The version to install. */
  version: string;
  /** What the loop remembers so a failed or waiting update is not tried again this session. */
  attemptKey: string;
}

/**
 * The overlays the background loop may update now. Overlays follow the same auto-update setting
 * as mods (the listing's own choice, else the global one) with these differences: nothing runs
 * while the game runs or is being launched, a linked overlay ("unknown") is never picked, a
 * pack-only listing is never picked on its own, and a tool is never an overlay. The update
 * must be waiting by version or by file hash (`resolveInstalledUpdate`). Whether a file the
 * player changed stops the update is decided by Rust once the new ZIP is unpacked (the answer
 * is `waitingForPlayer`), so the attempt is remembered either way.
 */
export function pickOverlayAutoUpdates(input: {
  items: readonly InstalledItem[];
  listings: readonly CatalogueListing[];
  prefs: Pick<UpdatePreferences, "autoUpdateEnabled" | "perModOverrides">;
  gameBuild: number | null;
  gameRunning: boolean;
  launching: boolean;
  installing: Readonly<Record<string, unknown>>;
  attempted: ReadonlySet<string>;
  /** True for an update that has to wait for the player (`updateWaitsForPlayer`). */
  waits?: (listing: CatalogueListing) => boolean;
}): OverlayAutoUpdatePick[] {
  const { items, listings, prefs, gameBuild, gameRunning, launching, installing, attempted } =
    input;
  if (gameRunning || launching || gameBuild === null) return [];

  const listingById = new Map(listings.map((listing) => [listing.id, listing] as const));
  const picks: OverlayAutoUpdatePick[] = [];
  for (const item of items) {
    if (item.slot !== "overlay" || item.listingId === null || installing[item.id]) continue;
    if (isAdoptedOverlayVersion(item.version)) continue;
    const listing = listingById.get(item.listingId);
    if (!listing || listing.kind !== "overlay") continue;
    if (isHiddenPart(listing)) {
      // It follows the setting of the mod it belongs to.
      const owners = ownersOfHiddenPart(listing.id, listings).filter((owner) =>
        items.some((other) => other.listingId === owner.id),
      );
      if (!owners.some((owner) => resolveAutoUpdate(prefs, owner.id))) continue;
    } else if (!resolveAutoUpdate(prefs, listing.id)) continue;

    const status = resolveInstalledUpdate(item, listing, gameBuild, listings);
    if (!status.updateWaiting || !status.recommendedVersion) continue;

    const target = listing.versions.find((entry) => entry.version === status.recommendedVersion);
    const attemptKey = `${listing.id}@${status.recommendedVersion}#${target?.bundleSha256 ?? ""}`;
    if (attempted.has(attemptKey) || input.waits?.(listing)) continue;
    picks.push({ listingId: listing.id, version: status.recommendedVersion, attemptKey });
  }
  return picks;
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
 * store: the file has a description. The page then labels it "From the mod file".
 */
export function usesModFileDescription(mod: InstalledModInfo): boolean {
  return modFileDescription(mod).length > 0;
}

/**
 * Synthesizes a read-only `CatalogueListing` for a mod Redline does not know, so opening it from
 * My Mods still opens a full Mod Page (Rule 6, F5). It carries only what the file says about
 * itself, never anything from the catalogue, whatever id the file wears.
 */
/** What stands in the creator's place when nobody knows who made it. */
function unlistedCreator(kind: ListingKind): string {
  return kind === "mod" ? UNKNOWN_MOD_CREATOR : "No longer in the mods list";
}

/** The kind of an installed thing that has no listing: Redline's own record says it. */
function unlistedKind(item: Pick<InstalledModInfo, "slot">): ListingKind {
  return item.slot === "overlay" || item.slot === "tool" ? item.slot : "mod";
}

export function createLocalListingFallback(
  mod: InstalledModInfo,
  options: { catalogueUnavailable?: boolean } = {},
): CatalogueListing {
  const displayName = mod.displayName.trim();
  const author = mod.author.trim();
  const hasLocalManifest = displayName.length > 0 || author.length > 0;
  const offlineFallback = Boolean(options.catalogueUnavailable) && hasLocalManifest;
  const title = displayName || mod.id.trim() || UNKNOWN_MOD_CREATOR;
  const version = mod.version.trim();
  const kind = unlistedKind(mod);

  return {
    id: mod.id,
    kind,
    category: mod.slot.trim() || "mod",
    title,
    // Until its hash is known nothing wrong is said about the file: no "unknown" yet.
    // When offline with a missing/damaged catalogue cache, keep the mod's own metadata rather
    // than calling it "Unknown mod".
    creator: mod.hashPending
      ? author || "Checking the file"
      : offlineFallback || (kind !== "mod" && author)
        ? author
        : unlistedCreator(kind),
    description:
      modFileDescription(mod) ||
      (mod.hashPending
        ? "Redline is still checking this file."
        : offlineFallback
          ? "The mods list isn't available offline. Showing details from the mod file."
          : kind !== "mod"
            ? `This is no longer in the mods list. What you have keeps working, and you can ${
                kind === "overlay" ? "turn it off or remove it" : "remove it"
              } at any time.`
          : "Redline doesn't know this file: it matches no mod in the mods list."),
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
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
      creator: creatorLine(listing),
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
