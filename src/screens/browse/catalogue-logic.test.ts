// @ts-expect-error -- @types/node is not installed; Vitest runs in Node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Catalogue, CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import { validateCatalogue } from "@/catalogue/validate";
import {
  APPROVED_IMAGE_ORIGIN,
  DEEP_LINK_FINISH_NOTICE,
  DEEP_LINK_OFFLINE_NOTICE,
  DEEP_LINK_UNKNOWN_NOTICE,
  DEFAULT_BROWSE_FILTERS,
  filterAndSortListings,
  formatCatalogueAge,
  formatOfflineHoverText,
  hasActiveFilters,
  isApprovedImageUrl,
  isCatalogueExpiredForDownloads,
  isCatalogueStale,
  isVersionDownloadableOnBuild,
  resolveDeepLink,
  resolveDownloadNumbers,
  resolveListingAvailability,
  sortVersionsNewestFirst,
  withPackDownloadTotals,
  type BrowseFilters,
  type BrowseSort,
  type DeepLinkContext,
  type DownloadCountsMap,
} from "./catalogue-logic";
import { resolvePictureUrl, resolvePictureUrls } from "./dev-pictures";
import { kindLabel, MOD_KINDS } from "./kinds";

const FIXTURE_URL = new URL("../../../fixtures/catalogue/catalogue.json", import.meta.url);
const envelope = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as { payload: unknown };
const fixtureCatalogue: Catalogue = validateCatalogue(envelope.payload);

const CURRENT_BUILD = 27174492;
const OLD_BUILD = 27170000;
const NEXT_BUILD = 27180000;

function listingById(id: string, listings: readonly CatalogueListing[] = fixtureCatalogue.listings): CatalogueListing {
  const found = listings.find((listing) => listing.id === id);
  if (!found) {
    throw new Error(`Expected fixture listing "${id}"`);
  }
  return found;
}

function makeVersion(overrides: Partial<CatalogueVersion> = {}): CatalogueVersion {
  return {
    version: "1.0.0",
    gameBuild: CURRENT_BUILD,
    date: "2026-12-01",
    notes: "Initial release.",
    bundleSha256: "a".repeat(64),
    sizeBytes: 1_000_000,
    fileUrl: `${APPROVED_IMAGE_ORIGIN}/mods/test.mod/1.0.0/test-mod-1.0.0.wotwmod`,
    fallbackUrl: null,
    pulled: null,
    notWorkingOn: [],
    ...overrides,
  };
}

function makeListing(overrides: Partial<CatalogueListing> = {}): CatalogueListing {
  return {
    id: "test.mod",
    kind: "mod",
    category: "creature",
    title: "Test Mod",
    creator: "Test Creator",
    description: "A test mod description.",
    coOwners: [],
    screenshots: [`${APPROVED_IMAGE_ORIGIN}/pics/test.mod/1.webp`],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [makeVersion()],
    ...overrides,
  };
}

function filtersWith(patch: Partial<BrowseFilters>): BrowseFilters {
  return { ...DEFAULT_BROWSE_FILTERS, ...patch };
}

describe("kinds", () => {
  it("lists all 17 kinds from DESIGN-LANGUAGE §5.3 plus Overlay", () => {
    expect(MOD_KINDS).toHaveLength(18);
    expect(MOD_KINDS.map((option) => option.id)).toEqual([
      "creature",
      "tripod_skin",
      "probe",
      "vehicle",
      "map",
      "item",
      "script",
      "weapon",
      "sound_pack",
      "civilian_skin",
      "character_skin",
      "alien_skin",
      "alien",
      "translation",
      "ui_theme",
      "rules_preset",
      "tool",
      "overlay",
    ]);
  });

  it("formats known, tool, and unknown future categories", () => {
    expect(kindLabel("tripod_skin", "mod")).toBe("Tripod skin");
    expect(kindLabel("ui_theme", "mod")).toBe("UI theme");
    expect(kindLabel("ui-theme", "mod")).toBe("UI theme");
    expect(kindLabel("utilities", "tool")).toBe("Tool");
    expect(kindLabel("script", "overlay")).toBe("Overlay");
    expect(kindLabel("game_mode", "mod")).toBe("Game Mode");
    expect(kindLabel("", "pack")).toBe("Pack");
  });
});

