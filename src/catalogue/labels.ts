import type { CatalogueListing, ListingLabel } from "./types";

/** Canonical display order for known listing labels. */
export const LISTING_LABEL_ORDER: readonly ListingLabel[] = [
  "featured",
  "testing",
  "updated",
] as const;

const KNOWN_LABELS: ReadonlySet<string> = new Set(LISTING_LABEL_ORDER);

function isKnownLabel(value: string): value is ListingLabel {
  return KNOWN_LABELS.has(value);
}

/**
 * Filters and deduplicates raw label strings to the known listing labels in canonical order:
 * `featured`, `testing`, `updated`.
 */
export function normalizeListingLabels(labels: readonly string[] | undefined): ListingLabel[] {
  if (!labels || labels.length === 0) return [];
  const present = new Set<ListingLabel>();
  for (const raw of labels) {
    const normalized = raw.trim().toLowerCase();
    if (isKnownLabel(normalized)) {
      present.add(normalized);
    }
  }
  return LISTING_LABEL_ORDER.filter((label) => present.has(label));
}

/**
 * Returns a listing's active known labels in canonical order (`["featured", "testing", "updated"]`).
 * Falls back to `["testing"]` when `labels` is absent and `listing.testing` is true, and always
 * includes `"testing"` when `listing.testing === true`.
 */
export function listingLabels(
  listing: Pick<CatalogueListing, "labels" | "testing"> | null | undefined,
): ListingLabel[] {
  if (!listing) return [];
  const present = new Set<ListingLabel>(normalizeListingLabels(listing.labels));
  if (listing.testing === true) {
    present.add("testing");
  }
  return LISTING_LABEL_ORDER.filter((label) => present.has(label));
}

/** True when a listing carries the `"featured"` label. */
export function isListingFeatured(
  listing: Pick<CatalogueListing, "labels" | "testing"> | null | undefined,
): boolean {
  return listingLabels(listing).includes("featured");
}
