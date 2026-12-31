import type { CatalogueListing } from "./types";

/**
 * A hidden part: an overlay that belongs to a mod and is shown nowhere by itself, such as the
 * OpenRH part of 05 Revive. The mod names it as a recommended dependency; it is installed,
 * updated and removed together with the mod.
 */
export function isHiddenPart(
  listing: Pick<CatalogueListing, "kind" | "packOnly"> | null | undefined,
): boolean {
  return listing?.kind === "overlay" && listing.packOnly === true;
}

/** The hidden parts of a mod. */
export function hiddenPartsOf(
  listing: Pick<CatalogueListing, "dependencies">,
  listings: readonly CatalogueListing[],
): CatalogueListing[] {
  const ids = new Set((listing.dependencies ?? []).map((dependency) => dependency.listingId));
  return listings.filter((entry) => ids.has(entry.id) && isHiddenPart(entry));
}

/** The mods a hidden part belongs to; none when `partId` is not one. */
export function ownersOfHiddenPart(
  partId: string,
  listings: readonly CatalogueListing[],
): CatalogueListing[] {
  if (!isHiddenPart(listings.find((entry) => entry.id === partId))) return [];
  return listings.filter((entry) =>
    (entry.dependencies ?? []).some((dependency) => dependency.listingId === partId),
  );
}

/** True for a hidden part with one of its mods on this PC: that mod speaks for it. */
export function isCoveredHiddenPart(
  partId: string,
  listings: readonly CatalogueListing[],
  isInstalled: (id: string) => boolean,
): boolean {
  return ownersOfHiddenPart(partId, listings).some((owner) => isInstalled(owner.id));
}

/** The hidden parts nobody needs any more once `removedId` is gone. */
export function hiddenPartsLeftBehind(
  removedId: string,
  listings: readonly CatalogueListing[],
  isInstalled: (id: string) => boolean,
): string[] {
  const removed = listings.find((entry) => entry.id === removedId);
  if (!removed) return [];
  return hiddenPartsOf(removed, listings)
    .map((part) => part.id)
    .filter(
      (partId) =>
        isInstalled(partId) &&
        !ownersOfHiddenPart(partId, listings).some(
          (owner) => owner.id !== removedId && isInstalled(owner.id),
        ),
    );
}
