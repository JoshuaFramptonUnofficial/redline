import { describe, expect, it, vi } from "vitest";
import { createMockBridge, createMockDeepLinkHub } from "./mockBridge";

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

  it("installs, toggles, removes mods and remembers Defender preference in memory", async () => {
    const base = samplePayload();
    const payload = {
      ...base,
      listings: [
        {
          ...base.listings[0],
          versions: [
            {
              version: "1.0.0",
              gameBuild: 27174492,
              date: "2026-12-01",
              notes: "Initial.",
              bundleSha256: "a".repeat(64),
              sizeBytes: 1024,
              fileUrl:
                "https://files.wotwmods.download/mods/example-core/1.0.0/example-core-1.0.0.wotwmod",
              fallbackUrl: null,
              pulled: null,
              notWorkingOn: [],
            },
          ],
        },
      ],
    };

    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));
    const stages: string[] = [];
    const stop = bridge.mods.onInstallProgress((event) => stages.push(event.stage));

    expect(await bridge.mods.defenderPreference()).toEqual({ prompted: false, enabled: true });
    expect(await bridge.mods.setDefenderPreference(true)).toEqual({ prompted: true, enabled: true });

    const installed = await bridge.mods.install("example-core", "1.0.0", true);
    stop();
    expect(installed.outcome).toBe("installed");
    expect(stages).toEqual(["downloading", "verifying", "scanning", "installing"]);
    if (installed.outcome === "installed") {
      expect(installed.scanned).toBe(true);
      expect(installed.snapshot.mods).toHaveLength(1);
      // Fresh installs stay switched off (F3).
      expect(installed.snapshot.mods[0].enabled).toBe(false);
    }

    const enabled = await bridge.mods.setEnabled("example-core", true);
    expect(enabled.outcome).toBe("ok");
    if (enabled.outcome === "ok") {
      expect(enabled.snapshot.mods[0].enabled).toBe(true);
    }

    const removed = await bridge.mods.remove("example-core");
    expect(removed.outcome).toBe("ok");
    if (removed.outcome === "ok") {
      expect(removed.snapshot.mods).toHaveLength(0);
    }
  });

  it("installs packs, batch toggles/removes parts, and persists update preferences in memory", async () => {
    const base = samplePayload();
    const version = (id: string) => ({
      version: "1.0.0",
      gameBuild: 27174492,
      date: "2026-12-01",
      notes: "Initial.",
      bundleSha256: "a".repeat(64),
      sizeBytes: 1024,
      fileUrl: `https://files.wotwmods.download/mods/${id}/1.0.0/${id}-1.0.0.wotwmod`,
      fallbackUrl: null,
      pulled: null,
      notWorkingOn: [],
    });
    const payload = {
      ...base,
      listings: [
        { ...base.listings[0], id: "part-req", title: "Required Part", versions: [version("part-req")] },
        { ...base.listings[0], id: "part-opt", title: "Optional Part", versions: [version("part-opt")] },
        {
          ...base.listings[0],
          id: "sample-pack",
          kind: "pack",
          title: "Sample Pack",
          parts: [
            { modId: "part-req", required: true },
            { modId: "part-opt", required: false },
          ],
          versions: [version("sample-pack")],
        },
      ],
    };

    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));

    const bad = await bridge.mods.installPack("sample-pack", ["part-opt"]);
    expect(bad.outcome).toBe("failed");

    const ok = await bridge.mods.installPack("sample-pack", ["part-req", "part-opt"], true);
    expect(ok.outcome).toBe("installed");
    if (ok.outcome === "installed") {
      expect(ok.snapshot.mods.map((m) => m.id).sort()).toEqual(["part-opt", "part-req"]);
    }

    const onAll = await bridge.mods.setManyEnabled(["part-req", "part-opt"], true);
    expect(onAll.outcome).toBe("ok");
    if (onAll.outcome === "ok") {
      expect(onAll.snapshot.mods.every((m) => m.enabled)).toBe(true);
    }

    const removedAll = await bridge.mods.removeMany(["part-req", "part-opt"]);
    expect(removedAll.outcome).toBe("ok");
    if (removedAll.outcome === "ok") {
      expect(removedAll.snapshot.mods).toHaveLength(0);
    }

    expect(await bridge.mods.updatePreferences()).toEqual({
      autoUpdateEnabled: false,
      perModOverrides: {},
      saveVersionWarning: false,
    });
    const savedPrefs = await bridge.mods.setUpdatePreferences({
      autoUpdateEnabled: true,
      perModOverrides: { "part-req": false },
      saveVersionWarning: true,
    });
    expect(savedPrefs).toEqual({
      autoUpdateEnabled: true,
      perModOverrides: { "part-req": false },
      saveVersionWarning: true,
    });
  });

  it("refuses a pack-only part on its own, installs it through its pack, remembers the pack and the hash", async () => {
    const base = samplePayload();
    const version = (id: string, sha: string) => ({
      version: "1.0.0",
      gameBuild: 27174492,
      date: "2026-12-01",
      notes: "Initial.",
      bundleSha256: sha,
      sizeBytes: 5 * 1024 * 1024 * 1024,
      fileUrl: `https://files.wotwmods.download/mods/${id}/1.0.0/${id}-1.0.0.wotwmod`,
      fallbackUrl: null,
      pulled: null,
      notWorkingOn: [],
    });
    const payload = {
      ...base,
      listings: [
        {
          ...base.listings[0],
          id: "pack-part",
          title: "Pack Part",
          packOnly: true,
          versions: [version("pack-part", "B".repeat(64))],
        },
        {
          ...base.listings[0],
          id: "the-pack",
          kind: "pack",
          title: "The Pack",
          parts: [{ modId: "pack-part", required: true }],
          versions: [version("the-pack", "c".repeat(64))],
        },
      ],
    };
    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));

    const alone = await bridge.mods.install("pack-part");
    expect(alone.outcome).toBe("failed");
    expect((await bridge.mods.list()).mods).toEqual([]);

    const viaPack = await bridge.mods.installPack("the-pack", ["pack-part"]);
    expect(viaPack.outcome).toBe("installed");
    const afterInstall = await bridge.mods.list();
    // The mock knows the file at once, as Rust does for a file it installed itself: the lower-case
    // hash of the file it verified, and nothing waiting.
    expect(afterInstall.mods[0]).toMatchObject({
      id: "pack-part",
      sha256: "b".repeat(64),
      hashPending: false,
      sizeBytes: 5 * 1024 * 1024 * 1024,
    });
    expect(afterInstall.installedPacks).toEqual(["the-pack"]);

    // Removing the last part forgets the pack.
    await bridge.mods.remove("pack-part");
    expect((await bridge.mods.list()).installedPacks).toEqual([]);
    expect(typeof bridge.mods.onModsHashed(() => {})).toBe("function");
  });

  it("supports reports board, draft attachments, scrubbed log, me-too, flag, and support in memory", async () => {
    const bridge = createMockBridge(async () => ({ payload: samplePayload(), signature: "ed25519:abc" }));

    expect(await bridge.reports.counts()).toEqual({});
    expect((await bridge.reports.list()).items).toEqual([]);

    // Pick screenshots up to limit (4), plus 1 clip, and verify rejection above limit.
    for (let i = 0; i < 4; i += 1) {
      const picked = await bridge.reports.pickAttachments("image");
      expect(picked.rejectedReason).toBeNull();
      expect(picked.attachments).toHaveLength(i + 1);
    }
    const fifthImg = await bridge.reports.pickAttachments("image");
    expect(fifthImg.rejectedReason).toContain("4");
    expect(fifthImg.attachments).toHaveLength(4);

    const clip = await bridge.reports.pickAttachments("clip");
    expect(clip.rejectedReason).toBeNull();
    expect(clip.attachments).toHaveLength(5);

    const secondClip = await bridge.reports.pickAttachments("clip");
    expect(secondClip.rejectedReason).toContain("1");

    const afterRemove = await bridge.reports.removeDraftAttachment(clip.attachments[0].id);
    expect(afterRemove).toHaveLength(4);

    const log = await bridge.reports.prepareRecentLog();
    expect(log.available).toBe(true);
    expect(log.fileName).toBe("Player.log");
    expect(log.previewText).toContain("<user>");

    const launcherLog = await bridge.reports.prepareLauncherLog();
    expect(launcherLog.available).toBe(true);
    expect(launcherLog.fileName).toBe("redline.log");
    expect(launcherLog.previewText).toContain("action=startup");
    expect(await bridge.reports.launcherVersion()).toBe("0.1.0");

    // Submit a bug report with remaining draft attachments.
    const submitted = await bridge.reports.submit({
      subject: "mod",
      modId: "legacy05.module3-active-26369083",
      version: "2.2.1",
      gameBuild: 27174492,
      title: "Tripod horn cuts out after reload",
      description: "Reloading a saved game silences the tripod horn sound completely.",
      steps: "1. Save game\n2. Reload save",
      reporterDiscord: null,
      notWorkingOnBuild: false,
      attachmentIds: afterRemove.map((a) => a.id),
      attachLog: true,
      attachLauncherLog: false,
    });
    expect(submitted.outcome).toBe("submitted");
    if (submitted.outcome !== "submitted") return;

    // Submit a Redline (launcher) report and confirm counts() leaves it out while list/similar find it.
    const redlineSubmitted = await bridge.reports.submit({
      subject: "launcher",
      modId: null,
      launcherVersion: "0.1.0",
      version: null,
      gameBuild: null,
      title: "Redline window flickers on startup",
      description: "Opening Redline flashes white before the dark window appears.",
      steps: "1. Start Redline",
      reporterDiscord: null,
      notWorkingOnBuild: false,
      attachmentIds: [],
      attachLog: false,
      attachLauncherLog: true,
    });
    expect(redlineSubmitted.outcome).toBe("submitted");
    if (redlineSubmitted.outcome !== "submitted") return;

    // Counts (leaves Redline reports out), list, similar, attachment preview & save.
    expect(await bridge.reports.counts()).toEqual({ "legacy05.module3-active-26369083": 1 });
    const listed = await bridge.reports.list({ modId: "legacy05.module3-active-26369083" });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0].attachments).toHaveLength(4);

    const listedRedline = await bridge.reports.list({ subject: "launcher" });
    expect(listedRedline.items).toHaveLength(1);
    expect(listedRedline.items[0].id).toBe(redlineSubmitted.id);
    expect(listedRedline.items[0].subject).toBe("launcher");
    expect(listedRedline.items[0].modId).toBeNull();
    expect(listedRedline.items[0].launcherVersion).toBe("0.1.0");

    const firstImgAtt = listed.items[0].attachments.find((att) => att.kind === "image");
    expect(firstImgAtt).toBeDefined();
    if (firstImgAtt) {
      const preview = await bridge.reports.getAttachmentPreview(firstImgAtt.id);
      expect(preview?.contentType).toBe("image/png");
      expect(preview?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      const saved = await bridge.reports.saveAttachment(firstImgAtt.id);
      expect(saved.outcome).toBe("saved");
    }

    const firstClipAtt = listed.items[0].attachments.find((att) => att.kind === "clip");
    expect(firstClipAtt).toBeDefined();
    if (firstClipAtt) {
      expect(firstClipAtt.sanitized).toBe(true);
      expect(firstClipAtt.posterUrl).toBe(`/attachments/${firstClipAtt.id}/poster`);
      const poster = await bridge.reports.loadAttachmentPoster(firstClipAtt.id);
      expect(poster?.dataUrl.startsWith("data:image/png;base64,")).toBe(true);
      const clip = await bridge.reports.loadClip(firstClipAtt.id);
      expect(clip?.mimeType).toBe("video/mp4");
      expect(clip?.bytes.byteLength).toBeGreaterThan(8);
    }

    const similar = await bridge.reports.findSimilar(
      { subject: "mod", modId: "legacy05.module3-active-26369083" },
      "tripod horn",
    );
    expect(similar).toHaveLength(1);
    expect(similar[0].id).toBe(submitted.id);

    const similarRedline = await bridge.reports.findSimilar(
      { subject: "launcher" },
      "window flickers",
    );
    expect(similarRedline).toHaveLength(1);
    expect(similarRedline[0].id).toBe(redlineSubmitted.id);

    // Me too (once counted, second click reports alreadyCounted).
    const firstMeToo = await bridge.reports.meToo(submitted.id);
    expect(firstMeToo).toEqual({ reportId: submitted.id, meTooCount: 1, alreadyCounted: false });
    const secondMeToo = await bridge.reports.meToo(submitted.id);
    expect(secondMeToo).toEqual({ reportId: submitted.id, meTooCount: 1, alreadyCounted: true });

    // Flag and My Reports snapshot.
    expect(await bridge.reports.flag(submitted.id, "Duplicate report")).toEqual({
      outcome: "flagged",
    });

    const myReports = await bridge.reports.myReports();
    expect(myReports.reports.map((r) => r.id)).toEqual([redlineSubmitted.id, submitted.id]);
    expect(myReports.meTooIds).toEqual([submitted.id]);
    expect(myReports.flaggedIds).toEqual([submitted.id]);
    expect(myReports.offline).toBe(false);

    // Support submission & validation.
    const badSupport = await bridge.support.submit({
      topic: "install",
      description: "too short",
      contact: null,
    });
    expect(badSupport.outcome).toBe("failed");

    const okSupport = await bridge.support.submit({
      topic: "install",
      description: "Redline says the mod archive failed to install cleanly.",
      contact: "player_discord",
    });
    expect(okSupport.outcome).toBe("submitted");
    expect(await bridge.support.listQueued()).toEqual([]);
  });
});

