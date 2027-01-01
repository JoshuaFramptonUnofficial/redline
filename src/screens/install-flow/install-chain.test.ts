import { describe, expect, it } from "vitest";
import type { InstalledModInfo, InstalledModsSnapshot } from "@/bridge/types";
import { planPackRequiredDependencies } from "@/catalogue/dependencies";
import type { CatalogueListing, ListingKind } from "@/catalogue/types";
import {
  buildEnableChain,
  buildExtrasChain,
  buildInstallChain,
  buildPackInstallChain,
  chainExtraItems,
  chainNeedsDefenderHeadsUp,
  describeExceptionFolders,
  linkedItemsById,
  mergeInstalledItems,
  planHasWork,
  presenceFrom,
} from "./install-chain";

function listing(id: string, kind: ListingKind, title = id): CatalogueListing {
  return {
    id,
    kind,
    category: "script",
    title,
    creator: "Crow",
    description: "",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
  };
}

const reshade = listing("reshade", "overlay", "ReShade");
const bev = listing("bev", "overlay", "Bird's Eye View");
const helper = listing("helper", "mod");

describe("buildInstallChain", () => {
  it("installs required dependencies before the main listing and switches off ones on", () => {
    const chain = buildInstallChain(bev, "1.3.0", { toInstall: [reshade], toEnable: [helper], missingFromCatalogue: [], onlyInPacks: [] });
    expect(chain.steps).toEqual([
      { listingId: "reshade", kind: "overlay", version: null, enable: true },
      { listingId: "bev", kind: "overlay", version: "1.3.0", enable: false },
    ]);
    expect(chain.enableIds).toEqual([{ id: "helper", kind: "mod" }]);
  });
});

describe("what is only recommended", () => {
  const openrh = listing("openrh", "overlay", "OpenRH");
  const extras = { toInstall: [openrh, reshade], toEnable: [bev], missingFromCatalogue: [], onlyInPacks: [] };

  it("comes after the mod, so the mod is there when an extra fails, and nothing twice", () => {
    const plan = { toInstall: [reshade], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] };
    const chain = buildInstallChain(helper, "3.0.0", plan, extras);
    expect(chain.steps.map((step) => step.listingId)).toEqual(["reshade", "helper", "openrh"]);
    expect(chain.steps.map((step) => step.enable)).toEqual([true, false, true]);
    expect(chain.enableIds).toEqual([{ id: "bev", kind: "overlay" }]);
  });

  it("can be added to a mod that is here already", () => {
    const chain = buildExtrasChain(helper, extras);
    expect(chain.mainId).toBe("helper");
    expect(chain.steps.map((step) => step.listingId)).toEqual(["openrh", "reshade"]);
    expect(chain.enableIds).toEqual([{ id: "bev", kind: "overlay" }]);
  });
});

