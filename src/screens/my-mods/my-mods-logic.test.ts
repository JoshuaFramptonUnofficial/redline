import { describe, expect, it } from "vitest";
import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModInfo,
} from "@/bridge/types";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import {
  buildGameFolderFindings,
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  filterInstalledMods,
  findAffectedInstalledPacks,
  hasEnabledMarkedMod,
  isPackInstalled,
  LOCAL_MOD_PICTURE,
  resolveInstalledUpdate,
  resolvePackInstalledState,
  usesModFileDescription,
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

describe("multi-part pack grouping, shield rule, and dependency helpers", () => {
  const partCore = makeListing({
    id: "pack.part.core",
    title: "Pack Core",
    versions: [
      makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
      makeVersion({ version: "1.1.0", date: "2026-12-01", gameBuild: 27181 }),
    ],
  });
  const partRig = makeListing({
    id: "pack.part.rig",
    title: "Pack Rig",
    versions: [
      makeVersion({
        version: "1.0.0",
        date: "2026-11-01",
        gameBuild: 27181,
        notWorkingOn: [27181],
      }),
      makeVersion({ version: "1.0.1", date: "2026-12-01", gameBuild: 27181 }),
    ],
  });
  const partOpt = makeListing({
    id: "pack.part.opt",
    title: "Pack Optional",
    versions: [
      makeVersion({ version: "1.0.0", date: "2026-11-01", gameBuild: 27181 }),
    ],
  });
  const packA = makeListing({
    id: "pack.alpha",
    kind: "pack",
    title: "Alpha Pack",
    creator: "Pack Author",
    parts: [
      { modId: "pack.part.core", required: true },
      { modId: "pack.part.rig", required: true },
      { modId: "pack.part.opt", required: false },
    ],
    versions: [makeVersion({ version: "2.0.0", date: "2026-12-01", gameBuild: 27181 })],
  });
  const packB = makeListing({
    id: "pack.bravo",
    kind: "pack",
    title: "Bravo Pack",
    creator: "Other Author",
    parts: [
      { modId: "pack.part.core", required: true },
      { modId: "pack.part.opt", required: false },
    ],
    versions: [makeVersion({ version: "1.5.0", date: "2026-12-01", gameBuild: 27181 })],
  });
  const standalone = makeListing({
    id: "mod.standalone",
    title: "Standalone Mod",
    versions: [makeVersion({ version: "1.0.0", date: "2026-12-01", gameBuild: 27181 })],
  });

  const allListings = [packA, packB, partCore, partRig, partOpt, standalone];

  it("checks isPackInstalled for required parts, optional-only packs, and non-packs", () => {
    const partial = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
    ]);
    expect(isPackInstalled(packA, partial)).toBe(false);
    expect(isPackInstalled(packB, partial)).toBe(true);
    expect(isPackInstalled(standalone, partial)).toBe(false);

    const optionalOnlyPack = makeListing({
      id: "pack.optional-only",
      kind: "pack",
      parts: [
        { modId: "pack.part.opt", required: false },
        { modId: "mod.standalone", required: false },
      ],
    });
    expect(isPackInstalled(optionalOnlyPack, new Map())).toBe(false);
    expect(
      isPackInstalled(
        optionalOnlyPack,
        new Map([["pack.part.opt", makeInstalled({ id: "pack.part.opt" })]]),
      ),
    ).toBe(true);

    const emptyPack = makeListing({ id: "pack.empty", kind: "pack", parts: [] });
    expect(isPackInstalled(emptyPack, partial)).toBe(false);
  });

  it("rolls up pack shield (every installed part scanned), on/off, updates, marks, and install progress", () => {
    const installedById = new Map<string, InstalledModInfo>([
      [
        "pack.part.core",
        makeInstalled({
          id: "pack.part.core",
          version: "1.0.0",
          enabled: true,
          scanned: true,
        }),
      ],
      [
        "pack.part.rig",
        makeInstalled({
          id: "pack.part.rig",
          version: "1.0.0",
          enabled: false,
          scanned: true,
        }),
      ],
      [
        "pack.part.opt",
        makeInstalled({
          id: "pack.part.opt",
          version: "1.0.0",
          enabled: true,
          scanned: false,
        }),
      ],
    ]);

    const state = resolvePackInstalledState(
      packA,
      allListings,
      installedById,
      27181,
      { "pack.part.core": { modId: "pack.part.core", stage: "downloading", percent: 45 } },
    );

    expect(state.installed).toBe(true);
    expect(state.installedPartIds).toEqual([
      "pack.part.core",
      "pack.part.rig",
      "pack.part.opt",
    ]);
    // Partial enabled -> enabled is false (clicking switch triggers Enable all).
    expect(state.enabled).toBe(false);
    expect(state.allEnabled).toBe(false);
    expect(state.anyEnabled).toBe(true);
    // Optional part is unscanned -> pack does NOT wear the green shield (F2).
    expect(state.scanned).toBe(false);
    expect(state.updateWaiting).toBe(true);
    expect(state.updatablePartIds).toEqual(["pack.part.core", "pack.part.rig"]);
    // pack.part.rig 1.0.0 is marked notWorkingOn 27181.
    expect(state.marked).toBe(true);
    expect(state.needsNewerGame).toBe(false);
    expect(state.version).toBe("2.0.0");
    expect(state.installingPercent).toBe(45);

    // Once every installed part is scanned, enabled, and up to date:
    const cleanInstalled = new Map<string, InstalledModInfo>([
      [
        "pack.part.core",
        makeInstalled({
          id: "pack.part.core",
          version: "1.1.0",
          enabled: true,
          scanned: true,
        }),
      ],
      [
        "pack.part.rig",
        makeInstalled({
          id: "pack.part.rig",
          version: "1.0.1",
          enabled: true,
          scanned: true,
        }),
      ],
    ]);

    const cleanState = resolvePackInstalledState(
      packA,
      allListings,
      cleanInstalled,
      27181,
      { "pack.alpha": { modId: "pack.alpha", stage: "scanning", percent: 80 } },
    );
    expect(cleanState.scanned).toBe(true);
    expect(cleanState.enabled).toBe(true);
    expect(cleanState.updateWaiting).toBe(false);
    expect(cleanState.marked).toBe(false);
    expect(cleanState.installingPercent).toBe(80);
  });

  it("emits one tile per installed pack in buildInstalledModEntries and hides covered parts", () => {
    const mods = [
      makeInstalled({ id: "pack.part.core", version: "1.0.0", enabled: true, scanned: true }),
      makeInstalled({ id: "pack.part.rig", version: "1.0.1", enabled: true, scanned: true }),
      makeInstalled({ id: "pack.part.opt", version: "1.0.0", enabled: true, scanned: true }),
      makeInstalled({ id: "mod.standalone", version: "1.0.0", enabled: false, scanned: false }),
    ];

    const entries = buildInstalledModEntries({
      mods,
      listings: [packA, partCore, partRig, partOpt, standalone],
      gameBuild: 27181,
      favourites: new Set(["pack.alpha"]),
    });

    expect(entries.map((entry) => entry.id)).toEqual([
      "pack.alpha",
      "mod.standalone",
    ]);

    const packEntry = entries[0];
    expect(packEntry.isPack).toBe(true);
    expect(packEntry.kind).toBe("pack");
    expect(packEntry.installedPartIds).toEqual([
      "pack.part.core",
      "pack.part.rig",
      "pack.part.opt",
    ]);
    expect(packEntry.scanned).toBe(true);
    expect(packEntry.enabled).toBe(true);
    expect(packEntry.updateWaiting).toBe(true);
    expect(packEntry.recommendedVersion).toBe("2.0.0");
    expect(packEntry.favourite).toBe(true);

    // If a pack is NOT installed (missing required part rig), installed parts remain individual tiles.
    const partialEntries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "pack.part.core", version: "1.1.0" }),
        makeInstalled({ id: "mod.standalone", version: "1.0.0" }),
      ],
      listings: [packA, partCore, partRig, partOpt, standalone],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(partialEntries.map((entry) => entry.id)).toEqual([
      "pack.part.core",
      "mod.standalone",
    ]);
    expect(partialEntries.every((entry) => !entry.isPack)).toBe(true);
  });

  it("finds other installed packs requiring a shared part via findAffectedInstalledPacks", () => {
    const installedById = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
      ["pack.part.rig", makeInstalled({ id: "pack.part.rig" })],
      ["pack.part.opt", makeInstalled({ id: "pack.part.opt" })],
    ]);

    // Disabling/removing pack.part.core affects both installed packs.
    expect(
      findAffectedInstalledPacks(["pack.part.core"], allListings, installedById).map(
        (pack) => pack.id,
      ),
    ).toEqual(["pack.alpha", "pack.bravo"]);

    // Excluding pack.alpha (e.g. disabling Alpha Pack itself) still warns about Bravo Pack.
    expect(
      findAffectedInstalledPacks(
        ["pack.part.core", "pack.part.rig"],
        allListings,
        installedById,
        "pack.alpha",
      ).map((pack) => pack.id),
    ).toEqual(["pack.bravo"]);

    // Optional part does not trigger a required-part warning.
    expect(
      findAffectedInstalledPacks(["pack.part.opt"], allListings, installedById),
    ).toEqual([]);

    // Uninstalled packs are never reported.
    const onlyCore = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
    ]);
    expect(
      findAffectedInstalledPacks(["pack.part.core"], allListings, onlyCore).map(
        (pack) => pack.id,
      ),
    ).toEqual(["pack.bravo"]);
  });

  it("detects whether any currently enabled mod is marked notWorkingOn via hasEnabledMarkedMod", () => {
    const enabledMarked = [
      makeInstalled({ id: "pack.part.rig", version: "1.0.0", enabled: true }),
    ];
    const disabledMarked = [
      makeInstalled({ id: "pack.part.rig", version: "1.0.0", enabled: false }),
    ];
    const enabledWorking = [
      makeInstalled({ id: "pack.part.rig", version: "1.0.1", enabled: true }),
    ];

    expect(hasEnabledMarkedMod(enabledMarked, allListings, 27181)).toBe(true);
    expect(hasEnabledMarkedMod(disabledMarked, allListings, 27181)).toBe(false);
    expect(hasEnabledMarkedMod(enabledWorking, allListings, 27181)).toBe(false);
    expect(hasEnabledMarkedMod(enabledMarked, allListings, null)).toBe(false);
  });
});

