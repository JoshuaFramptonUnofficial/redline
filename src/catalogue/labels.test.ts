import { describe, expect, it } from "vitest";
import {
  isListingFeatured,
  LISTING_LABEL_ORDER,
  listingLabels,
  normalizeListingLabels,
} from "./labels";

describe("listingLabels", () => {
  it("returns active known labels in canonical order (featured -> testing -> updated)", () => {
    expect(LISTING_LABEL_ORDER).toEqual(["featured", "testing", "updated"]);
    expect(listingLabels({ labels: ["updated", "testing", "featured"] })).toEqual([
      "featured",
      "testing",
      "updated",
    ]);
    expect(listingLabels({ labels: ["updated", "featured"] })).toEqual(["featured", "updated"]);
  });

  it("falls back to testing when labels is absent and listing.testing is true", () => {
    expect(listingLabels({ testing: true })).toEqual(["testing"]);
    expect(listingLabels({ testing: false })).toEqual([]);
    expect(listingLabels({})).toEqual([]);
    expect(listingLabels(null)).toEqual([]);
    expect(listingLabels(undefined)).toEqual([]);
  });

  it("ensures testing is included when listing.testing is true even if labels omits it", () => {
    expect(listingLabels({ labels: ["updated", "featured"], testing: true })).toEqual([
      "featured",
      "testing",
      "updated",
    ]);
    expect(listingLabels({ labels: [], testing: true })).toEqual(["testing"]);
  });

  it("deduplicates, normalizes case, and ignores unknown future labels", () => {
    expect(
      normalizeListingLabels(["Updated", "FEATURED", "featured", "staff-pick", "  testing  "]),
    ).toEqual(["featured", "testing", "updated"]);
    expect(listingLabels({ labels: ["unknown-future-label"] })).toEqual([]);
  });

  it("reports whether a listing is featured", () => {
    expect(isListingFeatured({ labels: ["featured"] })).toBe(true);
    expect(isListingFeatured({ labels: ["updated", "Featured"] })).toBe(true);
    expect(isListingFeatured({ labels: ["testing", "updated"] })).toBe(false);
    expect(isListingFeatured({ testing: true })).toBe(false);
    expect(isListingFeatured(null)).toBe(false);
  });
});