describe("createMockBridge tools, overlays, settings and cache", () => {
  function version(extra: Record<string, unknown> = {}) {
    return {
      version: "1.0.0",
      gameBuild: 27174492,
      date: "2026-12-01",
      notes: "",
      bundleSha256: "a".repeat(64),
      sizeBytes: 2048,
      fileUrl: "https://files.wotwmods.download/x.zip",
      fallbackUrl: null,
      pulled: null,
      notWorkingOn: [],
      ...extra,
    };
  }

  function listing(id: string, kind: string, extra: Record<string, unknown> = {}) {
    return {
      id,
      kind,
      category: "script",
      title: id,
      creator: "A. Creator",
      description: "",
      coOwners: [],
      screenshots: [],
      parts: [],
      addons: [],
      donationLink: null,
      brokenForBuilds: [],
      versions: [version(extra)],
    };
  }

  function bridgeWithExtras() {
    const payload = {
      schemaVersion: 1,
      generatedAt: "2026-12-13T12:00:00Z",
      number: 1,
      status: [],
      news: [],
      builds: [],
      listings: [listing("a-tool", "tool", { startFile: "run.exe" }), listing("an-overlay", "overlay")],
    };
    return createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));
  }

  it("installs a tool and an overlay into their own lists and switches the overlay", async () => {
    const bridge = bridgeWithExtras();
    const tool = await bridge.mods.installTool("a-tool", null, "scan");
    expect(tool.outcome).toBe("installed");
    const overlay = await bridge.mods.installOverlay("an-overlay", null, "exception", false);
    expect(overlay.outcome).toBe("installed");

    const snapshot = await bridge.mods.list();
    expect(snapshot.tools.map((item) => [item.id, item.startFile, item.scanned])).toEqual([
      ["a-tool", "run.exe", true],
    ]);
    expect(snapshot.overlays.map((item) => [item.id, item.enabled, item.excludedDefender])).toEqual([
      ["an-overlay", false, true],
    ]);

    const switched = await bridge.mods.setOverlayEnabled("an-overlay", true);
    expect(switched.outcome).toBe("ok");
    expect((await bridge.mods.list()).overlays[0].enabled).toBe(true);

    await bridge.mods.removeOverlay("an-overlay");
    await bridge.mods.removeTool("a-tool");
    const empty = await bridge.mods.list();
    expect([empty.tools, empty.overlays]).toEqual([[], []]);

    // Installing without scan leaves both scanned and excludedDefender false, and folder computation is pure.
    const unscannedTool = await bridge.mods.installTool("a-tool", null, "withoutScan");
    expect(unscannedTool.outcome).toBe("installed");
    const afterWithoutScan = await bridge.mods.list();
    expect(afterWithoutScan.tools[0]).toMatchObject({
      id: "a-tool",
      scanned: false,
      excludedDefender: false,
    });
    expect(
      await bridge.mods.getDefenderExceptionFolders([
        { kind: "overlay", id: "an-overlay" },
        { kind: "tool", id: "a-tool" },
      ]),
    ).toEqual([
      "C:\\Games\\The War of the Worlds Red Horizon",
      "C:\\Users\\Player\\AppData\\Local\\Redline\\Overlays\\an-overlay",
      "C:\\Users\\Player\\AppData\\Local\\Redline\\Tools\\a-tool",
    ]);
  });

  it("records the ZIP hash of an installed overlay and a fingerprint, not a ZIP hash, for a linked one", async () => {
    const payload = {
      schemaVersion: 1,
      generatedAt: "2026-12-13T12:00:00Z",
      number: 1,
      status: [],
      news: [],
      builds: [],
      listings: [
        listing("an-overlay", "overlay", { bundleSha256: "c".repeat(64) }),
        listing("with-signature", "overlay", { signaturePaths: ["version.dll"] }),
      ],
    };
    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));
    await bridge.mods.installOverlay("an-overlay", null, "scan", false);
    await bridge.mods.adoptDetectedOverlay("with-signature");
    const overlays = (await bridge.mods.list()).overlays;
    expect(overlays.find((item) => item.id === "an-overlay")?.sha256).toBe("c".repeat(64));
    const linked = overlays.find((item) => item.id === "with-signature");
    expect(linked?.version).toBe("unknown");
    expect(linked?.sha256).not.toBe("c".repeat(64));
  });

  it("answers the changed-files check for an installed overlay only, and accepts the automatic flag", async () => {
    const bridge = bridgeWithExtras();
    await expect(bridge.mods.overlayModifiedFiles("an-overlay")).rejects.toBeTruthy();
    const auto = await bridge.mods.installOverlay("an-overlay", null, "scan", false, false, true);
    expect(auto.outcome).toBe("installed");
    expect(await bridge.mods.overlayModifiedFiles("an-overlay")).toEqual([]);
    const removed = await bridge.mods.removeOverlay("an-overlay");
    expect(removed).toMatchObject({ outcome: "ok", keptFiles: [] });
  });

  it("finds a signed overlay in the game folder, links it, then no longer reports it", async () => {
    const payload = {
      schemaVersion: 1,
      generatedAt: "2026-12-13T12:00:00Z",
      number: 1,
      status: [],
      news: [],
      builds: [],
      listings: [
        listing("with-signature", "overlay", { signaturePaths: ["version.dll", "melonloader/a.dll"] }),
        listing("without-signature", "overlay"),
        listing("a-tool", "tool"),
      ],
    };
    const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }));

    expect(await bridge.mods.detectGameFolderOverlays()).toEqual({
      matches: [{ listingId: "with-signature", fileCount: 2 }],
      others: [],
    });

    const unknown = await bridge.mods.adoptDetectedOverlay("without-signature");
    expect(unknown.outcome).toBe("error");

    const linked = await bridge.mods.adoptDetectedOverlay("with-signature");
    expect(linked.outcome).toBe("ok");
    const snapshot = await bridge.mods.list();
    expect(snapshot.overlays.map((item) => [item.id, item.enabled, item.version])).toEqual([
      ["with-signature", true, "unknown"],
    ]);
    expect((await bridge.mods.detectGameFolderOverlays()).matches).toEqual([]);

    // Like any overlay it can then be switched off and removed.
    expect((await bridge.mods.setOverlayEnabled("with-signature", false)).outcome).toBe("ok");
    await bridge.mods.removeOverlay("with-signature");
    expect((await bridge.mods.list()).overlays).toEqual([]);
  });

  it("finds nothing in a catalogue that has no signatures", async () => {
    const bridge = bridgeWithExtras();
    expect(await bridge.mods.detectGameFolderOverlays()).toEqual({ matches: [], others: [] });
  });

  it("refuses a listing of the wrong kind", async () => {
    const bridge = bridgeWithExtras();
    const result = await bridge.mods.installTool("an-overlay", null, "scan");
    expect(result.outcome).toBe("failed");
  });

  it("keeps settings and cleans the cache once", async () => {
    const bridge = bridgeWithExtras();
    const initial = await bridge.settings.get();
    expect(initial.autoDownloadLauncherUpdates).toBe(true);
    expect(initial.skippedUpdateVersion).toBeNull();

    const saved = await bridge.settings.set({
      startPage: "browse",
      glassEnabled: false,
      cacheAutoClean: true,
      crashReports: true,
      videoInApp: true,
      uiScale: "150",
      autoDownloadLauncherUpdates: false,
      skippedUpdateVersion: "  0.4.0  ",
    });
    expect(await bridge.settings.get()).toEqual(saved);
    expect(saved.videoInApp).toBe(true);
    expect(saved.uiScale).toBe("150");
    expect(saved.autoDownloadLauncherUpdates).toBe(false);
    expect(saved.skippedUpdateVersion).toBe("0.4.0");

    const cleared = await bridge.settings.set({
      ...saved,
      skippedUpdateVersion: "   ",
    });
    expect(cleared.skippedUpdateVersion).toBeNull();

    const before = await bridge.cache.status();
    expect(before.overThreshold).toBe(true);
    const cleaned = await bridge.cache.clean();
    expect(cleaned.outcome).toBe("cleaned");
    expect((await bridge.cache.status()).overThreshold).toBe(false);
    expect((await bridge.cache.clean()).outcome).toBe("nothingToClean");
  });

  describe("interface size", () => {
    it("starts on auto and refuses a size that is not on the list", async () => {
      const bridge = bridgeWithExtras();
      expect((await bridge.settings.get()).uiScale).toBe("auto");
      const current = await bridge.settings.get();
      await expect(
        bridge.settings.set({ ...current, uiScale: "135" as never }),
      ).rejects.toThrow(/listed interface sizes/);
      expect((await bridge.settings.get()).uiScale).toBe("auto");
    });

    it("zooms through the window bridge, keeping the factor between 0.75 and 2.5", async () => {
      const applied: number[] = [];
      const bridge = createMockBridge(async () => ({ payload: samplePayload(), signature: "x" }), {
        onUiScale: (factor) => applied.push(factor),
      });
      await bridge.window.setUiScale(1.25);
      await bridge.window.setUiScale(0.1);
      await bridge.window.setUiScale(9);
      expect(applied).toEqual([1.25, 0.75, 2.5]);
      const size = await bridge.window.size();
      expect(size.width).toBeGreaterThan(0);
      expect(typeof bridge.window.onSizeChange(() => {})).toBe("function");
    });
  });

  describe("video", () => {
    const VIDEO = { youtubeId: "dQw4w9WgXcQ", title: null, thumbnail: null };

    function bridgeWithVideo() {
      const base = samplePayload();
      const payload = {
        ...base,
        listings: [
          { ...base.listings[0], id: "has-video", video: VIDEO },
          { ...base.listings[0], id: "no-video" },
        ],
      };
      const opened: string[] = [];
      const bridge = createMockBridge(async () => ({ payload, signature: "ed25519:abc" }), {
        onVideoOpened: (id) => opened.push(id),
      });
      return { bridge, opened };
    }

    const SETTINGS_OFF = {
      startPage: "home",
      glassEnabled: true,
      cacheAutoClean: false,
      crashReports: false,
      videoInApp: false,
      uiScale: "auto",
    } as const;

    it("starts with the in-Redline player on", async () => {
      const { bridge } = bridgeWithVideo();
      expect((await bridge.settings.get()).videoInApp).toBe(true);
    });

    it("opens a listing's video by its id alone, and refuses an unknown listing or no video", async () => {
      const { bridge, opened } = bridgeWithVideo();
      await bridge.video.open("has-video");
      expect(opened).toEqual(["dQw4w9WgXcQ"]);
      await expect(bridge.video.open("no-video")).rejects.toThrow(/no video/);
      await expect(bridge.video.open("nope")).rejects.toThrow(/not in the mods list/);
      expect(opened).toHaveLength(1);
    });

    it("hands out the frame id only while the setting is on", async () => {
      const { bridge, opened } = bridgeWithVideo();
      expect(await bridge.video.embedId("has-video")).toBe("dQw4w9WgXcQ");
      await bridge.settings.set(SETTINGS_OFF);
      await expect(bridge.video.embedId("has-video")).rejects.toThrow(/turned off/);
      await bridge.settings.set({ ...SETTINGS_OFF, videoInApp: true });
      expect(await bridge.video.embedId("has-video")).toBe("dQw4w9WgXcQ");
      await expect(bridge.video.embedId("no-video")).rejects.toThrow(/no video/);
      expect(opened).toEqual([]);
    });
  });
});

