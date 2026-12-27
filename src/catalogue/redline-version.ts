import type { CatalogueListing } from "./types";

function parse(version: string): number[] | null {
  return /^\d+\.\d+\.\d+$/.test(version) ? version.split(".").map(Number) : null;
}

/**
 * Whether this Redline (`current`) is too old to install the listing. An unknown `current` says
 * no: Rust checks again before anything is downloaded.
 */
export function needsNewerRedline(
  listing: Pick<CatalogueListing, "needsRedline"> | null | undefined,
  current: string | null,
): boolean {
  if (!listing?.needsRedline || !current) return false;
  const needed = parse(listing.needsRedline);
  const have = parse(current);
  if (!needed || !have) return true;
  const at = needed.findIndex((part, index) => part !== have[index]);
  return at !== -1 && needed[at] > have[at];
}
