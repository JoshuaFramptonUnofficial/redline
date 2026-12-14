import { describe, expect, it, vi } from "vitest";
import { createMockBridge } from "./mockBridge";

// A smallest valid catalogue: every required top-level field and one listing
// with every required field.
function samplePayload() {
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-13T12:00:00Z",
    number: 3,
    status: [],
    news: [],
    builds: [],
    listings: [
      {
        id: "example-core",
        kind: "mod",
        category: "gameplay",
        title: "Example Core",
        creator: "A. Creator",
        description: "The core mod.",
        coOwners: [],
        screenshots: [],
        parts: [],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [],
      },
    ],
  };
}

describe("createMockBridge", () => {
  it("returns the payload as a mock catalogue", async () => {
    const payload = samplePayload();
    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));
    const status = await bridge.catalogue();
    expect(status.state).toBe("mock");
    if (status.state === "mock") {
      expect(status.catalogue.listings).toEqual(payload.listings);
    }
    expect(bridge.kind).toBe("mock");
  });

  it("fails with the validator's message when the payload is not valid", async () => {
    const payload = samplePayload() as Record<string, unknown>;
    delete payload.generatedAt;
    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));
    const status = await bridge.catalogue();
    expect(status.state).toBe("failed");
    if (status.state === "failed") {
      expect(status.reason).toContain("generatedAt");
    }
  });

  it("fails when the loader rejects", async () => {
    const bridge = createMockBridge(async () => {
      throw new Error("offline");
    });
    const status = await bridge.catalogue();
    expect(status).toEqual({ state: "failed", reason: "Can't reach the mods list." });
  });

  it("calls the loader once per catalogue() call", async () => {
    const load = vi.fn(async () => ({ payload: samplePayload(), signature: "ed25519:abc" }));
    const bridge = createMockBridge(load);
    await bridge.catalogue();
    expect(load).toHaveBeenCalledTimes(1);
    await bridge.catalogue();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("walks through first-run setup and reset in memory", async () => {
    const bridge = createMockBridge(async () => ({
      payload: {
        ...samplePayload(),
        builds: [
          { build: 27170000, date: "2026-11-10", label: null },
          { build: 27174492, date: "2026-11-30", label: "current" },
        ],
      },
      signature: "ed25519:abc",
    }));

    const initial = await bridge.setup.state();
    expect(initial.termsAcceptedVersion).toBe(0);
    expect(initial.game.status).toBe("unset");
    expect(initial.knownBuilds.map((entry) => entry.build)).toEqual([27174492, 27170000]);

    const afterTerms = await bridge.setup.acceptTerms(true);
    expect(afterTerms.termsAcceptedVersion).toBe(afterTerms.termsVersion);
    expect(afterTerms.crashReports).toBe(true);

    const picked = await bridge.setup.pickGameFolder();
    expect(picked.outcome).toBe("valid");

    const ready = await bridge.setup.confirmGameFolder(null);
    expect(ready.game.status).toBe("ready");

    const reset = await bridge.setup.resetFirstRun?.();
    expect(reset?.termsAcceptedVersion).toBe(0);
    expect(reset?.game.status).toBe("unset");
  });

  it("tracks favourites and refreshes the catalogue in memory", async () => {
    const load = vi.fn(async () => ({ payload: samplePayload(), signature: "ed25519:abc" }));
    const bridge = createMockBridge(load);

    expect(await bridge.favourites.list()).toEqual([]);
    expect(await bridge.favourites.set("example-core", true)).toEqual(["example-core"]);
    expect(await bridge.favourites.set("example-core", true)).toEqual(["example-core"]);
    expect(await bridge.favourites.set("example-core", false)).toEqual([]);

    const refreshed = await bridge.refreshCatalogue();
    expect(refreshed.state).toBe("mock");
    expect(load).toHaveBeenCalledTimes(1);
  });
});