describe("the wotwmods:// link on the stand-in bridge", () => {
  const load = async () => ({ payload: samplePayload(), signature: "ed25519:abc" });

  it("never delivers a link on its own", () => {
    const bridge = createMockBridge(load);
    const heard: string[] = [];
    const stop = bridge.deepLink.onOpenMod((id) => heard.push(id));
    expect(heard).toEqual([]);
    expect(typeof stop).toBe("function");
    stop();
  });

  it("delivers each link to a listener, once, and stops after the listener is removed", () => {
    const hub = createMockDeepLinkHub();
    const bridge = createMockBridge(load, { deepLink: hub });
    const heard: string[] = [];
    const stop = bridge.deepLink.onOpenMod((id) => heard.push(id));
    hub.send("example-core");
    hub.send("another.mod");
    expect(heard).toEqual(["example-core", "another.mod"]);
    stop();
    hub.send("late.mod");
    expect(heard).toEqual(["example-core", "another.mod"]);
  });

  it("holds a link that arrives before anyone listens (a cold start) and gives it over once", () => {
    const hub = createMockDeepLinkHub();
    const bridge = createMockBridge(load, { deepLink: hub });
    hub.send("example-core");
    hub.send("newest.mod");
    const first: string[] = [];
    const stopFirst = bridge.deepLink.onOpenMod((id) => first.push(id));
    expect(first).toEqual(["newest.mod"]);
    stopFirst();
    const second: string[] = [];
    bridge.deepLink.onOpenMod((id) => second.push(id));
    expect(second).toEqual([]);
  });

  it("carries only an id: the bridge offers nothing that takes a path, a token or an address", () => {
    const bridge = createMockBridge(load);
    expect(Object.keys(bridge.deepLink)).toEqual(["onOpenMod"]);
  });

  it("answers unsupported on the Windows stand-in", async () => {
    const bridge = createMockBridge(load);
    const layout = await bridge.linux.detectLayout(true);
    expect(layout.status).toBe("unsupported");
    expect(layout.gameFolder).toBeNull();
    expect((await bridge.linux.whereThingsAre()).modsFolder).toBeNull();
    await expect(bridge.linux.pickWinePrefix()).rejects.toBeTruthy();
  });

  it("finds a Steam and Proton install on the Linux stand-in", async () => {
    const bridge = createMockBridge(load, { platform: "linux" });
    const layout = await bridge.linux.detectLayout(true);
    expect(layout.status).toBe("found");
    expect(layout.source).toBe("steam");
    expect(layout.gameFolder).toContain("/steamapps/common/");
    expect(layout.prefix).toContain("/compatdata/5266200/pfx");
    expect(layout.windowsPath).toMatch(/^C:\\users\\/);
    expect(layout.launchOptions).toContain("%command%");

    const places = await bridge.linux.whereThingsAre();
    expect(places.modsFolder).toMatch(/\/Mods$/);
    expect(places.redlineConfigFolder).toContain(".config/redline");
    expect(places.redlineDataFolder).toContain(".local/share/redline");
    expect(places.launchOptions).toBe(layout.launchOptions);
  });

  it("can play each other status and the picker's answers on the Linux stand-in", async () => {
    const bridge = createMockBridge(load, {
      platform: "linux",
      linuxStatus: "neverRun",
      winePrefixPicks: [{ outcome: "cancelled" }, { outcome: "notAPrefix", folderDisplay: "/tmp" }],
    });
    const layout = await bridge.linux.detectLayout(false);
    expect(layout.status).toBe("neverRun");
    expect(layout.dataDir).toBeNull();
    expect((await bridge.linux.pickWinePrefix()).outcome).toBe("cancelled");
    expect((await bridge.linux.pickWinePrefix()).outcome).toBe("notAPrefix");
    expect((await bridge.linux.pickWinePrefix()).outcome).toBe("found");

    const noGame = createMockBridge(load, { platform: "linux", linuxStatus: "noGame" });
    expect((await noGame.linux.detectLayout(false)).gameFolder).toBeNull();
  });
});