describe("isApprovedImageUrl and dev picture resolution", () => {
  it("accepts only HTTPS URLs on the approved catalogue origin", () => {
    expect(isApprovedImageUrl(`${APPROVED_IMAGE_ORIGIN}/pics/ironclad.tripod/1.webp`)).toBe(true);
    expect(isApprovedImageUrl("http://files.wotwmods.download/pics/a.webp")).toBe(false);
    expect(isApprovedImageUrl("https://evil.example/pics/a.webp")).toBe(false);
    expect(isApprovedImageUrl("https://files.wotwmods.download.evil.example/pics/a.webp")).toBe(false);
    expect(isApprovedImageUrl("https://user:pass@files.wotwmods.download/pics/a.webp")).toBe(false);
    expect(isApprovedImageUrl("javascript:alert(1)")).toBe(false);
    expect(isApprovedImageUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isApprovedImageUrl("not a url")).toBe(false);
    expect(isApprovedImageUrl("")).toBe(false);
  });

  it("resolves approved URLs, maps dev pictures in DEV, and drops unapproved ones", () => {
    const remote = `${APPROVED_IMAGE_ORIGIN}/pics/ironclad.tripod/1.webp`;
    expect(resolvePictureUrl(remote)).toBe(remote);
    expect(resolvePictureUrl("http://files.wotwmods.download/pics/ironclad.tripod/1.webp")).toBe("");
    expect(resolvePictureUrl(undefined)).toBe("");
    expect(
      resolvePictureUrls([
        remote,
        "https://unapproved.example/pic.webp",
        `${APPROVED_IMAGE_ORIGIN}/pics/ironclad.tripod/2.webp`,
      ]),
    ).toEqual([remote, `${APPROVED_IMAGE_ORIGIN}/pics/ironclad.tripod/2.webp`]);

    const devUrls = [1, 2, 3, 4].map(
      (n) => `${APPROVED_IMAGE_ORIGIN}/pics/legacy05.module3-active-26369083/${n}.webp`,
    );
    const resolvedDev = resolvePictureUrls(devUrls);
    expect(resolvedDev).toHaveLength(4);
    expect(resolvedDev[0]).toContain("05-revive-11.jpg");
    expect(resolvedDev[1]).toContain("05-revive-12.jpg");
    expect(resolvedDev[2]).toContain("05-revive-13.jpg");
    expect(resolvedDev[3]).toContain("05-revive-14.jpg");
  });
});

describe("isCatalogueStale, expiry, age formatting, and offline hover text", () => {
  it("flags invalid timestamps and catalogues older than maxAgeHours", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    expect(isCatalogueStale("2026-12-14T00:00:00Z", now)).toBe(false);
    expect(isCatalogueStale("2026-12-13T12:00:00Z", now)).toBe(false);
    expect(isCatalogueStale("2026-12-13T11:59:59Z", now)).toBe(true);
    expect(isCatalogueStale("2026-12-14T06:00:00Z", now, 4)).toBe(true);
    expect(isCatalogueStale("not-a-date", now)).toBe(true);
    expect(isCatalogueStale("", now)).toBe(true);
  });

  it("flags catalogues older than 30 days or unparseable as expired for downloads", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    expect(isCatalogueExpiredForDownloads("2026-11-14T12:00:00Z", now)).toBe(false);
    expect(isCatalogueExpiredForDownloads("2026-11-14T11:59:59Z", now)).toBe(true);
    expect(isCatalogueExpiredForDownloads("2026-10-01T00:00:00Z", now)).toBe(true);
    expect(isCatalogueExpiredForDownloads("invalid", now)).toBe(true);
  });

  it("formats catalogue age in plain concise units", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    expect(formatCatalogueAge("2026-12-14T12:00:00Z", now)).toBe("just now");
    expect(formatCatalogueAge("2026-12-14T12:05:00Z", now)).toBe("just now");
    expect(formatCatalogueAge("2026-12-14T11:59:00Z", now)).toBe("1 minute old");
    expect(formatCatalogueAge("2026-12-14T11:30:00Z", now)).toBe("30 minutes old");
    expect(formatCatalogueAge("2026-12-14T11:00:00Z", now)).toBe("1 hour old");
    expect(formatCatalogueAge("2026-12-14T09:00:00Z", now)).toBe("3 hours old");
    expect(formatCatalogueAge("2026-12-13T12:00:00Z", now)).toBe("1 day old");
    expect(formatCatalogueAge("2026-12-12T12:00:00Z", now)).toBe("2 days old");
    expect(formatCatalogueAge("2026-11-09T12:00:00Z", now)).toBe("35 days old");
    expect(formatCatalogueAge("not-a-date", now)).toBe("unknown age");
  });

  it("produces offline and stale hover text that never exceeds 75 characters", () => {
    const now = new Date("2026-12-14T12:00:00Z");
    const samples = [
      formatOfflineHoverText({
        networkOffline: true,
        generatedAt: "2026-12-11T12:00:00Z",
        now,
      }),
      formatOfflineHoverText({
        networkOffline: true,
        generatedAt: "2026-12-14T12:00:00Z",
        now,
      }),
      formatOfflineHoverText({
        networkOffline: true,
        generatedAt: null,
        now,
      }),
      formatOfflineHoverText({
        networkOffline: true,
        generatedAt: "2026-10-01T00:00:00Z",
        now,
      }),
      formatOfflineHoverText({
        networkOffline: false,
        generatedAt: "2026-10-01T00:00:00Z",
        now,
      }),
      formatOfflineHoverText({
        networkOffline: false,
        expiredForDownloads: true,
        now,
      }),
      formatOfflineHoverText({
        networkOffline: false,
        generatedAt: "2026-12-12T12:00:00Z",
        now,
      }),
      formatOfflineHoverText({
        networkOffline: false,
        generatedAt: null,
        now,
      }),
    ];

    expect(samples[0]).toBe("Offline · mods list is 3 days old.");
    expect(samples[2]).toBe("Offline. Showing cached mods list.");
    expect(samples[4]).toBe("Mods list is over 30 days old. Refresh to download.");

    for (const text of samples) {
      expect(text.length, `"${text}" exceeds 75 chars`).toBeLessThanOrEqual(75);
      expect(text).not.toContain("!");
    }
  });
});

