import { describe, expect, it } from "vitest";
import {
  findDependentsOf,
  planRecommendedWith,
  planRequiredDependencies,
  switchOffWithDependents,
  type InstalledLookup,
} from "./dependencies";
import type { CatalogueListing, ListingKind } from "./types";

function listing(
  id: string,
  dependencies: { listingId: string; required: boolean }[] = [],
  kind: ListingKind = "overlay",
): CatalogueListing {
  return {
    id,
    kind,
    category: "script",
    title: id,
    creator: "Test",
    description: "",
    coOwners: [],
    screenshots: [],
    parts: [],
    dependencies,
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
  };
}

const catalogue = [
  listing("reshade"),
  listing("melonloader"),
  listing("bev", [{ listingId: "reshade", required: true }]),
  listing("bev-extras", [
    { listingId: "bev", required: true },
    { listingId: "melonloader", required: false },
  ]),
];

function lookupFrom(state: Record<string, boolean | undefined>): InstalledLookup {
  return (id) => ({ installed: id in state, enabled: state[id] === true });
}

describe("planRequiredDependencies", () => {
  it("lists missing dependencies before their dependents", () => {
    const plan = planRequiredDependencies("bev-extras", catalogue, lookupFrom({}));
    expect(plan.toInstall.map((item) => item.id)).toEqual(["reshade", "bev"]);
    expect(plan.toEnable).toEqual([]);
  });

  it("separates installed-but-off dependencies and skips recommended ones", () => {
    const plan = planRequiredDependencies("bev-extras", catalogue, lookupFrom({ reshade: true, bev: false }));
    expect(plan.toInstall).toEqual([]);
    expect(plan.toEnable.map((item) => item.id)).toEqual(["bev"]);
  });

  it("reports a required dependency the catalogue no longer lists", () => {
    const orphan = [listing("lonely", [{ listingId: "gone", required: true }])];
    const plan = planRequiredDependencies("lonely", orphan, lookupFrom({}));
    expect(plan.missingFromCatalogue).toEqual(["gone"]);
  });

  it("never plans to install a pack-only dependency on its own, but still switches an installed one on", () => {
    const partOfPack = { ...listing("only-in-pack", [], "mod"), packOnly: true };
    const needy = [listing("needs-it", [{ listingId: "only-in-pack", required: true }], "mod"), partOfPack];
    const missing = planRequiredDependencies("needs-it", needy, lookupFrom({}));
    expect(missing.toInstall).toEqual([]);
    expect(missing.onlyInPacks.map((item) => item.id)).toEqual(["only-in-pack"]);

    const off = planRequiredDependencies("needs-it", needy, lookupFrom({ "only-in-pack": false }));
    expect(off.onlyInPacks).toEqual([]);
    expect(off.toEnable.map((item) => item.id)).toEqual(["only-in-pack"]);
  });

  it("survives a dependency cycle", () => {
    const cyclic = [
      listing("a", [{ listingId: "b", required: true }]),
      listing("b", [{ listingId: "a", required: true }]),
    ];
    const plan = planRequiredDependencies("a", cyclic, lookupFrom({}));
    expect(plan.toInstall.map((item) => item.id)).toEqual(["b"]);
  });
});

describe("planRecommendedWith", () => {
  const list = [
    listing("openrh"),
    listing("reshade"),
    listing("extras", [{ listingId: "openrh", required: true }]),
    listing("tripod", [{ listingId: "extras", required: false }], "mod"),
    listing("pretty", [{ listingId: "reshade", required: false }], "mod"),
    listing("needs", [{ listingId: "openrh", required: true }], "mod"),
  ];
  const ids = (plan: ReturnType<typeof planRecommendedWith>) =>
    plan && [plan.toInstall.map((item) => item.id), plan.toEnable.map((item) => item.id)];
  const plan = (id: string, state: Record<string, boolean | undefined>, from = list) =>
    ids(planRecommendedWith(id, "openrh", from, lookupFrom(state)));

  it("offers the recommended listing and OpenRH before it", () => {
    expect(plan("tripod", {})).toEqual([["openrh", "extras"], []]);
  });

  it("offers only what is missing or off", () => {
    expect(plan("tripod", { openrh: true })).toEqual([["extras"], []]);
    expect(plan("tripod", { openrh: false, extras: false })).toEqual([[], ["openrh", "extras"]]);
    expect(plan("tripod", { openrh: true, extras: true })).toBeNull();
  });

  it("offers OpenRH alone when that is what is recommended", () => {
    expect(
      plan("plain", {}, [
        listing("openrh"),
        listing("plain", [{ listingId: "openrh", required: false }], "mod"),
      ]),
    ).toEqual([["openrh"], []]);
  });

  it("stays quiet about other recommendations, required ones and what can't be installed", () => {
    expect(plan("pretty", {})).toBeNull();
    expect(plan("needs", {})).toBeNull();
    expect(plan("tripod", {}, list.filter((item) => item.id !== "openrh"))).toBeNull();
    expect(plan("tripod", {}, list.filter((item) => item.id !== "extras"))).toBeNull();
  });
});

describe("findDependentsOf", () => {
  it("finds installed dependents through a chain", () => {
    const dependents = findDependentsOf("reshade", catalogue, lookupFrom({ bev: true, "bev-extras": true }));
    expect(dependents.map((item) => item.id).sort()).toEqual(["bev", "bev-extras"]);
  });

  it("ignores listings that are not installed and recommended links", () => {
    expect(findDependentsOf("melonloader", catalogue, lookupFrom({ "bev-extras": true }))).toEqual([]);
    expect(findDependentsOf("reshade", catalogue, lookupFrom({}))).toEqual([]);
  });

  it("can count only dependents that are switched on", () => {
    const state = { bev: false, "bev-extras": true };
    const all = findDependentsOf("reshade", catalogue, lookupFrom(state));
    const enabledOnly = findDependentsOf("reshade", catalogue, lookupFrom(state), { onlyEnabled: true });
    expect(all).toHaveLength(2);
    expect(enabledOnly.map((item) => item.id)).toEqual(["bev-extras"]);
  });
});

describe("switchOffWithDependents", () => {
  const dependents = findDependentsOf(
    "reshade",
    catalogue,
    lookupFrom({ reshade: true, bev: true, "bev-extras": true }),
  );

  it("switches off what needs it first, the farthest one first", async () => {
    const asked: string[] = [];
    const stuck = await switchOffWithDependents("reshade", dependents, async (id) => {
      asked.push(id);
      return true;
    });
    expect(stuck).toBeNull();
    expect(asked).toEqual(["bev-extras", "bev", "reshade"]);
  });

  it("leaves a dependency on when something that needs it can't be switched off", async () => {
    const asked: string[] = [];
    const stuck = await switchOffWithDependents("reshade", dependents, async (id) => {
      asked.push(id);
      return id !== "bev";
    });
    expect(stuck).toBe("bev");
    expect(asked).toEqual(["bev-extras", "bev"]);
  });
});