describe("buildPackInstallChain and planPackRequiredDependencies", () => {
  it("plans required dependencies of the pack and its selected parts ahead of the pack install", () => {
    const coreDep: CatalogueListing = listing("shared.core", "mod", "Shared Core");
    const overlayDep: CatalogueListing = listing("slythixx.melonloader", "overlay", "MelonLoader");
    const packPartA: CatalogueListing = {
      ...listing("pack.part-a", "mod", "Part A"),
      packOnly: true,
      dependencies: [{ listingId: "shared.core", required: true }],
    };
    const packPartB: CatalogueListing = {
      ...listing("pack.part-b", "mod", "Part B"),
      packOnly: true,
      // Internal dependency on sibling part A should NOT trigger onlyInPacks or extra install.
      dependencies: [{ listingId: "pack.part-a", required: true }],
    };
    const pack: CatalogueListing = {
      ...listing("acme.bundle", "pack", "Acme Bundle"),
      parts: [
        { modId: "pack.part-a", required: true },
        { modId: "pack.part-b", required: false },
      ],
      dependencies: [{ listingId: "slythixx.melonloader", required: true }],
    };
    const all = [pack, packPartA, packPartB, coreDep, overlayDep];

    const plan = planPackRequiredDependencies(
      pack.id,
      ["pack.part-a", "pack.part-b"],
      all,
      (id) =>
        id === "shared.core"
          ? { installed: true, enabled: false }
          : { installed: false, enabled: false },
    );

    expect(plan.missingFromCatalogue).toEqual([]);
    expect(plan.onlyInPacks).toEqual([]);
    expect(plan.toInstall.map((item) => item.id)).toEqual(["slythixx.melonloader"]);
    expect(plan.toEnable.map((item) => item.id)).toEqual(["shared.core"]);

    const chain = buildPackInstallChain(pack, ["pack.part-a", "pack.part-b"], plan);
    expect(chain.mainId).toBe("acme.bundle");
    expect(chain.steps).toEqual([
      { listingId: "slythixx.melonloader", kind: "overlay", version: null, enable: true },
      {
        listingId: "acme.bundle",
        kind: "pack",
        version: null,
        enable: false,
        partIds: ["pack.part-a", "pack.part-b"],
      },
    ]);
    expect(chain.enableIds).toEqual([{ id: "shared.core", kind: "mod" }]);
    expect(chainNeedsDefenderHeadsUp(chain)).toBe(true);
    expect(chainExtraItems(chain, all).map((item) => item.id)).toEqual(["slythixx.melonloader"]);

    // A pack with only plain mod dependencies does NOT trigger the tool/overlay Defender prompt.
    const modOnlyChain = buildPackInstallChain(pack, ["pack.part-a"], {
      toInstall: [coreDep],
      toEnable: [],
      missingFromCatalogue: [],
      onlyInPacks: [],
    });
    expect(chainNeedsDefenderHeadsUp(modOnlyChain)).toBe(false);
    expect(chainExtraItems(modOnlyChain, all)).toEqual([]);
  });
});

describe("buildEnableChain", () => {
  it("switches the main listing on last", () => {
    const chain = buildEnableChain(bev, { toInstall: [], toEnable: [reshade], missingFromCatalogue: [], onlyInPacks: [] });
    expect(chain.steps).toEqual([]);
    expect(chain.enableIds.map((item) => item.id)).toEqual(["reshade", "bev"]);
  });
});

describe("describeExceptionFolders", () => {
  const overlay = { title: "ReShade", kind: "overlay" } as const;
  const tool = { title: "Helper", kind: "tool" } as const;

  it("names the game folder only when an overlay is among them", () => {
    expect(describeExceptionFolders([tool])).toBe(
      "Redline’s own folder for Helper, where it is downloaded and unpacked, out of Defender’s scans.",
    );
    const text = describeExceptionFolders([overlay, tool]);
    expect(text).toContain("Redline’s own folders for ReShade, Helper");
    expect(text).toContain("your whole game folder");
  });
});