describe("sortVersionsNewestFirst and isVersionDownloadableOnBuild", () => {
  it("sorts newest date first and breaks same-day ties by later array index without mutating input", () => {
    const versions = [
      makeVersion({ version: "1.0.0", date: "2026-11-10" }),
      makeVersion({ version: "1.1.0", date: "2026-12-01" }),
      makeVersion({ version: "1.1.1", date: "2026-12-01" }),
      makeVersion({ version: "0.9.0", date: "2026-10-01" }),
    ];
    const snapshot = versions.map((v) => v.version);

    const sorted = sortVersionsNewestFirst(versions);
    expect(sorted.map((v) => v.version)).toEqual(["1.1.1", "1.1.0", "1.0.0", "0.9.0"]);
    expect(versions.map((v) => v.version)).toEqual(snapshot);
  });

  it("checks pulled status, build ceiling, and creator notWorkingOn marks", () => {
    const ok = makeVersion({ gameBuild: CURRENT_BUILD });
    const newer = makeVersion({ gameBuild: NEXT_BUILD });
    const marked = makeVersion({ gameBuild: CURRENT_BUILD, notWorkingOn: [CURRENT_BUILD] });
    const removed = makeVersion({ pulled: "removed" });
    const unsafe = makeVersion({ pulled: "unsafe" });

    expect(isVersionDownloadableOnBuild(ok, CURRENT_BUILD)).toBe(true);
    expect(isVersionDownloadableOnBuild(newer, CURRENT_BUILD)).toBe(false);
    expect(isVersionDownloadableOnBuild(newer, NEXT_BUILD)).toBe(true);
    expect(isVersionDownloadableOnBuild(marked, CURRENT_BUILD)).toBe(false);
    expect(isVersionDownloadableOnBuild(marked, NEXT_BUILD)).toBe(true);
    const open = makeVersion({ gameBuild: OLD_BUILD, notWorkingFrom: CURRENT_BUILD });
    expect(isVersionDownloadableOnBuild(open, OLD_BUILD)).toBe(true);
    expect(isVersionDownloadableOnBuild(open, CURRENT_BUILD)).toBe(false);
    expect(isVersionDownloadableOnBuild(open, NEXT_BUILD + 1)).toBe(false);
    expect(isVersionDownloadableOnBuild(removed, CURRENT_BUILD)).toBe(false);
    expect(isVersionDownloadableOnBuild(unsafe, null)).toBe(false);
    expect(isVersionDownloadableOnBuild(newer, null)).toBe(true);
    expect(isVersionDownloadableOnBuild(marked, null)).toBe(true);
  });
});

