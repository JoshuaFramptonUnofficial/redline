import { describe, expect, it } from "vitest";
import type { InstallProgressEvent, InstalledModInfo } from "@/bridge/types";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import {
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  filterInstalledMods,
  LOCAL_MOD_PICTURE,
  resolveInstalledUpdate,
} from "./my-mods-logic";

function makeVersion(overrides: Partial<CatalogueVersion> = {}): CatalogueVersion {
  return {
    version: "1.0.0",
    gameBuild: 27181,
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

function makeListing(overrides: Partial<CatalogueListing> = {}): CatalogueListing {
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

function makeInstalled(overrides: Partial<InstalledModInfo> = {}): InstalledModInfo {
  return {
    id: "example.mod",
    displayName: "Example Local Name",
    version: "1.0.0",
    author: "Local Author",
    slot: "tripod",
    enabled: false,
    scanned: false,
    sizeBytes: 4096,
    isFolder: false,
    ...overrides,
  };
}

describe("buildInstalledModEntries", () => {
  it("merges listed catalogue mods and unlisted local mods cleanly", () => {
    const listed = makeListing({
      id: "legacy05.revive",
      title: "Project 05 Revive",
      creator: "Joshua Frampton",
      kind: "mod",
      screenshots: ["https://files.wotwmods.download/pics/legacy05.revive/1.webp"],
      versions: [makeVersion({ version: "2.2.1", gameBuild: 27181 })],
    });

    const entries = buildInstalledModEntries({
      mods: [
        makeInstalled({
          id: "legacy05.revive",
          displayName: "05 Revive Disk",
          version: "2.2.1",
          author: "Disk Author",
          enabled: true,
          scanned: true,
        }),
        makeInstalled({
          id: "local.custom-sound",
          displayName: "Custom Horn",
          version: "0.4.0",
          author: "",
          slot: "sound",
          enabled: false,
          scanned: false,
        }),
        makeInstalled({
          id: "local.nameless",
          displayName: "   ",
          version: "1.0.0",
          author: "  ",
          enabled: false,
          scanned: false,
        }),
      ],
      listings: [listed],
      gameBuild: 27181,
      favourites: new Set(),
      duplicateIds: ["local.custom-sound"],
    });

    expect(entries).toHaveLength(3);

    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    const revive = byId.get("legacy05.revive")!;
    expect(revive.listing).toBe(listed);
    expect(revive.title).toBe("Project 05 Revive");
    expect(revive.creator).toBe("Joshua Frampton");
    expect(revive.picture).toBe(
      "https://files.wotwmods.download/pics/legacy05.revive/1.webp",
    );
    expect(revive.version).toBe("2.2.1");
    expect(revive.scanned).toBe(true);
    expect(revive.enabled).toBe(true);
    expect(revive.duplicate).toBe(false);

    const custom = byId.get("local.custom-sound")!;
    expect(custom.listing).toBeNull();
    expect(custom.title).toBe("Custom Horn");
    expect(custom.creator).toBe("Local mod");
    expect(custom.picture).toBe("");
    expect(custom.kind).toBe("mod");
    expect(custom.scanned).toBe(false);
    expect(custom.duplicate).toBe(true);

    const nameless = byId.get("local.nameless")!;
    expect(nameless.title).toBe("local.nameless");
    expect(nameless.creator).toBe("Local mod");
  });

  it("pins favourites first and sorts alphabetically by title without jumping when enabled toggles", () => {
    const listings = [
      makeListing({ id: "mod.z", title: "Zeta" }),
      makeListing({ id: "mod.a", title: "alpha" }),
      makeListing({ id: "mod.m", title: "Midway" }),
      makeListing({ id: "mod.b1", title: "Bravo" }),
      makeListing({ id: "mod.b2", title: "bravo" }),
    ];

    const initialMods = [
      makeInstalled({ id: "mod.z", enabled: false }),
      makeInstalled({ id: "mod.a", enabled: true }),
      makeInstalled({ id: "mod.m", enabled: false }),
      makeInstalled({ id: "mod.b2", enabled: true }),
      makeInstalled({ id: "mod.b1", enabled: false }),
    ];

    const favourites = new Set(["mod.z", "mod.m"]);

    const before = buildInstalledModEntries({
      mods: initialMods,
      listings,
      gameBuild: 27181,
      favourites,
    });

    expect(before.map((e) => e.id)).toEqual([
      "mod.m",
      "mod.z",
      "mod.a",
      "mod.b1",
      "mod.b2",
    ]);

    // Flip every enabled flag and confirm the order does not shift at all.
    const toggledMods = initialMods.map((mod) => ({
      ...mod,
      enabled: !mod.enabled,
    }));

    const after = buildInstalledModEntries({
      mods: toggledMods,
      listings,
      gameBuild: 27181,
      favourites,
    });

    expect(after.map((e) => e.id)).toEqual(before.map((e) => e.id));
  });

  it("detects compatible waiting updates and ignores pulled, marked, or newer-build versions", () => {
    const updatable = makeListing({
      id: "mod.updatable",
      title: "Updatable",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
        makeVersion({ version: "1.2.0", date: "2026-12-01", gameBuild: 27181 }),
      ],
    });

    const latestPulled = makeListing({
      id: "mod.pulled",
      title: "Pulled Latest",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
        makeVersion({
          version: "2.0.0",
          date: "2026-12-01",
          gameBuild: 27181,
          pulled: "unsafe",
        }),
      ],
    });

    const latestMarked = makeListing({
      id: "mod.marked",
      title: "Marked Latest",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
        makeVersion({
          version: "2.0.0",
          date: "2026-12-01",
          gameBuild: 27181,
          notWorkingOn: [27181],
        }),
      ],
    });

    const latestTooNew = makeListing({
      id: "mod.toonew",
      title: "Too New Latest",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
        makeVersion({ version: "2.0.0", date: "2026-12-01", gameBuild: 28000 }),
      ],
    });

    const preCatalogueOld = makeListing({
      id: "mod.old-disk",
      title: "Old Disk Version",
      versions: [
        makeVersion({ version: "2.2.1", date: "2026-12-01", gameBuild: 27181 }),
      ],
    });

    const entries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "mod.updatable", version: "1.0.0" }),
        makeInstalled({ id: "mod.pulled", version: "1.0.0" }),
        makeInstalled({ id: "mod.marked", version: "1.0.0" }),
        makeInstalled({ id: "mod.toonew", version: "1.0.0" }),
        makeInstalled({ id: "mod.old-disk", version: "1.9.0" }),
      ],
      listings: [updatable, latestPulled, latestMarked, latestTooNew, preCatalogueOld],
      gameBuild: 27181,
      favourites: new Set(),
    });

    const byId = new Map(entries.map((entry) => [entry.id, entry]));

    expect(byId.get("mod.updatable")?.updateWaiting).toBe(true);
    expect(byId.get("mod.updatable")?.recommendedVersion).toBe("1.2.0");
    expect(byId.get("mod.pulled")?.updateWaiting).toBe(false);
    expect(byId.get("mod.marked")?.updateWaiting).toBe(false);
    expect(byId.get("mod.toonew")?.updateWaiting).toBe(false);
    expect(byId.get("mod.old-disk")?.updateWaiting).toBe(true);
    expect(byId.get("mod.old-disk")?.recommendedVersion).toBe("2.2.1");

    expect(countWaitingUpdates(entries)).toBe(2);
  });

  it("does not flag a downgrade as an update when the player has a newer version installed", () => {
    const listing = makeListing({
      id: "mod.ahead",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
        makeVersion({
          version: "1.1.0",
          date: "2026-12-01",
          gameBuild: 27181,
          notWorkingOn: [27181],
        }),
      ],
    });

    // Player installed the marked 1.1.0 version; recommended is 1.0.0 (older).
    expect(resolveInstalledUpdate("1.1.0", listing, 27181).updateWaiting).toBe(false);

    // Player has an unlisted newer dev build 2.0.0 while catalogue has 1.0.0.
    expect(resolveInstalledUpdate("2.0.0", listing, 27181).updateWaiting).toBe(false);
  });

  it("applies marked and needsNewerGame specifically to the installed version", () => {
    const listing = makeListing({
      id: "mod.compat",
      versions: [
        makeVersion({
          version: "1.0.0",
          date: "2026-10-01",
          gameBuild: 27181,
          notWorkingOn: [27181],
        }),
        makeVersion({
          version: "2.0.0",
          date: "2026-11-01",
          gameBuild: 27181,
          notWorkingOn: [],
        }),
        makeVersion({
          version: "3.0.0",
          date: "2026-12-01",
          gameBuild: 28000,
          notWorkingOn: [],
        }),
      ],
    });

    const [markedEntry] = buildInstalledModEntries({
      mods: [makeInstalled({ id: "mod.compat", version: "1.0.0" })],
      listings: [listing],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(markedEntry.marked).toBe(true);
    expect(markedEntry.needsNewerGame).toBe(false);
    expect(markedEntry.updateWaiting).toBe(true);
    expect(markedEntry.recommendedVersion).toBe("2.0.0");

    const [workingEntry] = buildInstalledModEntries({
      mods: [makeInstalled({ id: "mod.compat", version: "2.0.0" })],
      listings: [listing],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(workingEntry.marked).toBe(false);
    expect(workingEntry.needsNewerGame).toBe(false);
    expect(workingEntry.updateWaiting).toBe(false);

    const [tooNewEntry] = buildInstalledModEntries({
      mods: [makeInstalled({ id: "mod.compat", version: "3.0.0" })],
      listings: [listing],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(tooNewEntry.marked).toBe(false);
    expect(tooNewEntry.needsNewerGame).toBe(true);
  });

  it("carries installing progress and scanned shield state onto entries", () => {
    const installing: Record<string, InstallProgressEvent> = {
      "mod.a": { modId: "mod.a", stage: "downloading", percent: 64 },
    };

    const entries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "mod.a", scanned: true }),
        makeInstalled({ id: "mod.b", scanned: false }),
      ],
      listings: [
        makeListing({ id: "mod.a", title: "Alpha" }),
        makeListing({ id: "mod.b", title: "Beta" }),
      ],
      gameBuild: 27181,
      favourites: new Set(),
      installing,
    });

    expect(entries[0].installingPercent).toBe(64);
    expect(entries[0].scanned).toBe(true);
    expect(entries[1].installingPercent).toBeNull();
    expect(entries[1].scanned).toBe(false);
  });

  it("matches local mod artwork by title when its id differs from the catalogue", () => {
    const catalogueListing = makeListing({
      id: "legacy05.module3-active-26369083",
      title: "Project 05 Revive",
      creator: "Joshua Frampton",
      screenshots: [
        "https://files.wotwmods.download/pics/legacy05.module3-active-26369083/1.webp",
      ],
    });
    const ogEdition = makeInstalled({
      id: "legacy05.module3-active-26369083-og",
      displayName: "Project 05 Revive - OG Movie Sounds",
      author: "@framptonbtw",
      version: "2.2.1",
    });

    const [entry] = buildInstalledModEntries({
      mods: [ogEdition],
      listings: [catalogueListing],
      gameBuild: 27174492,
      favourites: new Set(),
    });

    expect(entry.listing).toBeNull();
    expect(entry.matchedByMetadata).toBe(true);
    expect(entry.picture).not.toBe("");
    expect(entry.title).toBe("Project 05 Revive - OG Movie Sounds");
    expect(entry.updateWaiting).toBe(false);
  });
});

