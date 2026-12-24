import { describe, expect, it } from "vitest";
import type { InstalledItem } from "@/catalogue/installed-match";
import type {
  CatalogueListing,
  CatalogueVersion,
  NewsPost,
} from "@/catalogue/types";
import type { DownloadCountsMap } from "@/screens/browse/catalogue-logic";
import { buildInstalledModEntries } from "@/screens/my-mods/my-mods-logic";
import {
  formatCatalogueAge,
  formatOfflineHoverText,
  isCatalogueExpiredForDownloads,
  selectHomeFeatured,
  selectHomeNews,
  selectHomeTrending,
  selectHomeYourMods,
} from "./home-logic";

const BUILD = 27174492;

function makeVersion(
  overrides: Partial<CatalogueVersion> = {},
): CatalogueVersion {
  return {
    version: "1.0.0",
    gameBuild: BUILD,
    date: "2026-12-01",
    notes: "Release notes",
    bundleSha256: "a".repeat(64),
    sizeBytes: 1024 * 1024,
    fileUrl: "https://files.wotwmods.download/mods/example/1.0.0.wotwmod",
    fallbackUrl: null,
    pulled: null,
    notWorkingOn: [],
    ...overrides,
  };
}

function makeListing(
  overrides: Partial<CatalogueListing> = {},
): CatalogueListing {
  return {
    id: "example.mod",
    kind: "mod",
    category: "creature",
    title: "Example Mod",
    creator: "Creator",
    description: "Description",
    coOwners: [],
    screenshots: ["https://files.wotwmods.download/pics/example.mod/1.webp"],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [makeVersion()],
    ...overrides,
  };
}

function makeInstalled(overrides: Partial<InstalledItem> = {}): InstalledItem {
  const id = overrides.id ?? "example.mod";
  return {
    id,
    displayName: "Example Mod",
    version: "1.0.0",
    author: "Creator",
    slot: "creature",
    enabled: false,
    scanned: true,
    sizeBytes: 4096,
    isFolder: false,
    listingId: id,
    matchedVersion: "1.0.0",
    pulled: null,
    ...overrides,
  };
}

function makePost(overrides: Partial<NewsPost> = {}): NewsPost {
  return {
    id: "post-1",
    title: "Update",
    date: "2026-12-01",
    picture: "https://files.wotwmods.download/pics/news/1.webp",
    body: "Plain text update body.",
    ...overrides,
  };
}

describe("selectHomeYourMods", () => {
  it("preserves favourites-first order and caps the shelf to 5 entries by default", () => {
    const listings = [
      makeListing({ id: "mod.a", title: "Alpha" }),
      makeListing({ id: "mod.b", title: "Bravo" }),
      makeListing({ id: "mod.c", title: "Charlie" }),
      makeListing({ id: "mod.d", title: "Delta" }),
      makeListing({ id: "mod.e", title: "Echo" }),
      makeListing({ id: "mod.z", title: "Zeta" }),
      makeListing({ id: "mod.y", title: "Yankee" }),
    ];
    const mods = listings.map((listing) => makeInstalled({ id: listing.id }));
    const entries = buildInstalledModEntries({
      mods,
      listings,
      gameBuild: BUILD,
      favourites: new Set(["mod.z", "mod.y"]),
    });

    const selected = selectHomeYourMods(entries);
    expect(selected.map((entry) => entry.id)).toEqual([
      "mod.y",
      "mod.z",
      "mod.a",
      "mod.b",
      "mod.c",
    ]);

    expect(selectHomeYourMods(entries, 2).map((entry) => entry.id)).toEqual([
      "mod.y",
      "mod.z",
    ]);
    expect(selectHomeYourMods([], 5)).toEqual([]);
    expect(selectHomeYourMods(entries, 0)).toEqual([]);
  });
});

describe("selectHomeNews", () => {
  it("sorts newest-first by date, preserves original order on ties, returns all when limit is omitted, and respects explicit limits", () => {
    const posts: NewsPost[] = [
      makePost({ id: "old", date: "2026-10-01" }),
      makePost({ id: "tie-first", date: "2026-12-10" }),
      makePost({ id: "newest", date: "2026-12-14T10:00:00Z" }),
      makePost({ id: "tie-second", date: "2026-12-10" }),
      makePost({ id: "mid-1", date: "2026-11-20" }),
      makePost({ id: "mid-2", date: "2026-11-15" }),
      makePost({ id: "mid-3", date: "2026-11-10" }),
    ];

    const selected = selectHomeNews(posts);
    expect(selected.map((post) => post.id)).toEqual([
      "newest",
      "tie-first",
      "tie-second",
      "mid-1",
      "mid-2",
      "mid-3",
      "old",
    ]);

    expect(selectHomeNews(posts, 3).map((post) => post.id)).toEqual([
      "newest",
      "tie-first",
      "tie-second",
    ]);
    expect(selectHomeNews(posts, 0)).toEqual([]);
    expect(selectHomeNews([])).toEqual([]);
  });
});