describe("resolveListingAvailability against the 13-listing fixture", () => {
  it("loads all 13 listings from fixtures/catalogue/catalogue.json", () => {
    expect(fixtureCatalogue.listings).toHaveLength(13);
  });

  it("hides brokenForBuilds listings on the affected build even when Works on my game is off", () => {
    const watchtower = listingById("sandspire.watchtower");

    const onOld = resolveListingAvailability(watchtower, OLD_BUILD, fixtureCatalogue.listings);
    expect(onOld.hiddenForBuild).toBe(true);
    expect(onOld.worksOnGame).toBe(false);

    const onCurrent = resolveListingAvailability(watchtower, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(onCurrent.hiddenForBuild).toBe(false);
    expect(onCurrent.worksOnGame).toBe(true);

    const oldResults = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ worksOnMyGame: false }),
      { gameBuild: OLD_BUILD, favourites: new Set() },
    );
    expect(oldResults.some((item) => item.listing.id === "sandspire.watchtower")).toBe(false);

    const currentResults = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ worksOnMyGame: true }),
      { gameBuild: CURRENT_BUILD, favourites: new Set() },
    );
    expect(currentResults.some((item) => item.listing.id === "sandspire.watchtower")).toBe(true);
  });

  it("falls back when the newest version is marked notWorkingOn, and marks listings with no working version", () => {
    const radio = listingById("echoveil.radio");
    const radioAvail = resolveListingAvailability(radio, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(radioAvail.latestVersion?.version).toBe("1.7.0");
    expect(radioAvail.recommendedVersion?.version).toBe("1.6.0");
    expect(radioAvail.latestIsMarked).toBe(true);
    expect(radioAvail.marked).toBe(false);
    expect(radioAvail.worksOnGame).toBe(true);

    const onlyMarked = makeListing({
      id: "marked.only",
      title: "Marked Only",
      versions: [makeVersion({ version: "1.0.0", gameBuild: CURRENT_BUILD, notWorkingOn: [CURRENT_BUILD] })],
    });
    const markedAvail = resolveListingAvailability(onlyMarked, CURRENT_BUILD, [onlyMarked]);
    expect(markedAvail.latestVersion?.version).toBe("1.0.0");
    expect(markedAvail.recommendedVersion).toBeNull();
    expect(markedAvail.marked).toBe(true);
    expect(markedAvail.needsNewerGame).toBe(false);
    expect(markedAvail.worksOnGame).toBe(false);

    const filteredOn = filterAndSortListings([onlyMarked], filtersWith({ worksOnMyGame: true }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
    });
    expect(filteredOn).toHaveLength(0);

    const filteredOff = filterAndSortListings([onlyMarked], filtersWith({ worksOnMyGame: false }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
    });
    expect(filteredOff).toHaveLength(1);
    expect(filteredOff[0].availability.marked).toBe(true);
  });

  it("falls back when only the newest version needs a newer build, and locks listings with no compatible version", () => {
    const variants = listingById("martian.horns.variants");
    const variantsAvail = resolveListingAvailability(variants, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(variantsAvail.latestVersion?.version).toBe("0.4.0");
    expect(variantsAvail.recommendedVersion?.version).toBe("0.3.0");
    expect(variantsAvail.latestNeedsNewerGame).toBe(true);
    expect(variantsAvail.needsNewerGame).toBe(false);
    expect(variantsAvail.requiredBuild).toBeNull();
    expect(variantsAvail.worksOnGame).toBe(true);

    const futureOnly = makeListing({
      id: "future.only",
      title: "Future Only",
      versions: [
        makeVersion({ version: "2.0.0", gameBuild: 27190000, date: "2026-12-12" }),
        makeVersion({ version: "1.0.0", gameBuild: NEXT_BUILD, date: "2026-12-10" }),
      ],
    });
    const futureAvail = resolveListingAvailability(futureOnly, CURRENT_BUILD, [futureOnly]);
    expect(futureAvail.latestVersion?.version).toBe("2.0.0");
    expect(futureAvail.recommendedVersion).toBeNull();
    expect(futureAvail.needsNewerGame).toBe(true);
    expect(futureAvail.requiredBuild).toBe(NEXT_BUILD);
    expect(futureAvail.marked).toBe(false);
    expect(futureAvail.worksOnGame).toBe(false);

    const hiddenWhenWorksOn = filterAndSortListings(
      [futureOnly],
      filtersWith({ worksOnMyGame: true }),
      { gameBuild: CURRENT_BUILD, favourites: new Set() },
    );
    expect(hiddenWhenWorksOn).toHaveLength(0);

    const shownWhenWorksOff = filterAndSortListings(
      [futureOnly],
      filtersWith({ worksOnMyGame: false }),
      { gameBuild: CURRENT_BUILD, favourites: new Set() },
    );
    expect(shownWhenWorksOff).toHaveLength(1);
    expect(shownWhenWorksOff[0].availability.needsNewerGame).toBe(true);
  });

  it("never offers pulled (removed or unsafe) versions as latest or recommended", () => {
    const gravelmaw = listingById("gravelmaw");
    const gravelAvail = resolveListingAvailability(gravelmaw, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(gravelAvail.latestVersion?.version).toBe("1.1.0");
    expect(gravelAvail.recommendedVersion?.version).toBe("1.1.0");

    const nightglass = listingById("nightglass.tripod");
    const nightAvail = resolveListingAvailability(nightglass, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(nightAvail.latestVersion?.version).toBe("2.1.0");
    expect(nightAvail.recommendedVersion?.version).toBe("2.1.0");

    const allPulled = makeListing({
      id: "pulled.all",
      versions: [
        makeVersion({ version: "1.0.0", pulled: "removed", date: "2026-11-01" }),
        makeVersion({ version: "1.1.0", pulled: "unsafe", date: "2026-12-01" }),
      ],
    });
    const pulledAvail = resolveListingAvailability(allPulled, CURRENT_BUILD, [allPulled]);
    expect(pulledAvail.latestVersion).toBeNull();
    expect(pulledAvail.recommendedVersion).toBeNull();
    expect(pulledAvail.worksOnGame).toBe(false);
  });

  it("validates required pack parts while ignoring broken optional parts", () => {
    const pack = listingById("martian.horns.pack");
    const core = listingById("martian.horns.core");
    const rig = listingById("martian.horns.rig");

    const normalAvail = resolveListingAvailability(pack, CURRENT_BUILD, fixtureCatalogue.listings);
    expect(normalAvail.worksOnGame).toBe(true);
    expect(normalAvail.recommendedVersion?.version).toBe("1.2.0");

    // Broken optional part (variants) must not block the pack.
    const brokenOptional = makeListing({
      ...listingById("martian.horns.variants"),
      versions: [makeVersion({ version: "0.4.0", gameBuild: NEXT_BUILD })],
    });
    const withBrokenOptional = resolveListingAvailability(pack, CURRENT_BUILD, [
      pack,
      core,
      rig,
      brokenOptional,
    ]);
    expect(withBrokenOptional.worksOnGame).toBe(true);
    expect(withBrokenOptional.recommendedVersion?.version).toBe("1.2.0");

    // Required part needing a newer build blocks the pack with needsNewerGame + requiredBuild.
    const futureCore = makeListing({
      ...core,
      versions: [makeVersion({ version: "3.0.0", gameBuild: NEXT_BUILD })],
    });
    const withFutureCore = resolveListingAvailability(pack, CURRENT_BUILD, [
      pack,
      futureCore,
      rig,
      brokenOptional,
    ]);
    expect(withFutureCore.recommendedVersion).toBeNull();
    expect(withFutureCore.needsNewerGame).toBe(true);
    expect(withFutureCore.requiredBuild).toBe(NEXT_BUILD);
    expect(withFutureCore.worksOnGame).toBe(false);

    // Required part marked notWorkingOn marks the pack.
    const markedRig = makeListing({
      ...rig,
      versions: [makeVersion({ version: "1.1.3", gameBuild: CURRENT_BUILD, notWorkingOn: [CURRENT_BUILD] })],
    });
    const withMarkedRig = resolveListingAvailability(pack, CURRENT_BUILD, [pack, core, markedRig]);
    expect(withMarkedRig.recommendedVersion).toBeNull();
    expect(withMarkedRig.needsNewerGame).toBe(false);
    expect(withMarkedRig.marked).toBe(true);
    expect(withMarkedRig.worksOnGame).toBe(false);

    // Missing required part blocks the pack.
    const withMissingPart = resolveListingAvailability(pack, CURRENT_BUILD, [pack, core]);
    expect(withMissingPart.recommendedVersion).toBeNull();
    expect(withMissingPart.worksOnGame).toBe(false);
  });
});

describe("filterAndSortListings", () => {
  it("filters by multiple KIND chips including tool matching kind === 'tool'", () => {
    const toolsOnly = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ kinds: ["tool"] }),
      { gameBuild: CURRENT_BUILD, favourites: new Set() },
    );
    expect(toolsOnly.map((item) => item.listing.id).sort()).toEqual([
      "tool.modswitcher",
      "tool.scenepack",
    ]);

    const multiKind = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ kinds: ["sound_pack", "probe", "tool"] }),
      { gameBuild: CURRENT_BUILD, favourites: new Set() },
    );
    expect(multiKind.map((item) => item.listing.id).sort()).toEqual([
      "cinderworks.relay",
      "echoveil.radio",
      "tool.modswitcher",
      "tool.scenepack",
    ]);

    // A tool whose category is not literally "tool" still matches the "tool" kind chip.
    const customTool = makeListing({
      id: "tool.custom",
      kind: "tool",
      category: "utilities",
      title: "Custom Utility",
    });
    const matchedTool = filterAndSortListings([customTool], filtersWith({ kinds: ["tool"] }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
    });
    expect(matchedTool).toHaveLength(1);

    // The mods list spells categories both ways.
    const dashed = { ...customTool, id: "a.hud", kind: "mod" as const, category: "ui-theme" };
    const matchedTheme = filterAndSortListings([dashed], filtersWith({ kinds: ["ui_theme"] }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
    });
    expect(matchedTheme).toHaveLength(1);
  });

  it("searches across title, creator, co-owners, description, category, and kind label", () => {
    const search = (query: string) =>
      filterAndSortListings(fixtureCatalogue.listings, filtersWith({ search: query }), {
        gameBuild: CURRENT_BUILD,
        favourites: new Set(),
      }).map((item) => item.listing.id);

    expect(search("  ironclad  ")).toEqual(["ironclad.tripod"]);
    expect(search("quinn adeyemi")).toEqual(["tool.modswitcher"]);
    expect(search("ilya fern")).toEqual(["ironclad.tripod"]);
    expect(search("dusty radio loops")).toEqual(["echoveil.radio"]);
    expect(search("tripod skin")).toEqual(["nightglass.tripod"]);
    expect(search("sound_pack")).toEqual(["echoveil.radio"]);
    expect(search("tool").sort()).toEqual(["tool.modswitcher", "tool.scenepack"]);
  });

  it("filters to favourites only and pins favourites to the top across all four sorts", () => {
    const favourites = new Set(["sandspire.watchtower", "gravelmaw"]);
    const counts: DownloadCountsMap = {
      "ironclad.tripod": { total: 5000, recent7d: 300 },
      "echoveil.radio": { total: 2000, recent7d: 900 },
      "sandspire.watchtower": { total: 400, recent7d: 10 },
      gravelmaw: { total: 150, recent7d: 80 },
    };

    const favsOnly = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ favouritesOnly: true }),
      { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
    );
    expect(favsOnly.map((item) => item.listing.id)).toEqual(["gravelmaw", "sandspire.watchtower"]);

    const sorts: BrowseSort[] = ["popular", "downloads", "newest", "updated"];
    for (const sort of sorts) {
      const results = filterAndSortListings(
        fixtureCatalogue.listings,
        filtersWith({ sort }),
        { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
      );
      // 13 listings less the two pack-only parts of the Martian Horns pack.
      expect(results).toHaveLength(11);
      // Both favourites are always pinned at indices 0 and 1.
      expect(results[0].favourite).toBe(true);
      expect(results[1].favourite).toBe(true);
      expect(results.slice(2).every((item) => !item.favourite)).toBe(true);
    }

    // Popular sorts by recent7d desc within each group.
    const popular = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ sort: "popular" }),
      { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
    );
    expect(popular.slice(0, 4).map((item) => item.listing.id)).toEqual([
      "gravelmaw",
      "sandspire.watchtower",
      "echoveil.radio",
      "ironclad.tripod",
    ]);

    // Downloads sorts by total desc within each group.
    const downloads = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ sort: "downloads" }),
      { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
    );
    expect(downloads.slice(0, 4).map((item) => item.listing.id)).toEqual([
      "sandspire.watchtower",
      "gravelmaw",
      "ironclad.tripod",
      "echoveil.radio",
    ]);

    // Newest sorts by earliest version date desc within each group.
    // sandspire.watchtower (2026-10-18) is newer than gravelmaw (2026-09-30).
    // Among non-favourites, tool.modswitcher (2026-12-03) debuted most recently.
    const newest = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ sort: "newest" }),
      { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
    );
    expect(newest.slice(0, 3).map((item) => item.listing.id)).toEqual([
      "sandspire.watchtower",
      "gravelmaw",
      "tool.modswitcher",
    ]);

    // Updated sorts by latest version date desc within each group.
    // gravelmaw (2026-11-24) was updated more recently than sandspire.watchtower (2026-10-18).
    // Among non-favourites, the newest update is martian.horns.variants (2026-12-11), but it is
    // pack-only and not listed, so the next one comes third.
    const updated = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ sort: "updated" }),
      { gameBuild: CURRENT_BUILD, favourites, downloadCounts: counts },
    );
    expect(updated.slice(0, 3).map((item) => item.listing.id)).toEqual([
      "gravelmaw",
      "sandspire.watchtower",
      "echoveil.radio",
    ]);
  });

  it("reports whether any filter differs from defaults", () => {
    expect(hasActiveFilters(DEFAULT_BROWSE_FILTERS)).toBe(false);
    expect(hasActiveFilters(filtersWith({ sort: "newest" }))).toBe(false);
    expect(hasActiveFilters(filtersWith({ search: "   " }))).toBe(false);
    expect(hasActiveFilters(filtersWith({ worksOnMyGame: false }))).toBe(true);
    expect(hasActiveFilters(filtersWith({ favouritesOnly: true }))).toBe(true);
    expect(hasActiveFilters(filtersWith({ kinds: ["creature"] }))).toBe(true);
    expect(hasActiveFilters(filtersWith({ search: "tripod" }))).toBe(true);
  });
});