describe("filterInstalledMods", () => {
  const entries = buildInstalledModEntries({
    mods: [
      makeInstalled({ id: "legacy05.revive", version: "2.2.1" }),
      makeInstalled({
        id: "local.soundpack",
        displayName: "Classic Siren",
        author: "Alex",
        version: "0.9.3",
      }),
    ],
    listings: [
      makeListing({
        id: "legacy05.revive",
        title: "Project 05 Revive",
        creator: "Joshua Frampton",
        versions: [makeVersion({ version: "2.2.1" })],
      }),
    ],
    gameBuild: 27181,
    favourites: new Set(),
  });

  it("returns all entries when search is empty or whitespace", () => {
    expect(filterInstalledMods(entries, "")).toHaveLength(2);
    expect(filterInstalledMods(entries, "   ")).toHaveLength(2);
  });

  it("matches case-insensitively across title, creator, id, and version", () => {
    expect(filterInstalledMods(entries, "revive").map((e) => e.id)).toEqual([
      "legacy05.revive",
    ]);
    expect(filterInstalledMods(entries, "ALEX").map((e) => e.id)).toEqual([
      "local.soundpack",
    ]);
    expect(filterInstalledMods(entries, "legacy05").map((e) => e.id)).toEqual([
      "legacy05.revive",
    ]);
    expect(filterInstalledMods(entries, "0.9.3").map((e) => e.id)).toEqual([
      "local.soundpack",
    ]);
    expect(filterInstalledMods(entries, "nonexistent")).toEqual([]);
  });
});