describe("an unlisted mod's own description", () => {
  const withText = makeInstalled({
    id: "local.santa",
    displayName: "Santa Tripod",
    description: "  Santa hat and sleigh bells.  ",
  });

  it("is shown as the page text, and the page says it is from the mod file", () => {
    const listing = createLocalListingFallback(withText);
    expect(listing.description).toBe("Santa hat and sleigh bells.");
    expect(usesModFileDescription(withText)).toBe(true);
    expect(usesModFileDescription(withText, null)).toBe(true);
  });

  it("keeps the plain sentence when the file has no description", () => {
    for (const description of [undefined, "", "   "]) {
      const bare = makeInstalled({ id: "local.bare", description });
      expect(createLocalListingFallback(bare).description).toBe(
        "Installed locally on this PC. Not listed in the catalogue.",
      );
      expect(usesModFileDescription(bare)).toBe(false);
    }
  });

  it("never replaces store text when a catalogue listing matched", () => {
    const matched = makeListing({ description: "Store text." });
    expect(createLocalListingFallback(withText, matched).description).toBe("Store text.");
    expect(usesModFileDescription(withText, matched)).toBe(false);
  });
});

describe("buildGameFolderFindings", () => {
  const overlayA = makeListing({ id: "a.overlay", kind: "overlay", title: "Zeta Loader", creator: "Z" });
  const overlayB = makeListing({ id: "b.overlay", kind: "overlay", title: "alpha shaders", creator: "A" });
  const plainMod = makeListing({ id: "c.mod", kind: "mod", title: "Not an overlay" });
  const listings = [overlayA, overlayB, plainMod];

  it("names each match from the catalogue, A to Z, and keeps the leftovers", () => {
    const detection: GameFolderDetection = {
      matches: [
        { listingId: "a.overlay", fileCount: 12 },
        { listingId: "b.overlay", fileCount: 3 },
      ],
      others: [
        { id: "mods", label: "Other files in the Mods folder" },
        { id: "dxgi-dll", label: "dxgi.dll" },
      ],
    };
    const found = buildGameFolderFindings(detection, listings, new Set());
    expect(found.matches).toEqual([
      { listingId: "b.overlay", title: "alpha shaders", creator: "A", fileCount: 3 },
      { listingId: "a.overlay", title: "Zeta Loader", creator: "Z", fileCount: 12 },
    ]);
    expect(found.others.map((item) => item.id)).toEqual(["mods", "dxgi-dll"]);
  });

  it("drops unknown listings, non-overlays, installed overlays and repeats", () => {
    const detection: GameFolderDetection = {
      matches: [
        { listingId: "ghost.overlay", fileCount: 1 },
        { listingId: "c.mod", fileCount: 1 },
        { listingId: "a.overlay", fileCount: 2 },
        { listingId: "a.overlay", fileCount: 2 },
        { listingId: "b.overlay", fileCount: 2 },
      ],
      others: [
        { id: "mods", label: "x" },
        { id: "mods", label: "x" },
      ],
    };
    const found = buildGameFolderFindings(detection, listings, new Set(["b.overlay"]));
    expect(found.matches.map((item) => item.listingId)).toEqual(["a.overlay"]);
    expect(found.others).toHaveLength(1);
  });

  it("is empty when nothing was run", () => {
    expect(buildGameFolderFindings(null, listings, new Set())).toEqual({ matches: [], others: [] });
    expect(buildGameFolderFindings(undefined, listings, new Set())).toEqual({
      matches: [],
      others: [],
    });
  });
});