describe("the human-check token on the stand-in bridge", () => {
  const load = async () => ({ payload: samplePayload(), signature: "ed25519:abc" });
  const queuedReport = {
    queueId: "rep-1",
    subject: "launcher" as const,
    modId: null,
    launcherVersion: "0.1.0",
    version: null,
    gameBuild: null,
    title: "Saved while offline",
    description: "Written with no connection.",
    steps: "",
    reporterDiscord: null,
    notWorkingOnBuild: false,
    attachmentCount: 0,
    hasLog: false,
    hasLauncherLog: false,
    createdAt: "2026-12-18T10:00:00Z",
    lastError: "Human verification failed.",
    needsVerification: true,
  };
  const queuedSupport = {
    queueId: "sup-1",
    topic: "download" as const,
    description: "Download stops at ninety percent.",
    contact: null,
    createdAt: "2026-12-18T10:01:00Z",
    lastError: "Human verification failed.",
    needsVerification: true,
  };

  it("passes a token through on a new report or request, and still accepts none", async () => {
    const seen: [string, string | null][] = [];
    const bridge = createMockBridge(load, {
      onTurnstileToken: (source, token) => seen.push([source, token]),
    });
    const report = {
      subject: "launcher" as const,
      modId: null,
      version: null,
      gameBuild: null,
      title: "Window will not open",
      description: "It closes straight away after the logo.",
      steps: "",
      reporterDiscord: null,
      notWorkingOnBuild: false,
      attachmentIds: [],
      attachLog: false,
      attachLauncherLog: false,
    };
    expect((await bridge.reports.submit({ ...report, turnstileToken: "tok-a" })).outcome).toBe(
      "submitted",
    );
    expect((await bridge.reports.submit(report)).outcome).toBe("submitted");
    const support = { topic: "other" as const, description: "I have a question for you.", contact: null };
    expect((await bridge.support.submit({ ...support, turnstileToken: "tok-b" })).outcome).toBe(
      "submitted",
    );
    expect((await bridge.support.submit(support)).outcome).toBe("submitted");
    expect(seen).toEqual([
      ["report", "tok-a"],
      ["report", null],
      ["support", "tok-b"],
      ["support", null],
    ]);

    const tooLong = "t".repeat(2049);
    expect((await bridge.reports.submit({ ...report, turnstileToken: tooLong })).outcome).toBe(
      "failed",
    );
    expect((await bridge.support.submit({ ...support, turnstileToken: tooLong })).outcome).toBe(
      "failed",
    );
  });

  it("sends one queued report or request with a token, and keeps the others", async () => {
    const seen: [string, string | null][] = [];
    const bridge = createMockBridge(load, {
      seedQueuedReports: [queuedReport],
      seedQueuedSupport: [queuedSupport],
      onTurnstileToken: (source, token) => seen.push([source, token]),
    });

    // A plain flush carries no token, so items that need one stay.
    const flushed = await bridge.reports.flushOutbox();
    expect(flushed.sentReports + flushed.sentSupport).toBe(0);
    expect(flushed.remainingReports).toHaveLength(1);
    expect(flushed.remainingSupport).toHaveLength(1);

    // No token, a token that is too long and an unknown item all send nothing.
    for (const token of ["", "   ", "t".repeat(2049)]) {
      const refused = await bridge.reports.sendQueued("rep-1", token);
      expect(refused.outcome).toBe("failed");
      expect(refused.message).toBeTruthy();
      expect(refused.snapshot.reports).toHaveLength(1);
    }
    expect((await bridge.reports.sendQueued("rep-nope", "tok")).outcome).toBe("failed");
    expect(seen).toEqual([]);

    const sentReport = await bridge.reports.sendQueued("rep-1", " tok-1 ");
    expect(sentReport.outcome).toBe("sent");
    expect(sentReport.message).toBeNull();
    expect(sentReport.snapshot.reports).toEqual([]);
    expect(sentReport.snapshot.support).toHaveLength(1);
    expect((await bridge.reports.myReports()).reports.map((r) => r.title)).toContain(
      "Saved while offline",
    );

    const sentSupport = await bridge.support.sendQueued("sup-1", "tok-2");
    expect(sentSupport.outcome).toBe("sent");
    expect(sentSupport.snapshot).toEqual({ reports: [], support: [] });
    expect(await bridge.support.listQueued()).toEqual([]);
    expect(seen).toEqual([
      ["queued", "tok-1"],
      ["queued", "tok-2"],
    ]);
  });
});