describe("createLocalListingFallback", () => {
  it("synthesizes a clean read-only listing from disk metadata", () => {
    const listing = createLocalListingFallback(
      makeInstalled({
        id: "local.tripod-pack",
        displayName: "Vintage Tripod",
        author: "Player One",
        version: "1.4.2",
        slot: "tripod",
        sizeBytes: 12_345_678,
      }),
    );

    expect(listing.id).toBe("local.tripod-pack");
    expect(listing.kind).toBe("mod");
    expect(listing.category).toBe("tripod");
    expect(listing.title).toBe("Vintage Tripod");
    expect(listing.creator).toBe("Player One");
    expect(listing.screenshots).toEqual([]);
    expect(listing.versions).toHaveLength(1);
    expect(listing.versions[0].version).toBe("1.4.2");
    expect(listing.versions[0].sizeBytes).toBe(12_345_678);
  });

  it("falls back to id and Local mod when displayName or author are blank", () => {
    const listing = createLocalListingFallback(
      makeInstalled({
        id: "local.bare",
        displayName: "",
        author: "  ",
        version: "",
        slot: "",
        sizeBytes: 0,
      }),
    );

    expect(listing.title).toBe("local.bare");
    expect(listing.creator).toBe("Local mod");
    expect(listing.category).toBe("mod");
    expect(listing.versions).toEqual([]);
    expect(LOCAL_MOD_PICTURE.startsWith("data:image/svg+xml,")).toBe(true);
  });
});