describe("chain helpers", () => {
  it("asks the Defender question for any tool or overlay, and names each with its creator", () => {
    const chain = buildInstallChain(bev, null, { toInstall: [reshade], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] });
    expect(chainNeedsDefenderHeadsUp(chain)).toBe(true);
    expect(chainExtraItems(chain, [reshade, bev]).map((item) => `${item.title}/${item.creator}`)).toEqual([
      "ReShade/Crow",
      "Bird's Eye View/Crow",
    ]);
    const plain = buildInstallChain(helper, null, { toInstall: [], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] });
    expect(chainNeedsDefenderHeadsUp(plain)).toBe(false);
  });

  it("reports whether a plan has work", () => {
    expect(planHasWork({ toInstall: [], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] })).toBe(false);
    expect(planHasWork({ toInstall: [], toEnable: [helper], missingFromCatalogue: [], onlyInPacks: [] })).toBe(true);
  });

  it("skips the Defender heads-up for already-installed add-ons and hidden packOnly OpenRH parts when OpenRH is installed", () => {
    const openrh = listing("openrh", "overlay", "OpenRH");
    const revivePart: CatalogueListing = {
      ...listing("revive.openrh", "overlay", "05 Revive: Reborn (OpenRH part)"),
      packOnly: true,
    };
    const tool = listing("crow.tool", "tool", "Crow Tool");
    const all = [openrh, revivePart, reshade, tool, helper];

    const emptySnap: InstalledModsSnapshot = {
      mods: [],
      tools: [],
      overlays: [],
      gameRunning: false,
      profileError: null,
      duplicateIds: [],
      installedPacks: [],
    };

    // Fresh OpenRH install (with hidden packOnly part riding along): shows one popup naming OpenRH.
    const firstOpenRhChain = buildInstallChain(
      helper,
      null,
      { toInstall: [], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] },
      { toInstall: [openrh, revivePart], toEnable: [], missingFromCatalogue: [], onlyInPacks: [] },
    );
    expect(chainNeedsDefenderHeadsUp(firstOpenRhChain, { listings: all, snapshot: emptySnap })).toBe(
      true,
    );
    expect(chainExtraItems(firstOpenRhChain, all, emptySnap).map((item) => item.id)).toEqual([
      "openrh",
    ]);

    // Once OpenRH is installed on disk, updating OpenRH OR installing/updating a packOnly part skips the popup.
    const withOpenRhInstalled: InstalledModsSnapshot = {
      ...emptySnap,
      overlays: [
        {
          id: "openrh",
          version: "0.4.0",
          sha256: "a".repeat(64),
          sizeBytes: 100,
          enabled: true,
          scanned: true,
          excludedDefender: false,
          installedAt: "2026-12-30T00:00:00Z",
          fileCount: 10,
        },
      ],
    };
    const openRhUpdateChain = buildInstallChain(openrh, "0.4.1", {
      toInstall: [],
      toEnable: [],
      missingFromCatalogue: [],
      onlyInPacks: [],
    });
    expect(
      chainNeedsDefenderHeadsUp(openRhUpdateChain, {
        listings: all,
        snapshot: withOpenRhInstalled,
      }),
    ).toBe(false);

    const hiddenPartChain = buildExtrasChain(helper, {
      toInstall: [revivePart],
      toEnable: [],
      missingFromCatalogue: [],
      onlyInPacks: [],
    });
    expect(
      chainNeedsDefenderHeadsUp(hiddenPartChain, {
        listings: all,
        snapshot: withOpenRhInstalled,
      }),
    ).toBe(false);

    // Updating an already-installed tool also skips the popup, while a brand-new tool still asks.
    const freshToolChain = buildInstallChain(tool, "1.0.0", {
      toInstall: [],
      toEnable: [],
      missingFromCatalogue: [],
      onlyInPacks: [],
    });
    expect(
      chainNeedsDefenderHeadsUp(freshToolChain, { listings: all, snapshot: withOpenRhInstalled }),
    ).toBe(true);
    const withToolInstalled: InstalledModsSnapshot = {
      ...withOpenRhInstalled,
      tools: [
        {
          id: "crow.tool",
          version: "1.0.0",
          sizeBytes: 50,
          startFile: "tool.exe",
          scanned: false,
          excludedDefender: false,
          installedAt: "2026-12-30T00:00:00Z",
        },
      ],
    };
    expect(
      chainNeedsDefenderHeadsUp(freshToolChain, { listings: all, snapshot: withToolInstalled }),
    ).toBe(false);
  });
});