describe("pack-only listings in Browse", () => {
  const all = (filters: Partial<BrowseFilters> = {}) =>
    filterAndSortListings(fixtureCatalogue.listings, filtersWith(filters), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
    }).map((item) => item.listing.id);

  it("never lists a pack's own parts, whatever the filters, but lists the pack and a part that stands alone", () => {
    for (const filters of [{}, { worksOnMyGame: false }, { search: "martian" }, { kinds: ["creature"] }]) {
      const ids = all(filters);
      expect(ids).not.toContain("martian.horns.rig");
      expect(ids).not.toContain("martian.horns.variants");
    }
    expect(all({ search: "martian" }).sort()).toEqual(["martian.horns.core", "martian.horns.pack"]);
    // Favouriting a hidden part does not bring it back.
    const favouritesOnly = filterAndSortListings(
      fixtureCatalogue.listings,
      filtersWith({ favouritesOnly: true }),
      { gameBuild: CURRENT_BUILD, favourites: new Set(["martian.horns.rig"]) },
    );
    expect(favouritesOnly).toEqual([]);
  });

  it("keeps the part's own record whole: availability and the pack's own check still read it", () => {
    const rig = listingById("martian.horns.rig");
    expect(rig.packOnly).toBe(true);
    expect(resolveListingAvailability(rig, CURRENT_BUILD, fixtureCatalogue.listings).worksOnGame).toBe(
      true,
    );
    const pack = listingById("martian.horns.pack");
    expect(
      resolveListingAvailability(pack, CURRENT_BUILD, fixtureCatalogue.listings).worksOnGame,
    ).toBe(true);
  });
});

