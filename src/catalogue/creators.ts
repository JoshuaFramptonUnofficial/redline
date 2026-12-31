import type { CatalogueListing } from "./types";

/** Everybody who made it: the owner first, then the co-owners in the order they were set. */
export function creatorNames(
  listing: Pick<CatalogueListing, "creator" | "coOwners">,
): string[] {
  return [listing.creator, ...listing.coOwners.filter((name) => name !== listing.creator)];
}

/** What stands between two names: "A & B", "A, B & C". `index` is the name that comes next. */
export function creatorJoint(index: number, count: number): string {
  if (index === 0) return "";
  return index === count - 1 ? " & " : ", ";
}

/** The names as one line, for tiles and sentences. */
export function creatorLine(listing: Pick<CatalogueListing, "creator" | "coOwners">): string {
  const names = creatorNames(listing);
  return names.map((name, index) => creatorJoint(index, names.length) + name).join("");
}