describe("mergeInstalledItems", () => {
  const snapshot: InstalledModsSnapshot = {
    mods: [],
    gameRunning: false,
    profileError: null,
    duplicateIds: [],
    installedPacks: [],
    tools: [
      {
        id: "t1",
        version: "1.0.0",
        sizeBytes: 10,
        startFile: "t.exe",
        scanned: true,
        excludedDefender: false,
        installedAt: "2026-12-15T00:00:00Z",
      },
    ],
    overlays: [
      {
        id: "reshade",
        version: "6.9.0",
        sha256: "b".repeat(64),
        sizeBytes: 20,
        enabled: false,
        scanned: false,
        excludedDefender: true,
        installedAt: "2026-12-15T00:00:00Z",
        fileCount: 3,
      },
    ],
  };

  it("lists tools as always on and overlays with their own switch", () => {
    const merged = mergeInstalledItems(snapshot, [reshade, listing("t1", "tool", "Tool One")]);
    expect(merged.map((item) => [item.id, item.enabled, item.displayName, item.slot])).toEqual([
      ["t1", true, "Tool One", "tool"],
      ["reshade", false, "ReShade", "overlay"],
    ]);
    const lookup = presenceFrom(new Map(merged.map((item) => [item.id, item] as const)));
    expect(lookup("reshade")).toEqual({ installed: true, enabled: false });
    expect(lookup("nope")).toEqual({ installed: false, enabled: false });
  });

  it("carries an overlay's ZIP hash on its item, for the update check", () => {
    const merged = mergeInstalledItems(snapshot, [reshade]);
    expect(merged.find((item) => item.id === "reshade")?.sha256).toBe("b".repeat(64));
  });

  it("is empty before the first snapshot", () => {
    expect(mergeInstalledItems(null, [])).toEqual([]);
  });
});

describe("mergeInstalledItems recognises a mod only by its file hash", () => {
  const knownHash = "a".repeat(64);
  const listed: CatalogueListing = {
    ...listing("ztmy.skin", "mod", "Correa Skin"),
    versions: [
      {
        version: "1.2.1",
        gameBuild: 27174492,
        date: "2026-12-01",
        notes: "",
        bundleSha256: knownHash,
        sizeBytes: 1,
        fileUrl: "https://files.wotwmods.download/x",
        fallbackUrl: null,
        pulled: null,
        notWorkingOn: [],
      },
    ],
  };
  const onDisk = (overrides: Partial<InstalledModInfo>): InstalledModInfo => ({
    id: "ztmy.skin",
    displayName: "Correa Skin",
    version: "1.2.1",
    author: "Ztmy",
    slot: "tripod",
    enabled: true,
    scanned: false,
    sizeBytes: 10,
    isFolder: false,
    sha256: knownHash,
    hashPending: false,
    ...overrides,
  });
  const snapshot = (mods: InstalledModInfo[]): InstalledModsSnapshot => ({
    mods,
    tools: [],
    overlays: [],
    gameRunning: false,
    profileError: null,
    duplicateIds: [],
    installedPacks: [],
  });

  it("links a matching file and leaves an edited copy with the same id unknown", () => {
    const faked = onDisk({ id: "ztmy.skin", sha256: "b".repeat(64) });
    const items = mergeInstalledItems(snapshot([faked]), [listed]);
    expect(items[0].listingId).toBeNull();
    // Not in the lookup the catalogue pages use: the listing is not installed.
    expect(linkedItemsById(items).has("ztmy.skin")).toBe(false);

    const real = mergeInstalledItems(snapshot([onDisk({})]), [listed]);
    expect(real[0].listingId).toBe("ztmy.skin");
    expect(linkedItemsById(real).get("ztmy.skin")?.enabled).toBe(true);
  });

  it("calls nothing unknown while the first catalogue is still loading", () => {
    const loading = mergeInstalledItems(snapshot([onDisk({})]), [], { catalogueLoading: true });
    expect(loading[0].hashPending).toBe(true);
    expect(loading[0].listingId).toBeNull();
    // Without a catalogue at all (offline, nothing cached) it is unknown, as is a file that
    // matches nothing.
    const offline = mergeInstalledItems(snapshot([onDisk({})]), []);
    expect(offline[0].hashPending).toBe(false);
    expect(offline[0].listingId).toBeNull();
  });

  it("keeps Redline's own record for a tool or overlay, linked by id", () => {
    const withTool: InstalledModsSnapshot = {
      ...snapshot([]),
      tools: [
        {
          id: "t1",
          version: "1.0.0",
          sizeBytes: 1,
          startFile: null,
          scanned: false,
          excludedDefender: false,
          installedAt: "2026-12-15T00:00:00Z",
        },
      ],
    };
    const items = mergeInstalledItems(withTool, []);
    expect(items[0].listingId).toBe("t1");
    expect(linkedItemsById(items).has("t1")).toBe(true);
  });
});