describe("selectHomeFeatured", () => {
  it("picks the single featured listing and preserves its favourite flag", () => {
    const listings: CatalogueListing[] = [
      makeListing({ id: "mod.regular", title: "Regular Mod" }),
      makeListing({
        id: "mod.featured",
        title: "Featured Spotlight",
        labels: ["featured"],
      }),
    ];

    const selected = selectHomeFeatured(listings, {
      gameBuild: BUILD,
      favourites: new Set(["mod.featured"]),
    });

    expect(selected).not.toBeNull();
    expect(selected?.listing.id).toBe("mod.featured");
    expect(selected?.favourite).toBe(true);
  });

  it("ignores packOnly, brokenForBuilds, needsNewerGame, and marked listings", () => {
    const listings: CatalogueListing[] = [
      makeListing({
        id: "mod.pack-only",
        title: "Pack Only Featured",
        labels: ["featured"],
        packOnly: true,
      }),
      makeListing({
        id: "mod.broken",
        title: "Broken Featured",
        labels: ["featured"],
        brokenForBuilds: [BUILD],
      }),
      makeListing({
        id: "mod.future",
        title: "Future Featured",
        labels: ["featured"],
        versions: [makeVersion({ gameBuild: BUILD + 100 })],
      }),
      makeListing({
        id: "mod.marked",
        title: "Marked Featured",
        labels: ["featured"],
        versions: [makeVersion({ notWorkingOn: [BUILD] })],
      }),
    ];

    const selected = selectHomeFeatured(listings, {
      gameBuild: BUILD,
      downloadCounts: {
        "mod.pack-only": { total: 50_000, recent7d: 5_000 },
        "mod.broken": { total: 40_000, recent7d: 4_000 },
      },
    });
    expect(selected).toBeNull();
  });

  it("picks the highest-ranked featured listing by total downloads, then latest version date, then title", () => {
    const listings: CatalogueListing[] = [
      makeListing({
        id: "mod.low-dl",
        title: "Alpha Featured",
        labels: ["featured"],
        versions: [makeVersion({ date: "2026-12-15" })],
      }),
      makeListing({
        id: "mod.high-dl",
        title: "Zeta Featured",
        labels: ["featured"],
        versions: [makeVersion({ date: "2026-11-01" })],
      }),
      makeListing({
        id: "mod.not-featured",
        title: "Most Downloaded Non-Featured",
        labels: ["updated"],
      }),
    ];

    const selected = selectHomeFeatured(listings, {
      gameBuild: BUILD,
      downloadCounts: {
        "mod.not-featured": { total: 999_999, recent7d: 9_999 },
        "mod.low-dl": { total: 200, recent7d: 50 },
        "mod.high-dl": { total: 1_500, recent7d: 20 },
      },
    });
    expect(selected?.listing.id).toBe("mod.high-dl");

    // On equal downloads, latest version date desc wins, then title asc.
    const dateTiebreak = selectHomeFeatured(
      [
        makeListing({
          id: "mod.older",
          title: "Alpha",
          labels: ["featured"],
          versions: [makeVersion({ date: "2026-12-01" })],
        }),
        makeListing({
          id: "mod.newer-b",
          title: "Bravo",
          labels: ["featured"],
          versions: [makeVersion({ date: "2026-12-10" })],
        }),
        makeListing({
          id: "mod.newer-a",
          title: "Alpha New",
          labels: ["featured"],
          versions: [makeVersion({ date: "2026-12-10" })],
        }),
      ],
      { gameBuild: BUILD },
    );
    expect(dateTiebreak?.listing.id).toBe("mod.newer-a");
  });

  it("returns null when no listing is featured", () => {
    expect(selectHomeFeatured([], { gameBuild: BUILD })).toBeNull();
    expect(
      selectHomeFeatured(
        [makeListing({ id: "mod.a", labels: ["testing", "updated"] })],
        { gameBuild: BUILD },
      ),
    ).toBeNull();
  });
});