describe("a pack's download numbers are the sum of its parts'", () => {
  const part = (id: string) => makeListing({ id, title: id, packOnly: true });
  const pack = makeListing({
    id: "the.pack",
    kind: "pack",
    title: "The Pack",
    parts: [
      { modId: "part.a", required: true },
      { modId: "part.b", required: false },
      // The same part twice and a part the catalogue does not list count at most once / not at all.
      { modId: "part.a", required: false },
      { modId: "part.ghost", required: false },
    ],
  });
  const listings = [pack, part("part.a"), part("part.b"), makeListing({ id: "solo", title: "Solo" })];
  const counts = {
    "part.a": { total: 100, recent7d: 10, byVersion: { "1.0.0": 100 } },
    "part.b": { total: 40, recent7d: 5 },
    "part.ghost": { total: 9999, recent7d: 999 },
    solo: { total: 120, recent7d: 1 },
  };

  it("adds the parts, and the pack's own count when it has one", () => {
    expect(resolveDownloadNumbers(pack, listings, counts)).toEqual({ total: 140, recent7d: 15 });
    expect(
      resolveDownloadNumbers(pack, listings, {
        ...counts,
        "the.pack": { total: 7, recent7d: 2, byVersion: { "2.0.0": 7 } },
      }),
    ).toEqual({ total: 147, recent7d: 17 });
    // A plain mod keeps its own numbers, byVersion included.
    expect(resolveDownloadNumbers(listings[1], listings, counts)).toBe(counts["part.a"]);
    expect(resolveDownloadNumbers(listings[3], listings, counts)).toBe(counts.solo);
  });

  it("is nothing at all when there are no numbers for the pack or any part", () => {
    expect(resolveDownloadNumbers(pack, listings, { solo: counts.solo })).toBeUndefined();
  });

  it("makes Downloads and Popular treat the pack as that sum", () => {
    const totals = withPackDownloadTotals(listings, counts);
    expect(totals["the.pack"]).toEqual({ total: 140, recent7d: 15 });
    expect(totals.solo).toBe(counts.solo);

    const byDownloads = filterAndSortListings(listings, filtersWith({ sort: "downloads" }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    }).map((item) => item.listing.id);
    // 140 for the pack beats 120 for the solo mod; the pack's parts are not listed.
    expect(byDownloads).toEqual(["the.pack", "solo"]);

    const byPopular = filterAndSortListings(listings, filtersWith({ sort: "popular" }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    }).map((item) => item.listing.id);
    // 15 recent for the pack against 1 for the solo mod.
    expect(byPopular).toEqual(["the.pack", "solo"]);
  });
});

