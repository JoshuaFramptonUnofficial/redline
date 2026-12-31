import { describe, expect, it } from "vitest";
import type {
  GameFolderDetection,
  InstallProgressEvent,
  InstalledModInfo,
} from "@/bridge/types";
import type { InstalledItem } from "@/catalogue/installed-match";
import { linkedItemsById } from "@/screens/install-flow/install-chain";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import {
  buildGameFolderFindings,
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  updateWaitsForPlayer,
  entryTileState,
  filterInstalledMods,
  findAffectedInstalledPacks,
  findDisplacedInstalledPacks,
  findPartsToSwitchOffWithDisplaced,
  formatDisplacedPacksNotice,
  hasAutoUpdateMenu,
  hasEnabledMarkedMod,
  isAdoptedOverlayVersion,
  isPackInstalled,
  LOCAL_MOD_PICTURE,
  localOpenId,
  parseLocalOpenId,
  pickOverlayAutoUpdates,
  resolveAutoUpdate,
  resolveInstalledUpdate,
  resolvePackInstalledState,
  resolveShownPacks,
  UNKNOWN_MOD_CREATOR,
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

/**
 * A mod already recognised by its file hash as the listing of the same id (the hash step is
 * tested in `installed-match.test.ts`). `makeUnknown` is one that matched nothing.
 */
function makeInstalled(overrides: Partial<InstalledItem> = {}): InstalledItem {
  const id = overrides.id ?? "example.mod";
  const version = overrides.version ?? "1.0.0";
  return {
    id,
    displayName: "Example Local Name",
    version,
    author: "Local Author",
    slot: "tripod",
    enabled: false,
    scanned: false,
    sizeBytes: 4096,
    isFolder: false,
    listingId: id,
    matchedVersion: version,
    pulled: null,
    ...overrides,
  };
}

function makeUnknown(overrides: Partial<InstalledItem> = {}): InstalledItem {
  return makeInstalled({ listingId: null, matchedVersion: null, ...overrides });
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
        makeUnknown({
          id: "local.custom-sound",
          displayName: "Custom Horn",
          version: "0.4.0",
          author: "",
          slot: "sound",
          enabled: false,
          scanned: false,
        }),
        makeUnknown({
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
    expect(custom.creator).toBe(UNKNOWN_MOD_CREATOR);
    expect(custom.unknown).toBe(true);
    expect(custom.openId).toBe("local:local.custom-sound");
    expect(custom.picture).toBe("");
    expect(custom.kind).toBe("mod");
    expect(custom.scanned).toBe(false);
    expect(custom.duplicate).toBe(true);

    const nameless = byId.get("local.nameless")!;
    expect(nameless.title).toBe("local.nameless");
    expect(nameless.creator).toBe(UNKNOWN_MOD_CREATOR);

    // A recognised mod opens its listing's page under the listing's own id.
    expect(revive.unknown).toBe(false);
    expect(revive.openId).toBe("legacy05.revive");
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

  it("never links a file to the catalogue by its id or title: only a hash match does", () => {
    const catalogueListing = makeListing({
      id: "legacy05.module3-active-26369083",
      title: "Project 05 Revive",
      creator: "Joshua Frampton",
      screenshots: [
        "https://files.wotwmods.download/pics/legacy05.module3-active-26369083/1.webp",
      ],
      versions: [makeVersion({ version: "9.9.9", date: "2026-12-10" })],
    });
    // Same title as a listing (an edition variant), and another file wearing the listing's own id.
    const ogEdition = makeUnknown({
      id: "legacy05.module3-active-26369083-og",
      displayName: "Project 05 Revive - OG Movie Sounds",
      author: "@framptonbtw",
      version: "2.2.1",
    });
    const faked = makeUnknown({
      id: "legacy05.module3-active-26369083",
      displayName: "Project 05 Revive",
      author: "Joshua Frampton",
      version: "1.0.0",
    });

    const entries = buildInstalledModEntries({
      mods: [ogEdition, faked],
      listings: [catalogueListing],
      gameBuild: 27174492,
      favourites: new Set(),
    });

    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.listing).toBeNull();
      expect(entry.unknown).toBe(true);
      expect(entry.picture).toBe("");
      expect(entry.creator).toBe(UNKNOWN_MOD_CREATOR);
      expect(entry.kind).toBe("mod");
      expect(entry.updateWaiting).toBe(false);
      expect(entry.recommendedVersion).toBeNull();
      expect(entry.marked).toBe(false);
      expect(entry.openId.startsWith("local:")).toBe(true);
    }
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get("legacy05.module3-active-26369083-og")?.title).toBe(
      "Project 05 Revive - OG Movie Sounds",
    );
    // The faked file keeps its own name and version, and its page is not the listing's page.
    expect(byId.get("legacy05.module3-active-26369083")?.version).toBe("1.0.0");
    expect(byId.get("legacy05.module3-active-26369083")?.openId).toBe(
      localOpenId("legacy05.module3-active-26369083"),
    );
  });

  it("shows a file whose hash is still pending plainly: no unknown label, no catalogue", () => {
    const [entry] = buildInstalledModEntries({
      mods: [
        makeUnknown({
          id: "pending.mod",
          displayName: "Waiting Mod",
          author: "Some Author",
          hashPending: true,
        }),
      ],
      listings: [makeListing({ id: "pending.mod", title: "Listed Title" })],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(entry.unknown).toBe(false);
    expect(entry.listing).toBeNull();
    expect(entry.title).toBe("Waiting Mod");
    expect(entry.creator).toBe("Some Author");
    expect(entry.updateWaiting).toBe(false);
    expect(entry.marked).toBe(false);
  });

  it("marks an installed copy of a version pulled as unsafe and leaves other pulls alone", () => {
    const listing = makeListing({
      id: "mod.pulled-later",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-11-01", pulled: "unsafe" }),
        makeVersion({ version: "1.1.0", date: "2026-12-01" }),
      ],
    });
    const [unsafe] = buildInstalledModEntries({
      mods: [makeInstalled({ id: "mod.pulled-later", version: "1.0.0", pulled: "unsafe" })],
      listings: [listing],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(unsafe.pulledUnsafe).toBe(true);
    // The hash still matches the listing, so it is still linked and still sees its update.
    expect(unsafe.listing).toBe(listing);
    expect(unsafe.updateWaiting).toBe(true);
    expect(entryTileState(unsafe, false).pulledUnsafe).toBe(true);

    const [removed] = buildInstalledModEntries({
      mods: [makeInstalled({ id: "mod.pulled-later", version: "1.0.0", pulled: "removed" })],
      listings: [listing],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(removed.pulledUnsafe).toBe(false);
  });
});

describe("filterInstalledMods", () => {
  const entries = buildInstalledModEntries({
    mods: [
      makeInstalled({ id: "legacy05.revive", version: "2.2.1" }),
      makeUnknown({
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
    expect(filterInstalledMods(entries, "CLASSIC siren").map((e) => e.id)).toEqual([
      "local.soundpack",
    ]);
    expect(filterInstalledMods(entries, "unknown mod").map((e) => e.id)).toEqual([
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

describe("updateWaitsForPlayer", () => {
  const needed = makeListing({ id: "loader", kind: "overlay" });
  const mod = {
    ...makeListing({ id: "wants-loader" }),
    dependencies: [{ listingId: "loader", required: true }],
  };
  const lookup = (installed: boolean) => () => ({ installed, enabled: installed });

  it("waits when the update needs something that is not on this PC, or a newer Redline", () => {
    expect(updateWaitsForPlayer(mod, [mod, needed], lookup(false), "0.3.1")).toBe(true);
    expect(updateWaitsForPlayer(mod, [mod, needed], lookup(true), "0.3.1")).toBe(false);
    // The loader left the list but is still installed: nothing new is needed.
    expect(updateWaitsForPlayer(mod, [mod], lookup(true), "0.3.1")).toBe(false);
    expect(updateWaitsForPlayer(mod, [mod], lookup(false), "0.3.1")).toBe(true);
    const newer = { ...needed, needsRedline: "0.4.0" };
    expect(updateWaitsForPlayer(newer, [newer], lookup(true), "0.3.1")).toBe(true);
    expect(updateWaitsForPlayer(newer, [newer], lookup(true), "0.4.0")).toBe(false);
  });
});

describe("createLocalListingFallback", () => {
  it("says of an add-on that it left the mods list, not that its file is unknown", () => {
    const listing = createLocalListingFallback(
      makeInstalled({ id: "gone.overlay", slot: "overlay", displayName: "Old one", author: "Ann" }),
    );
    expect(listing.kind).toBe("overlay");
    expect(listing.title).toBe("Old one");
    expect(listing.creator).toBe("Ann");
    expect(listing.description).toContain("no longer in the mods list");
    expect(listing.description).toContain("turn it off or remove it");
  });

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
    // The file's author is its own say-so: the page never presents it as the maker.
    expect(listing.creator).toBe(UNKNOWN_MOD_CREATOR);
    expect(listing.screenshots).toEqual([]);
    expect(listing.versions).toHaveLength(1);
    expect(listing.versions[0].version).toBe("1.4.2");
    expect(listing.versions[0].sizeBytes).toBe(12_345_678);
  });

  it("falls back to the id when the display name is blank", () => {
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
    expect(listing.creator).toBe(UNKNOWN_MOD_CREATOR);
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

  it("shows a pack when any one of its parts is on this PC, required or optional", () => {
    const onlyCore = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
    ]);
    // Alpha and Bravo both list the core part; Alpha has more of its parts to show, so only one
    // tile is made for the one part (the next test covers the rules).
    expect(isPackInstalled(packA, allListings, onlyCore)).toBe(true);
    expect(isPackInstalled(packB, allListings, onlyCore)).toBe(false);
    expect(isPackInstalled(standalone, allListings, onlyCore)).toBe(false);

    // An optional part alone is enough, and so is a pack with no required part at all.
    const optionalOnlyPack = makeListing({
      id: "pack.optional-only",
      kind: "pack",
      parts: [
        { modId: "pack.part.opt", required: false },
        { modId: "mod.standalone", required: false },
      ],
    });
    const withOptional = new Map<string, InstalledModInfo>([
      ["pack.part.opt", makeInstalled({ id: "pack.part.opt" })],
    ]);
    expect(isPackInstalled(optionalOnlyPack, [optionalOnlyPack], new Map())).toBe(false);
    expect(isPackInstalled(optionalOnlyPack, [optionalOnlyPack], withOptional)).toBe(true);

    const emptyPack = makeListing({ id: "pack.empty", kind: "pack", parts: [] });
    expect(isPackInstalled(emptyPack, [emptyPack], onlyCore)).toBe(false);
  });

  it("applies the remembered-pack and one-tile-per-part rules in resolveShownPacks", () => {
    const small = makeListing({
      id: "pack.small",
      kind: "pack",
      title: "Small",
      parts: [{ modId: "pack.part.core", required: true }],
    });
    const listings = [packA, packB, small, partCore, partRig, partOpt];
    const on = (...ids: string[]) =>
      new Map<string, InstalledModInfo>(ids.map((id) => [id, makeInstalled({ id })] as const));

    // Nothing on the PC: no tile, remembered or not (a remembered pack with no part left is stale).
    expect([...resolveShownPacks(listings, on(), ["pack.alpha"])]).toEqual([]);

    // One shared part: the pack with the most parts present wins; a tie goes to catalogue order.
    expect([...resolveShownPacks(listings, on("pack.part.core"))]).toEqual(["pack.alpha"]);
    expect([...resolveShownPacks(listings, on("pack.part.core", "pack.part.opt"))]).toEqual([
      "pack.alpha",
    ]);
    // Bravo holds core and opt but Alpha holds core, rig and opt: with all of core and opt and
    // rig on this PC, Alpha covers every part and no second tile appears.
    expect([
      ...resolveShownPacks(listings, on("pack.part.core", "pack.part.rig", "pack.part.opt")),
    ]).toEqual(["pack.alpha"]);

    // The remembered pack is the one shown, even with fewer parts present.
    expect([...resolveShownPacks(listings, on("pack.part.core"), ["pack.small"])]).toEqual([
      "pack.small",
    ]);
    expect([
      ...resolveShownPacks(listings, on("pack.part.core", "pack.part.rig"), ["pack.bravo"]),
    ]).toEqual(["pack.bravo", "pack.alpha"]);

    // Two remembered packs both keep their tile.
    expect([
      ...resolveShownPacks(listings, on("pack.part.core", "pack.part.opt"), [
        "pack.alpha",
        "pack.bravo",
      ]),
    ]).toEqual(["pack.alpha", "pack.bravo"]);

    // A pack that covers a part nobody else shows gets its own tile too.
    const lonely = makeListing({
      id: "pack.lonely",
      kind: "pack",
      parts: [{ modId: "mod.standalone", required: true }],
    });
    expect([
      ...resolveShownPacks([...listings, lonely, standalone], on("pack.part.core", "mod.standalone")),
    ]).toEqual(["pack.alpha", "pack.lonely"]);
  });

  it("names the required parts that are missing, and never an optional one", () => {
    const withoutRig = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core", version: "1.1.0" })],
    ]);
    const missing = resolvePackInstalledState(packA, allListings, withoutRig, 27181);
    expect(missing.installed).toBe(true);
    expect(missing.installedPartIds).toEqual(["pack.part.core"]);
    expect(missing.missingRequiredPartIds).toEqual(["pack.part.rig"]);

    // The optional part is absent and nothing is said about it.
    const noOptional = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core", version: "1.1.0" })],
      ["pack.part.rig", makeInstalled({ id: "pack.part.rig", version: "1.0.1" })],
    ]);
    expect(
      resolvePackInstalledState(packA, allListings, noOptional, 27181).missingRequiredPartIds,
    ).toEqual([]);

    // Not on this PC at all: not installed, though every required part is "missing".
    const none = resolvePackInstalledState(packA, allListings, new Map(), 27181);
    expect(none.installed).toBe(false);
  });

  it("says nothing is missing while a file's hash is still being worked out", () => {
    const core = makeInstalled({ id: "pack.part.core", version: "1.1.0" });
    // The rig file is on the PC but its hash is not known yet, so it cannot be told from a
    // stranger: the pack must not claim the rig is missing.
    const pending = makeUnknown({ id: "pack.part.rig", hashPending: true });

    const waiting = buildInstalledModEntries({
      mods: [core, pending],
      listings: [packA, partCore, partRig, partOpt],
      gameBuild: 27181,
      favourites: new Set(),
    });
    const waitingPack = waiting.find((entry) => entry.id === "pack.alpha");
    expect(waitingPack?.missingRequiredPartIds).toEqual([]);
    expect(entryTileState(waitingPack!, false).missingParts).toBe(false);

    // Once the hash is known and it is not the rig, the warning comes back.
    const settled = buildInstalledModEntries({
      mods: [core, { ...pending, hashPending: false }],
      listings: [packA, partCore, partRig, partOpt],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(settled.find((entry) => entry.id === "pack.alpha")?.missingRequiredPartIds).toEqual([
      "pack.part.rig",
    ]);

    // The same through the lookup the pages use.
    const lookup = linkedItemsById([core, pending]);
    expect(lookup.hashesPending).toBe(true);
    expect(
      resolvePackInstalledState(packA, allListings, lookup, 27181).missingRequiredPartIds,
    ).toEqual([]);
    expect(
      resolvePackInstalledState(packA, allListings, linkedItemsById([core]), 27181)
        .missingRequiredPartIds,
    ).toEqual(["pack.part.rig"]);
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
    expect(state.missingRequiredPartIds).toEqual([]);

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
    // The optional part is not installed, which is no reason for a warning.
    expect(cleanState.missingRequiredPartIds).toEqual([]);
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

    expect(packEntry.missingRequiredPartIds).toEqual([]);

    // One part on this PC is enough for the pack's tile; the missing required part is named on
    // the tile and the part itself has no tile of its own.
    const partialEntries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "pack.part.core", version: "1.1.0" }),
        makeInstalled({ id: "mod.standalone", version: "1.0.0" }),
      ],
      listings: [packA, partCore, partRig, partOpt, standalone],
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(partialEntries.map((entry) => entry.id)).toEqual(["pack.alpha", "mod.standalone"]);
    expect(partialEntries[0].isPack).toBe(true);
    expect(partialEntries[0].installedPartIds).toEqual(["pack.part.core"]);
    expect(partialEntries[0].missingRequiredPartIds).toEqual(["pack.part.rig"]);
    expect(entryTileState(partialEntries[0], false).missingParts).toBe(true);
    expect(entryTileState(partialEntries[1], false).missingParts).toBe(false);
  });

  it("makes one tile for a part two packs share, and counts a pack once", () => {
    const entries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "pack.part.core", version: "1.1.0", enabled: true }),
        makeInstalled({ id: "pack.part.opt", version: "1.0.0", enabled: true }),
      ],
      listings: allListings,
      gameBuild: 27181,
      favourites: new Set(),
    });
    // Core and the optional part are in both Alpha and Bravo, and each has both on this PC:
    // neither is remembered, so the tie goes to the catalogue order and Alpha is the only tile.
    expect(entries.map((entry) => entry.id)).toEqual(["pack.alpha"]);
    expect(entries).toHaveLength(1);
    // Alpha's required rig is not here: that is a warning, not an update.
    expect(entries[0].missingRequiredPartIds).toEqual(["pack.part.rig"]);
    expect(countWaitingUpdates(entries)).toBe(0);
  });

  it("keeps a remembered pack's tile and lets the other pack sharing its part go", () => {
    const mods = [
      makeInstalled({ id: "pack.part.core", version: "1.1.0" }),
      makeInstalled({ id: "pack.part.opt", version: "1.0.0" }),
    ];
    const entries = buildInstalledModEntries({
      mods,
      listings: allListings,
      gameBuild: 27181,
      favourites: new Set(),
      installedPacks: ["pack.bravo"],
    });
    expect(entries.map((entry) => entry.id)).toEqual(["pack.bravo"]);
    expect(entries[0].installedPartIds).toEqual(["pack.part.core", "pack.part.opt"]);
  });

  it("keeps an unknown file wearing a part's id out of the pack", () => {
    const entries = buildInstalledModEntries({
      mods: [
        makeInstalled({ id: "pack.part.core", version: "1.1.0" }),
        makeUnknown({ id: "pack.part.rig", displayName: "Edited Rig" }),
      ],
      listings: allListings,
      gameBuild: 27181,
      favourites: new Set(),
    });
    const pack = entries.find((entry) => entry.id === "pack.alpha");
    expect(pack?.installedPartIds).toEqual(["pack.part.core"]);
    // The rig is still missing as far as the pack goes, and the edited file is its own tile.
    expect(pack?.missingRequiredPartIds).toEqual(["pack.part.rig"]);
    const edited = entries.find((entry) => entry.id === "pack.part.rig");
    expect(edited?.unknown).toBe(true);
    expect(edited?.listing).toBeNull();
  });

  it("finds other installed packs requiring a shared part via findAffectedInstalledPacks", () => {
    const installedById = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
      ["pack.part.rig", makeInstalled({ id: "pack.part.rig" })],
      ["pack.part.opt", makeInstalled({ id: "pack.part.opt" })],
    ]);

    const both = ["pack.alpha", "pack.bravo"];

    // Both packs were installed through Redline, so both have a tile: disabling or removing
    // pack.part.core affects both.
    expect(
      findAffectedInstalledPacks(
        ["pack.part.core"],
        allListings,
        installedById,
        undefined,
        both,
      ).map((pack) => pack.id),
    ).toEqual(["pack.alpha", "pack.bravo"]);

    // Excluding pack.alpha (e.g. disabling Alpha Pack itself) still warns about Bravo Pack.
    expect(
      findAffectedInstalledPacks(
        ["pack.part.core", "pack.part.rig"],
        allListings,
        installedById,
        "pack.alpha",
        both,
      ).map((pack) => pack.id),
    ).toEqual(["pack.bravo"]);

    // Optional part does not trigger a required-part warning.
    expect(
      findAffectedInstalledPacks(["pack.part.opt"], allListings, installedById, undefined, both),
    ).toEqual([]);

    // A pack with no tile is never reported: dropped in by hand, Alpha shows all three parts,
    // so Bravo has no tile of its own and nothing is needed by it.
    expect(
      findAffectedInstalledPacks(["pack.part.core"], allListings, installedById).map(
        (pack) => pack.id,
      ),
    ).toEqual(["pack.alpha"]);

    // Only one pack has a tile when only one is remembered or installed.
    const onlyCore = new Map<string, InstalledModInfo>([
      ["pack.part.core", makeInstalled({ id: "pack.part.core" })],
    ]);
    expect(
      findAffectedInstalledPacks(
        ["pack.part.core"],
        allListings,
        onlyCore,
        undefined,
        ["pack.bravo"],
      ).map((pack) => pack.id),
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

    // An unknown file wearing the marked part's id carries no catalogue record: no warning.
    const unknownSameId = [
      makeUnknown({ id: "pack.part.rig", version: "1.0.0", enabled: true }),
    ];
    expect(hasEnabledMarkedMod(unknownSameId, allListings, 27181)).toBe(false);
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
  });

  it("keeps the plain sentence when the file has no description", () => {
    for (const description of [undefined, "", "   "]) {
      const bare = makeInstalled({ id: "local.bare", description });
      expect(createLocalListingFallback(bare).description).toBe(
        "Redline doesn't know this file: it matches no mod in the mods list.",
      );
      expect(usesModFileDescription(bare)).toBe(false);
    }
    // While the hash is still being worked out, nothing wrong is said about the file.
    const pending = makeUnknown({ id: "local.pending", hashPending: true });
    expect(createLocalListingFallback(pending).description).toBe(
      "Redline is still checking this file.",
    );
  });

  it("carries nothing from the catalogue, whatever id the file wears", () => {
    const faked = makeUnknown({ id: "example.mod", displayName: "Edited", slot: "" });
    const listing = createLocalListingFallback(faked);
    expect(listing.screenshots).toEqual([]);
    expect(listing.coOwners).toEqual([]);
    expect(listing.donationLink).toBeNull();
    expect(listing.parts).toEqual([]);
    expect(listing.dependencies).toBeUndefined();
  });

  it("round-trips the page name an unknown mod is opened under", () => {
    expect(parseLocalOpenId(localOpenId("a.b"))).toBe("a.b");
    expect(parseLocalOpenId("a.b")).toBeNull();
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

describe("resolveAutoUpdate", () => {
  const off = { autoUpdateEnabled: false, perModOverrides: {} };
  const on = { autoUpdateEnabled: true, perModOverrides: {} };

  it("follows the global setting when nobody chose anything", () => {
    expect(resolveAutoUpdate(off, "part", ["pack"])).toBe(false);
    expect(resolveAutoUpdate(on, "part", ["pack"])).toBe(true);
    expect(resolveAutoUpdate(on, "part")).toBe(true);
  });

  it("lets a pack's choice reach its parts", () => {
    expect(
      resolveAutoUpdate({ ...off, perModOverrides: { pack: true } }, "part", ["pack"]),
    ).toBe(true);
    expect(
      resolveAutoUpdate({ ...on, perModOverrides: { pack: false } }, "part", ["pack"]),
    ).toBe(false);
    // A pack that does not hold the part has no say.
    expect(
      resolveAutoUpdate({ ...off, perModOverrides: { other: true } }, "part", ["pack"]),
    ).toBe(false);
  });

  it("lets the part's own page choice win over its pack's", () => {
    expect(
      resolveAutoUpdate({ ...off, perModOverrides: { part: true, pack: false } }, "part", [
        "pack",
      ]),
    ).toBe(true);
    expect(
      resolveAutoUpdate({ ...on, perModOverrides: { part: false, pack: true } }, "part", [
        "pack",
      ]),
    ).toBe(false);
  });

  it("never updates a part against the Off of any pack that holds it", () => {
    const prefs = { ...on, perModOverrides: { a: true, b: false } };
    expect(resolveAutoUpdate(prefs, "part", ["a", "b"])).toBe(false);
    expect(resolveAutoUpdate(prefs, "part", ["a"])).toBe(true);
  });
});

describe("findPartsToSwitchOffWithDisplaced", () => {
  const listing = (id: string, parts?: string[], kind: CatalogueListing["kind"] = "mod") =>
    makeListing({
      id,
      kind,
      parts: (parts ?? []).map((modId) => ({ modId, required: true })),
    });
  // Two tripod packs (skin + horns each), one shared sound part, and a lone mod.
  const skinA = listing("a.skin");
  const hornsA = listing("a.horns");
  const skinB = listing("b.skin");
  const hornsB = listing("b.horns");
  const shared = listing("shared.sound");
  const lone = listing("lone.mod");
  const packOne = listing("pack.one", ["a.skin", "a.horns", "shared.sound"], "pack");
  const packTwo = listing("pack.two", ["b.skin", "b.horns", "shared.sound"], "pack");
  const packThree = listing("pack.three", ["shared.sound"], "pack");
  const listings = [packOne, packTwo, packThree, skinA, hornsA, skinB, hornsB, shared, lone];

  const items = (on: string[], ids: string[]) =>
    ids.map((id) => makeInstalled({ id, enabled: on.includes(id) }));
  const all = ["a.skin", "a.horns", "b.skin", "b.horns", "shared.sound", "lone.mod"];

  it("switches off the rest of a pack whose skin lost the tripod slot", () => {
    // Pack one is on; turning pack two on gave the tripod slot to b.skin, so a.skin went off.
    const before = items(["a.skin", "a.horns"], all);
    const after = items(["b.skin", "b.horns", "a.horns"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({
        before,
        after,
        requestedIds: ["b.skin", "b.horns"],
        listings,
      }),
    ).toEqual(["a.horns"]);
  });

  it("works the same when a single part is switched on", () => {
    const before = items(["a.skin", "a.horns"], all);
    const after = items(["b.skin", "a.horns"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({ before, after, requestedIds: ["b.skin"], listings }),
    ).toEqual(["a.horns"]);
  });

  it("does nothing when no slot was taken over", () => {
    // Sound parts are not exclusive: switching more on switches nothing off.
    const before = items(["a.skin", "a.horns"], all);
    const after = items(["a.skin", "a.horns", "shared.sound"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({ before, after, requestedIds: ["shared.sound"], listings }),
    ).toEqual([]);
    // Nothing was asked for and nothing changed.
    expect(
      findPartsToSwitchOffWithDisplaced({ before, after: before, requestedIds: [], listings }),
    ).toEqual([]);
  });

  it("leaves a mod that is not in a pack alone, and keeps a part another pack still needs", () => {
    // A lone mod pushed out: no pack, so nothing else moves.
    const before = items(["lone.mod", "a.skin"], all);
    const after = items(["a.skin"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({ before, after, requestedIds: ["b.skin"], listings }),
    ).toEqual([]);

    // Pack one loses its skin but its sound part is also pack three's, which was not displaced:
    // that one stays on, the pack's own horns go.
    const beforeShared = items(["a.skin", "a.horns", "shared.sound"], all);
    const afterShared = items(["b.skin", "a.horns", "shared.sound"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({
        before: beforeShared,
        after: afterShared,
        requestedIds: ["b.skin"],
        listings,
        installedPacks: ["pack.one", "pack.three"],
      }),
    ).toEqual(["a.horns"]);
  });

  it("never switches off what was asked for, and names a part once for two displaced packs", () => {
    // Pack two is turned on and its shared sound part was already on for pack one: the asked-for
    // part stays on even though pack one is displaced.
    const before = items(["a.skin", "a.horns", "shared.sound"], all);
    const after = items(["b.skin", "b.horns", "a.horns", "shared.sound"], all);
    expect(
      findPartsToSwitchOffWithDisplaced({
        before,
        after,
        requestedIds: ["b.skin", "b.horns", "shared.sound"],
        listings,
      }),
    ).toEqual(["a.horns"]);
  });

  it("does not touch a pack none of whose parts is on this PC any more", () => {
    // The displaced file is gone from the PC after the change: nothing to compare, nothing done.
    const before = items(["a.skin"], all);
    const after = items([], all.filter((id) => id !== "a.skin"));
    expect(
      findPartsToSwitchOffWithDisplaced({ before, after, requestedIds: ["b.skin"], listings }),
    ).toEqual([]);
  });

  it("identifies displaced packs and formats a clear notice naming the pack and new mod", () => {
    const titledPackOne = { ...packOne, title: "05 Faithful Pack" };
    const titledPackTwo = { ...packTwo, title: "1953 Classic Pack" };
    const titledListings = [
      titledPackOne,
      titledPackTwo,
      packThree,
      skinA,
      hornsA,
      skinB,
      hornsB,
      shared,
      lone,
    ];
    const before = items(["a.skin", "a.horns"], all);
    const after = items(["b.skin", "b.horns", "a.horns"], all);

    const displaced = findDisplacedInstalledPacks({
      before,
      after,
      requestedIds: ["b.skin", "b.horns"],
      listings: titledListings,
      activatingId: "pack.two",
    });
    expect(displaced.map((p) => p.id)).toEqual(["pack.one"]);
    expect(formatDisplacedPacksNotice(displaced, "1953 Classic Pack")).toBe(
      "Switched off 05 Faithful Pack because 1953 Classic Pack uses the same slot.",
    );
    expect(
      formatDisplacedPacksNotice([titledPackOne, titledPackTwo], "Project 05 Revive"),
    ).toBe(
      "Switched off 05 Faithful Pack and 1953 Classic Pack because Project 05 Revive uses the same slot.",
    );
    expect(formatDisplacedPacksNotice([], "Project 05 Revive")).toBeNull();
  });
});

describe("offline damaged-cache fallback when listings is empty", () => {
  it("uses local mod.json metadata instead of Unknown mod, reserving Unknown mod for corrupt/manifest-less entries", () => {
    const validLocal = makeUnknown({
      id: "legacy05.revive",
      displayName: "Project 05 Revive",
      author: "Joshua Frampton",
      version: "2.2.2",
      description: "2005 movie tripod mod.",
    });
    const validNoAuthor = makeUnknown({
      id: "ztmy.hud",
      displayName: "Martian Green UI",
      author: "",
      version: "1.0.0",
    });
    const manifestLess = makeUnknown({
      id: "",
      displayName: "   ",
      author: "  ",
      version: "",
    });

    const entries = buildInstalledModEntries({
      mods: [validLocal, validNoAuthor, manifestLess],
      listings: [],
      gameBuild: 27181,
      favourites: new Set(),
    });

    const revive = entries.find((entry) => entry.id === "legacy05.revive")!;
    expect(revive.title).toBe("Project 05 Revive");
    expect(revive.creator).toBe("Joshua Frampton");
    expect(revive.unknown).toBe(false);

    const hud = entries.find((entry) => entry.id === "ztmy.hud")!;
    expect(hud.title).toBe("Martian Green UI");
    expect(hud.creator).toBe("");
    expect(hud.unknown).toBe(false);

    const corrupt = entries.find((entry) => entry.id === "")!;
    expect(corrupt.title).toBe(UNKNOWN_MOD_CREATOR);
    expect(corrupt.creator).toBe(UNKNOWN_MOD_CREATOR);
    expect(corrupt.unknown).toBe(true);

    const fallback = createLocalListingFallback(validLocal, { catalogueUnavailable: true });
    expect(fallback.title).toBe("Project 05 Revive");
    expect(fallback.creator).toBe("Joshua Frampton");
    expect(fallback.description).toBe("2005 movie tripod mod.");

    const fallbackNoDesc = createLocalListingFallback(validNoAuthor, {
      catalogueUnavailable: true,
    });
    expect(fallbackNoDesc.creator).toBe("");
    expect(fallbackNoDesc.description).toContain("offline");
  });
});

describe("resolveInstalledUpdate for overlays", () => {
  const HASH_A = "a".repeat(64);
  const HASH_B = "b".repeat(64);
  const overlay = (...versions: Partial<CatalogueVersion>[]) =>
    makeListing({
      id: "crow.reshade",
      kind: "overlay",
      versions: versions.map((version) => makeVersion(version)),
    });

  it("offers an update when the version string is the same but the file hash differs", () => {
    const listing = overlay({ version: "1.3.0", bundleSha256: HASH_B });
    const status = resolveInstalledUpdate({ version: "1.3.0", sha256: HASH_A }, listing, 27181);
    expect(status).toEqual({ updateWaiting: true, recommendedVersion: "1.3.0" });
  });

  it("offers nothing when version and hash both match, whatever the letter case", () => {
    const listing = overlay({ version: "1.3.0", bundleSha256: HASH_A.toUpperCase() });
    expect(
      resolveInstalledUpdate({ version: "1.3.0", sha256: HASH_A }, listing, 27181).updateWaiting,
    ).toBe(false);
  });

  it("compares by version alone when the installed copy has no usable ZIP hash", () => {
    const listing = overlay({ version: "1.3.0", bundleSha256: HASH_B });
    for (const sha256 of [undefined, null, "", "not-a-hash"]) {
      expect(
        resolveInstalledUpdate({ version: "1.3.0", sha256 }, listing, 27181).updateWaiting,
      ).toBe(false);
    }
    // A string alone is a version alone, as for a mod.
    expect(resolveInstalledUpdate("1.3.0", listing, 27181).updateWaiting).toBe(false);
    expect(resolveInstalledUpdate("1.2.0", listing, 27181).updateWaiting).toBe(true);
  });

  it("still updates by version when the version is newer, hash or no hash", () => {
    const listing = overlay(
      { version: "1.3.0", date: "2026-12-01" },
      { version: "1.4.0", date: "2026-12-05", bundleSha256: HASH_B },
    );
    const status = resolveInstalledUpdate({ version: "1.3.0", sha256: HASH_A }, listing, 27181);
    expect(status).toEqual({ updateWaiting: true, recommendedVersion: "1.4.0" });
  });

  it("never offers an update to a linked overlay, whatever hashes the catalogue lists", () => {
    const listing = overlay({ version: "1.3.0", bundleSha256: HASH_B });
    for (const version of ["unknown", "Unknown", " unknown "]) {
      expect(isAdoptedOverlayVersion(version)).toBe(true);
      expect(
        resolveInstalledUpdate({ version, sha256: HASH_A }, listing, 27181).updateWaiting,
      ).toBe(false);
      expect(resolveInstalledUpdate(version, listing, 27181).updateWaiting).toBe(false);
    }
    expect(isAdoptedOverlayVersion("1.3.0")).toBe(false);
  });

  it("does not compare hashes for a mod", () => {
    const listing = makeListing({ versions: [makeVersion({ version: "1.0.0", bundleSha256: HASH_B })] });
    expect(
      resolveInstalledUpdate({ version: "1.0.0", sha256: HASH_A }, listing, 27181).updateWaiting,
    ).toBe(false);
  });
});

describe("pickOverlayAutoUpdates", () => {
  const HASH_OLD = "a".repeat(64);
  const HASH_NEW = "b".repeat(64);
  const on = { autoUpdateEnabled: true, perModOverrides: {} };
  const off = { autoUpdateEnabled: false, perModOverrides: {} };

  const overlayListing = (overrides: Partial<CatalogueListing> = {}) =>
    makeListing({
      id: "crow.reshade",
      kind: "overlay",
      versions: [
        makeVersion({ version: "1.0.0", date: "2026-12-01", bundleSha256: HASH_OLD }),
        makeVersion({ version: "2.0.0", date: "2026-12-05" }),
      ],
      ...overrides,
    });
  const overlayItem = (overrides: Partial<InstalledItem> = {}) =>
    makeInstalled({
      id: "crow.reshade",
      slot: "overlay",
      isFolder: true,
      version: "1.0.0",
      sha256: HASH_OLD,
      enabled: true,
      ...overrides,
    });
  const pick = (
    overrides: Partial<Parameters<typeof pickOverlayAutoUpdates>[0]> = {},
  ): ReturnType<typeof pickOverlayAutoUpdates> =>
    pickOverlayAutoUpdates({
      items: [overlayItem()],
      listings: [overlayListing()],
      prefs: on,
      gameBuild: 27181,
      gameRunning: false,
      launching: false,
      installing: {},
      attempted: new Set(),
      ...overrides,
    });

  it("picks an overlay with a newer version when auto-update is on", () => {
    const picks = pick();
    expect(picks).toHaveLength(1);
    expect(picks[0]).toMatchObject({ listingId: "crow.reshade", version: "2.0.0" });
  });

  it("follows the global setting and the page's own choice, as mods do", () => {
    expect(pick({ prefs: off })).toEqual([]);
    expect(pick({ prefs: { autoUpdateEnabled: false, perModOverrides: { "crow.reshade": true } } })).toHaveLength(1);
    expect(pick({ prefs: { autoUpdateEnabled: true, perModOverrides: { "crow.reshade": false } } })).toEqual([]);
  });

  it("picks the same version with a new file hash", () => {
    const listing = overlayListing({
      versions: [makeVersion({ version: "1.0.0", bundleSha256: HASH_NEW })],
    });
    const picks = pick({ listings: [listing] });
    expect(picks).toHaveLength(1);
    expect(picks[0].version).toBe("1.0.0");
  });

  it("never runs while the game runs or is being launched, or without a game build", () => {
    expect(pick({ gameRunning: true })).toEqual([]);
    expect(pick({ launching: true })).toEqual([]);
    expect(pick({ gameBuild: null })).toEqual([]);
  });

  it("leaves a tool, a mod and a linked overlay alone", () => {
    const tool = makeListing({ id: "crow.tool", kind: "tool", versions: [makeVersion({ version: "2.0.0" })] });
    const toolItem = makeInstalled({ id: "crow.tool", slot: "tool", isFolder: true, version: "1.0.0" });
    const mod = makeListing({ id: "crow.mod", kind: "mod", versions: [makeVersion({ version: "2.0.0" })] });
    const modItem = makeInstalled({ id: "crow.mod", version: "1.0.0" });
    expect(pick({ items: [toolItem, modItem], listings: [tool, mod] })).toEqual([]);

    const linked = overlayItem({ version: "unknown", sha256: "0".repeat(64) });
    expect(pick({ items: [linked] })).toEqual([]);
  });

  it("updates a hidden part by the setting of its mod", () => {
    const hidden = overlayListing({ packOnly: true });
    const owner = makeListing({
      id: "revive",
      dependencies: [{ listingId: hidden.id, required: false }],
    });
    const items = [overlayItem(), makeInstalled({ id: "revive", version: "1.0.0" })];
    const listings = [hidden, owner];
    expect(pick({ items, listings })).toHaveLength(1);
    expect(pick({ items, listings, prefs: { ...on, perModOverrides: { revive: false } } })).toEqual([]);

    // One row for both, with the part's update on it.
    const entries = buildInstalledModEntries({
      mods: items,
      listings,
      gameBuild: 27181,
      favourites: new Set(),
    });
    expect(entries.map((entry) => entry.id)).toEqual(["revive"]);
    expect(entries[0].updateWaiting).toBe(true);
  });

  it("skips a pack-only overlay, one that is installing, and one nothing recognised", () => {
    expect(pick({ listings: [overlayListing({ packOnly: true })] })).toEqual([]);
    expect(pick({ installing: { "crow.reshade": { stage: "downloading" } } })).toEqual([]);
    expect(pick({ items: [overlayItem({ listingId: null, matchedVersion: null })] })).toEqual([]);
  });

  it("does not try again what was already attempted, and tries a newer file again", () => {
    const first = pick();
    expect(first).toHaveLength(1);
    expect(pick({ attempted: new Set([first[0].attemptKey]) })).toEqual([]);

    const newerFile = overlayListing({
      versions: [makeVersion({ version: "2.0.0", bundleSha256: HASH_NEW })],
    });
    const again = pick({ listings: [newerFile], attempted: new Set([first[0].attemptKey]) });
    expect(again).toHaveLength(1);
    expect(again[0].attemptKey).not.toBe(first[0].attemptKey);
  });

  it("does not pick an overlay that is already current", () => {
    const current = overlayListing({
      versions: [makeVersion({ version: "1.0.0", bundleSha256: HASH_OLD })],
    });
    expect(pick({ listings: [current] })).toEqual([]);
  });
});

describe("hasAutoUpdateMenu", () => {
  it("shows the page's auto-update choice for mods, packs and overlays, not for tools", () => {
    expect(hasAutoUpdateMenu("mod")).toBe(true);
    expect(hasAutoUpdateMenu("pack")).toBe(true);
    expect(hasAutoUpdateMenu("overlay")).toBe(true);
    expect(hasAutoUpdateMenu("tool")).toBe(false);
  });
});
