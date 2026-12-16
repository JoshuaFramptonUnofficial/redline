// Recognising an installed mod: by the SHA-256 of its file, and by nothing else.
//
// The id and name inside a `.wotwmod` are written by whoever made the file, so anyone can copy
// them from a listed mod onto something else. The hash of the whole file cannot be faked, so
// a file is "the catalogue's mod" only when its hash equals the `bundleSha256` of one of that
// listing's versions. Everything else is an unknown mod: it keeps its own name and
// description, can be switched and removed, and is never linked to the catalogue, never offered
// an update and never counted as part of a pack.

import type { InstalledModInfo } from "@/bridge/types";
import type { CatalogueListing, CatalogueVersion, PulledReason } from "./types";

const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface HashMatch {
  listing: CatalogueListing;
  version: CatalogueVersion;
}

/** Every catalogue version of every mod listing, by the lower-case hash of its file. */
export type HashIndex = ReadonlyMap<string, readonly HashMatch[]>;

/**
 * Builds the hash index. Only mod listings have a `.wotwmod` file (a pack's parts are mod
 * listings of their own; tools and overlays are zips Redline tracks itself). A hash held by
 * several listings or versions keeps all of them, in catalogue order. Pulled versions stay in
 * it: an installed copy of a version pulled later still matches its listing.
 */
export function buildHashIndex(listings: readonly CatalogueListing[]): HashIndex {
  const index = new Map<string, HashMatch[]>();
  for (const listing of listings) {
    if (listing.kind !== "mod") continue;
    for (const version of listing.versions) {
      const hash = version.bundleSha256.trim().toLowerCase();
      if (!SHA256_HEX.test(hash)) continue;
      const matches = index.get(hash);
      if (matches) matches.push({ listing, version });
      else index.set(hash, [{ listing, version }]);
    }
  }
  return index;
}

/**
 * The catalogue listing and version a `.wotwmod` file is, or null. A folder has no file hash and
 * never matches; neither does a file whose hash is not known yet. The hash must belong to a
 * listing whose id is the id the file itself carries: the installer only ever writes a file
 * under its listing's id, so a hash held by another listing's version is not a match.
 */
export function matchInstalledMod(mod: InstalledModInfo, index: HashIndex): HashMatch | null {
  if (mod.isFolder) return null;
  const hash = mod.sha256?.trim().toLowerCase();
  if (!hash || !SHA256_HEX.test(hash)) return null;
  const candidates = index.get(hash);
  if (!candidates) return null;
  return candidates.find((candidate) => candidate.listing.id === mod.id) ?? null;
}

/**
 * One thing on this PC, as the interface sees it: the file read from disk plus what the
 * catalogue says it is. `id` is still the id inside the file, which is what the switch and
 * Remove act on; `listingId` is the catalogue listing it was recognised as.
 */
export interface InstalledItem extends InstalledModInfo {
  /**
   * The catalogue listing recognised by the file's hash (equal to `id`), or the tool or overlay
   * Redline itself installed. Null for an unknown mod and while the hash is still pending.
   */
  listingId: string | null;
  /** The catalogue version whose file hash matched; null when `listingId` is. */
  matchedVersion: string | null;
  /** Why the matched version was pulled from the list, if it was (an installed copy stays). */
  pulled: PulledReason | null;
}

/**
 * What is on this PC, by listing id (see `linkedItemsById`). `hashesPending` is true while some
 * file's hash is still being worked out: such a file is not in the map yet, though it may turn
 * out to be a part of a pack, so nothing may be said about a part being missing until it settles.
 */
export type InstalledLookup = ReadonlyMap<string, InstalledItem> & {
  readonly hashesPending: boolean;
};

/** The mods Redline cannot name: not recognised by hash, and not waiting for a hash either. */
export function isUnknownMod(item: InstalledItem): boolean {
  return item.listingId === null && !item.hashPending;
}

/** Turns a mod read from disk into an item: linked to its listing by hash, or not linked at all. */
export function resolveInstalledMod(mod: InstalledModInfo, index: HashIndex): InstalledItem {
  const match = matchInstalledMod(mod, index);
  if (!match) {
    return { ...mod, listingId: null, matchedVersion: null, pulled: null };
  }
  return {
    ...mod,
    // The version the catalogue knows the file by: update checks compare against it.
    version: match.version.version,
    listingId: match.listing.id,
    matchedVersion: match.version.version,
    pulled: match.version.pulled,
  };
}