describe("resolveDeepLink: what a wotwmods://mod/<id> link does", () => {
  const solo = makeListing({ id: "ztmy-s.jeffy-native", title: "Jeffy" });
  const part = makeListing({ id: "pack.part", title: "Part", packOnly: true });
  const pack = makeListing({
    id: "the.pack",
    kind: "pack",
    title: "The Pack",
    parts: [{ modId: "pack.part", required: true }],
  });
  const broken = makeListing({ id: "broken.mod", title: "Broken", brokenForBuilds: [CURRENT_BUILD] });
  const listings = [solo, part, pack, broken];

  function context(patch: Partial<DeepLinkContext> = {}): DeepLinkContext {
    return {
      catalogue: { state: "ready", listings },
      gameBuild: CURRENT_BUILD,
      setupInProgress: false,
      needsFinishing: false,
      ...patch,
    };
  }

  it("opens a listing that is in the catalogue and shown in Browse", () => {
    expect(resolveDeepLink("ztmy-s.jeffy-native", context())).toEqual({
      action: "open",
      listingId: "ztmy-s.jeffy-native",
    });
    expect(resolveDeepLink("the.pack", context())).toEqual({ action: "open", listingId: "the.pack" });
  });

  it("opens it also when the game build is not known yet", () => {
    expect(resolveDeepLink("broken.mod", context({ gameBuild: null }))).toEqual({
      action: "open",
      listingId: "broken.mod",
    });
  });

  it("gives the plain notice for an id the catalogue does not hold", () => {
    expect(resolveDeepLink("nobody.nothing", context())).toEqual({
      action: "notice",
      message: DEEP_LINK_UNKNOWN_NOTICE,
    });
    expect(DEEP_LINK_UNKNOWN_NOTICE).toBe("That mod isn't in Redline's list.");
  });

  it("never opens a part that is only offered inside a pack", () => {
    expect(resolveDeepLink("pack.part", context())).toEqual({
      action: "notice",
      message: DEEP_LINK_UNKNOWN_NOTICE,
    });
  });

  it("does not open a listing that Browse hides for the player's game build", () => {
    expect(resolveDeepLink("broken.mod", context())).toEqual({
      action: "notice",
      message: DEEP_LINK_UNKNOWN_NOTICE,
    });
  });

  it("waits while the catalogue is loading, then answers once it has loaded", () => {
    const loading = context({ catalogue: { state: "loading" } });
    expect(resolveDeepLink("ztmy-s.jeffy-native", loading)).toEqual({ action: "wait" });
    // Not even an unknown id is judged before the catalogue is there.
    expect(resolveDeepLink("nobody.nothing", loading)).toEqual({ action: "wait" });
    expect(resolveDeepLink("ztmy-s.jeffy-native", context())).toEqual({
      action: "open",
      listingId: "ztmy-s.jeffy-native",
    });
  });

  it("waits while first-run or the folder change owns the window", () => {
    expect(resolveDeepLink("ztmy-s.jeffy-native", context({ setupInProgress: true }))).toEqual({
      action: "wait",
    });
  });

  it("says so, plainly, when no catalogue could be loaded at all", () => {
    expect(resolveDeepLink("ztmy-s.jeffy-native", context({ catalogue: { state: "failed" } }))).toEqual({
      action: "notice",
      message: DEEP_LINK_OFFLINE_NOTICE,
    });
  });

  it("never discards typed text: with an unsaved form open it only gives the notice", () => {
    expect(resolveDeepLink("ztmy-s.jeffy-native", context({ needsFinishing: true }))).toEqual({
      action: "notice",
      message: DEEP_LINK_FINISH_NOTICE,
    });
    expect(DEEP_LINK_FINISH_NOTICE).toBe("Finish or close this first.");
    // Still waits for the catalogue first: the answer is only given once it can be judged.
    expect(
      resolveDeepLink(
        "ztmy-s.jeffy-native",
        context({ needsFinishing: true, catalogue: { state: "loading" } }),
      ),
    ).toEqual({ action: "wait" });
  });

  it("returns the catalogue's own id, never the link's text", () => {
    const outcome = resolveDeepLink("ztmy-s.jeffy-native", context());
    expect(outcome.action === "open" && outcome.listingId).toBe(solo.id);
  });
});