describe("selectHomeTrending", () => {
  it("hides brokenForBuilds, needsNewerGame, and marked listings, and sorts Popular vs Downloads without reordering favourites", () => {
    const listings: CatalogueListing[] = [
      makeListing({
        id: "mod.broken",
        title: "Broken Build",
        brokenForBuilds: [BUILD],
        versions: [makeVersion({ date: "2026-12-14" })],
      }),
      makeListing({
        id: "mod.future",
        title: "Future Build",
        versions: [makeVersion({ gameBuild: BUILD + 100, date: "2026-12-14" })],
      }),
      makeListing({
        id: "mod.marked",
        title: "Marked Broken",
        versions: [
          makeVersion({ notWorkingOn: [BUILD], date: "2026-12-14" }),
        ],
      }),
      makeListing({
        id: "mod.steady",
        title: "Steady Hit",
        versions: [makeVersion({ date: "2026-11-01" })],
      }),
      makeListing({
        id: "mod.rising",
        title: "Rising Star",
        versions: [makeVersion({ date: "2026-12-05" })],
      }),
      makeListing({
        id: "mod.classic",
        title: "Classic Pack",
        versions: [makeVersion({ date: "2026-10-01" })],
      }),
      makeListing({
        id: "mod.fresh",
        title: "Fresh Release",
        versions: [makeVersion({ date: "2026-12-12" })],
      }),
      makeListing({
        id: "mod.alpha-tie",
        title: "Alpha Tie",
        versions: [makeVersion({ date: "2026-12-12" })],
      }),
    ];

    const counts: DownloadCountsMap = {
      "mod.broken": { total: 99_999, recent7d: 9_999 },
      "mod.future": { total: 88_888, recent7d: 8_888 },
      "mod.marked": { total: 77_777, recent7d: 7_777 },
      "mod.steady": { total: 5_000, recent7d: 200 },
      "mod.rising": { total: 800, recent7d: 650 },
      "mod.classic": { total: 12_000, recent7d: 50 },
    };

    const favourites = new Set(["mod.classic"]);

    const popular = selectHomeTrending(listings, {
      gameBuild: BUILD,
      sort: "popular",
      downloadCounts: counts,
      favourites,
    });
    expect(popular.map((item) => item.listing.id)).toEqual([
      "mod.rising",
      "mod.steady",
      "mod.classic",
      "mod.alpha-tie",
    ]);
    // Favourites flag is preserved for the tile heart without promoting it to slot 0.
    expect(popular[0].favourite).toBe(false);
    expect(popular[2].favourite).toBe(true);

    const byDownloads = selectHomeTrending(listings, {
      gameBuild: BUILD,
      sort: "downloads",
      downloadCounts: counts,
      favourites,
    });
    expect(byDownloads.map((item) => item.listing.id)).toEqual([
      "mod.classic",
      "mod.steady",
      "mod.rising",
      "mod.alpha-tie",
    ]);
  });

  it("hides a pack's own mods from Trending but still ranks the pack by their summed downloads", () => {
    const listings = [
      makeListing({ id: "part.skin", title: "Skin", packOnly: true }),
      makeListing({ id: "part.horns", title: "Horns", packOnly: true }),
      makeListing({
        id: "the.pack",
        kind: "pack",
        title: "The Pack",
        parts: [
          { modId: "part.skin", required: true },
          { modId: "part.horns", required: true },
        ],
      }),
      makeListing({ id: "solo.mod", title: "Solo" }),
    ];
    const counts: DownloadCountsMap = {
      "part.skin": { total: 300, recent7d: 30 },
      "part.horns": { total: 200, recent7d: 25 },
      "solo.mod": { total: 400, recent7d: 40 },
    };

    const byDownloads = selectHomeTrending(listings, {
      gameBuild: BUILD,
      sort: "downloads",
      downloadCounts: counts,
    });
    // 300 + 200 = 500 for the pack beats the solo mod's 400; the parts are not listed.
    expect(byDownloads.map((item) => item.listing.id)).toEqual(["the.pack", "solo.mod"]);

    const popular = selectHomeTrending(listings, {
      gameBuild: BUILD,
      sort: "popular",
      downloadCounts: counts,
    });
    // 30 + 25 = 55 recent for the pack beats 40.
    expect(popular.map((item) => item.listing.id)).toEqual(["the.pack", "solo.mod"]);
  });

  it("re-exports catalogue age and offline hover helpers cleanly", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    expect(formatCatalogueAge("2026-12-11T12:00:00Z", now)).toBe("3 days old");
    expect(isCatalogueExpiredForDownloads("2026-11-10T12:00:00Z", now)).toBe(
      true,
    );
    const hover = formatOfflineHoverText({
      networkOffline: true,
      generatedAt: "2026-12-11T12:00:00Z",
      now,
    });
    expect(hover).toBe("Offline · mods list is 3 days old.");
    expect(hover.length).toBeLessThanOrEqual(75);
  });
});
