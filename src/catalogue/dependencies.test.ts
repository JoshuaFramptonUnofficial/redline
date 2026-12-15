import { describe, expect, it } from "vitest";
import { findDependentsOf, planRequiredDependencies, type InstalledLookup } from "./dependencies";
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

  it("survives a dependency cycle", () => {
    const cyclic = [
      listing("a", [{ listingId: "b", required: true }]),
      listing("b", [{ listingId: "a", required: true }]),
    ];
    const plan = planRequiredDependencies("a", cyclic, lookupFrom({}));
    expect(plan.toInstall.map((item) => item.id)).toEqual(["b"]);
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