describe("featured-first default Browse sorting", () => {
  const featuredHigh = makeListing({
    id: "featured.high",
    title: "Featured High",
    category: "creature",
    labels: ["featured"],
    versions: [makeVersion({ date: "2026-12-01" })],
  });
  const featuredLow = makeListing({
    id: "featured.low",
    title: "Featured Low",
    category: "sound_pack",
    labels: ["featured", "updated"],
    versions: [makeVersion({ date: "2026-11-15" })],
  });
  const regularTop = makeListing({
    id: "regular.top",
    title: "Regular Top",
    category: "creature",
    versions: [makeVersion({ date: "2026-12-10" })],
  });
  const regularLow = makeListing({
    id: "regular.low",
    title: "Regular Low",
    category: "sound_pack",
    labels: ["testing"],
    versions: [makeVersion({ date: "2026-11-01" })],
  });

  const listings = [regularTop, featuredLow, regularLow, featuredHigh];
  const counts: DownloadCountsMap = {
    "regular.top": { total: 5000, recent7d: 900 },
    "featured.high": { total: 300, recent7d: 50 },
    "featured.low": { total: 100, recent7d: 10 },
    "regular.low": { total: 200, recent7d: 20 },
  };

  it("floats featured listings above non-featured listings in default Popular sort while preserving relative order", () => {
    const results = filterAndSortListings(listings, DEFAULT_BROWSE_FILTERS, {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    });
    expect(results.map((item) => item.listing.id)).toEqual([
      "featured.high",
      "featured.low",
      "regular.top",
      "regular.low",
    ]);
  });

  it("keeps favourites pinned at the very top while floating featured within each group", () => {
    const results = filterAndSortListings(listings, DEFAULT_BROWSE_FILTERS, {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(["regular.low", "featured.low"]),
      downloadCounts: counts,
    });
    expect(results.map((item) => item.listing.id)).toEqual([
      "featured.low",
      "regular.low",
      "featured.high",
      "regular.top",
    ]);
  });

  it("works seamlessly with search and kind filters", () => {
    const creatures = filterAndSortListings(listings, filtersWith({ kinds: ["creature"] }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    });
    expect(creatures.map((item) => item.listing.id)).toEqual(["featured.high", "regular.top"]);

    const searched = filterAndSortListings(listings, filtersWith({ search: "low" }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    });
    expect(searched.map((item) => item.listing.id)).toEqual(["featured.low", "regular.low"]);
  });

  it("preserves strict ordering for explicit non-default sorts (downloads, newest, updated)", () => {
    const byDownloads = filterAndSortListings(listings, filtersWith({ sort: "downloads" }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    });
    expect(byDownloads.map((item) => item.listing.id)).toEqual([
      "regular.top",
      "featured.high",
      "regular.low",
      "featured.low",
    ]);

    const byUpdated = filterAndSortListings(listings, filtersWith({ sort: "updated" }), {
      gameBuild: CURRENT_BUILD,
      favourites: new Set(),
      downloadCounts: counts,
    });
    expect(byUpdated.map((item) => item.listing.id)).toEqual([
      "regular.top",
      "featured.high",
      "featured.low",
      "regular.low",
    ]);
  });
});
