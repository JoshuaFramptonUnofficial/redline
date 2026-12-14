import { describe, expect, it } from "vitest";
import type { BugReport, InstalledModInfo } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import {
  DISCORD_BUG_REPORTS_URL,
  GAME_BUG_REDIRECT_TEXT,
  NO_MOD_GAME_BUG_ID,
  REPORT_DESCRIPTION_MAX,
  REPORT_DISCORD_MAX,
  REPORT_STEPS_MAX,
  REPORT_TITLE_MAX,
  buildModPickerOptions,
  filterReportsForBoard,
  formatRedactionSummary,
  formatReportCardSubLabel,
  formatReportStatusLabel,
  formatRetryAfter,
  groupReportsByStatus,
  hasReportFormErrors,
  isReportScope,
  parseGameBuild,
  resolveDefaultModVersion,
  resolveModTitle,
  totalRedactions,
  validateFlagReason,
  validateReportForm,
} from "./reports-logic";

function makeListing(
  overrides: Partial<CatalogueListing> & Pick<CatalogueListing, "id" | "title">,
): CatalogueListing {
  return {
    kind: "mod",
    category: "creature",
    creator: "Tester",
    description: "Description",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
    ...overrides,
  };
}

function makeInstalled(
  overrides: Partial<InstalledModInfo> & Pick<InstalledModInfo, "id">,
): InstalledModInfo {
  return {
    displayName: overrides.id,
    version: "1.0.0",
    author: "Tester",
    slot: "creature",
    enabled: true,
    scanned: true,
    sizeBytes: 1024,
    isFolder: false,
    ...overrides,
  };
}

function makeReport(overrides: Partial<BugReport> & Pick<BugReport, "id">): BugReport {
  return {
    modId: "legacy05.module3-active-26369083",
    version: "2.2.1",
    gameBuild: 27174492,
    title: "Tripod audio cuts out on spawn",
    description: "Audio stops playing after two seconds in level 1.",
    steps: "",
    reporterDiscord: null,
    status: "open",
    knownKind: null,
    fixedInVersion: null,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: null,
    creatorReplyAt: null,
    meTooCount: 0,
    createdAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    attachments: [],
    ...overrides,
  };
}

describe("reports constants & scope helpers", () => {
  it("uses the exact F9 game-bug redirect wording and Discord URL", () => {
    expect(GAME_BUG_REDIRECT_TEXT).toBe(
      "Please report it through the game's own bug report, or in the Bug reports channel on Discord.",
    );
    expect(DISCORD_BUG_REPORTS_URL).toBe(
      "https://discord.com/channels/835184377780502529/1229198182047682682",
    );
  });

  it("validates report scope strings", () => {
    expect(isReportScope("all")).toBe(true);
    expect(isReportScope("installed")).toBe(true);
    expect(isReportScope("mod")).toBe(true);
    expect(isReportScope("other")).toBe(false);
  });
});

describe("mod resolution & picker options", () => {
  const listings: CatalogueListing[] = [
    makeListing({
      id: "mod.zeta",
      title: "Zeta Map",
      versions: [
        {
          version: "1.0.0",
          gameBuild: 27100000,
          date: "2026-11-01",
          notes: "",
          bundleSha256: "a".repeat(64),
          sizeBytes: 100,
          fileUrl: "https://files.wotwmods.download/z1.wotwmod",
          fallbackUrl: null,
          pulled: null,
          notWorkingOn: [],
        },
        {
          version: "1.2.0",
          gameBuild: 27174492,
          date: "2026-12-01",
          notes: "",
          bundleSha256: "b".repeat(64),
          sizeBytes: 100,
          fileUrl: "https://files.wotwmods.download/z2.wotwmod",
          fallbackUrl: null,
          pulled: null,
          notWorkingOn: [],
        },
      ],
    }),
    makeListing({
      id: "legacy05.module3-active-26369083",
      title: "Project 05 Revive",
      versions: [
        {
          version: "2.2.1",
          gameBuild: 27174492,
          date: "2026-12-07",
          notes: "",
          bundleSha256: "c".repeat(64),
          sizeBytes: 100,
          fileUrl: "https://files.wotwmods.download/p05.wotwmod",
          fallbackUrl: null,
          pulled: null,
          notWorkingOn: [],
        },
      ],
    }),
  ];

  const installed: InstalledModInfo[] = [
    makeInstalled({
      id: "legacy05.module3-active-26369083",
      displayName: "Local 05 Name",
      version: "2.1.0",
    }),
    makeInstalled({
      id: "local.only",
      displayName: "Local Only Mod",
      version: "0.9.0",
    }),
  ];

  it("resolves mod title from catalogue, then installed displayName, then raw ID", () => {
    expect(resolveModTitle("legacy05.module3-active-26369083", listings, installed)).toBe(
      "Project 05 Revive",
    );
    expect(resolveModTitle("local.only", listings, installed)).toBe("Local Only Mod");
    expect(resolveModTitle("unknown.mod", listings, installed)).toBe("unknown.mod");
  });

  it("prefers installed version and falls back to newest catalogue version", () => {
    expect(
      resolveDefaultModVersion("legacy05.module3-active-26369083", listings, installed),
    ).toBe("2.1.0");
    expect(resolveDefaultModVersion("mod.zeta", listings, installed)).toBe("1.2.0");
    expect(resolveDefaultModVersion("unknown.mod", listings, installed)).toBeNull();
  });

  it("lists installed mods first, then remaining catalogue mods, then game bug", () => {
    const options = buildModPickerOptions(listings, installed);
    expect(options).toEqual([
      {
        id: "local.only",
        label: "Local Only Mod (Installed)",
        kind: "installed",
      },
      {
        id: "legacy05.module3-active-26369083",
        label: "Project 05 Revive (Installed)",
        kind: "installed",
      },
      {
        id: "mod.zeta",
        label: "Zeta Map",
        kind: "catalogue",
      },
      {
        id: NO_MOD_GAME_BUG_ID,
        label: "No mod (game bug)",
        kind: "game_bug",
      },
    ]);
  });
});

describe("board filtering, grouping, and status formatting", () => {
  const reports: BugReport[] = [
    makeReport({ id: "r1", modId: "mod.a", status: "open" }),
    makeReport({
      id: "r2",
      modId: "mod.b",
      status: "known",
      knownKind: "accepted",
    }),
    makeReport({
      id: "r3",
      modId: "mod.a",
      status: "known",
      knownKind: "wont_fix",
    }),
    makeReport({
      id: "r4",
      modId: "mod.b",
      status: "fixed",
      fixedInVersion: "2.3.0",
    }),
    makeReport({
      id: "r5",
      modId: "mod.a",
      status: "open",
      isGameBug: true,
    }),
  ];

  it("hides game bugs unless showGameBugs is enabled", () => {
    const hidden = filterReportsForBoard(reports, {
      scope: "all",
      selectedModId: null,
      installedModIds: [],
      showGameBugs: false,
    });
    expect(hidden.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4"]);

    const shown = filterReportsForBoard(reports, {
      scope: "all",
      selectedModId: null,
      installedModIds: [],
      showGameBugs: true,
    });
    expect(shown.map((r) => r.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);
  });

  it("filters by installed mods and single mod scopes", () => {
    const installedOnly = filterReportsForBoard(reports, {
      scope: "installed",
      selectedModId: null,
      installedModIds: ["mod.b"],
      showGameBugs: false,
    });
    expect(installedOnly.map((r) => r.id)).toEqual(["r2", "r4"]);

    const singleMod = filterReportsForBoard(reports, {
      scope: "mod",
      selectedModId: "mod.a",
      installedModIds: [],
      showGameBugs: false,
    });
    expect(singleMod.map((r) => r.id)).toEqual(["r1", "r3"]);
  });

  it("groups reports into open, known, and fixed preserving order", () => {
    const grouped = groupReportsByStatus(reports);
    expect(grouped.open.map((r) => r.id)).toEqual(["r1", "r5"]);
    expect(grouped.known.map((r) => r.id)).toEqual(["r2", "r3"]);
    expect(grouped.fixed.map((r) => r.id)).toEqual(["r4"]);
  });

  it("formats status labels and card sub-labels accurately", () => {
    expect(
      formatReportStatusLabel({ status: "open", knownKind: null, fixedInVersion: null }),
    ).toBe("Open");
    expect(
      formatReportStatusLabel({
        status: "known",
        knownKind: "accepted",
        fixedInVersion: null,
      }),
    ).toBe("Accepted");
    expect(
      formatReportStatusLabel({
        status: "known",
        knownKind: "wont_fix",
        fixedInVersion: null,
      }),
    ).toBe("Won't fix");
    expect(
      formatReportStatusLabel({
        status: "known",
        knownKind: null,
        fixedInVersion: null,
      }),
    ).toBe("Known");
    expect(
      formatReportStatusLabel({
        status: "fixed",
        knownKind: null,
        fixedInVersion: "2.3.0",
      }),
    ).toBe("Fixed in 2.3.0");
    expect(
      formatReportStatusLabel({
        status: "fixed",
        knownKind: null,
        fixedInVersion: null,
      }),
    ).toBe("Fixed");

    expect(
      formatReportCardSubLabel({ status: "open", knownKind: null, fixedInVersion: null }),
    ).toBeNull();
    expect(
      formatReportCardSubLabel({
        status: "known",
        knownKind: "accepted",
        fixedInVersion: null,
      }),
    ).toBe("Accepted");
    expect(
      formatReportCardSubLabel({
        status: "known",
        knownKind: "wont_fix",
        fixedInVersion: null,
      }),
    ).toBe("Won't fix");
    expect(
      formatReportCardSubLabel({
        status: "fixed",
        knownKind: null,
        fixedInVersion: "2.3.0",
      }),
    ).toBe("Fixed in 2.3.0");
    expect(
      formatReportCardSubLabel({
        status: "fixed",
        knownKind: null,
        fixedInVersion: "",
      }),
    ).toBeNull();
  });
});

describe("form validation, redaction summaries, and retry formatting", () => {
  it("parses positive integer game builds only", () => {
    expect(parseGameBuild("27174492")).toBe(27174492);
    expect(parseGameBuild("  42 ")).toBe(42);
    expect(parseGameBuild("0")).toBeNull();
    expect(parseGameBuild("-5")).toBeNull();
    expect(parseGameBuild("12.34")).toBeNull();
    expect(parseGameBuild("abc")).toBeNull();
    expect(parseGameBuild("")).toBeNull();
  });

  it("accepts a valid report draft", () => {
    const errors = validateReportForm({
      modId: "legacy05.module3-active-26369083",
      gameBuildInput: "27174492",
      title: "Tripod leg clips through hill",
      description: "On spawn, the left leg clips beneath the terrain mesh.",
      steps: "1. Spawn tripod on slope.",
      reporterDiscord: "player_one",
    });
    expect(hasReportFormErrors(errors)).toBe(false);
  });

  it("rejects missing mod, game-bug sentinel, bad build, and out-of-range fields", () => {
    const errors = validateReportForm({
      modId: NO_MOD_GAME_BUG_ID,
      gameBuildInput: "not-a-build",
      title: "Bug",
      description: "Too short",
      steps: "x".repeat(REPORT_STEPS_MAX + 1),
      reporterDiscord: "d".repeat(REPORT_DISCORD_MAX + 1),
    });

    expect(hasReportFormErrors(errors)).toBe(true);
    expect(errors.modId).toBeDefined();
    expect(errors.gameBuild).toBeDefined();
    expect(errors.title).toBeDefined();
    expect(errors.description).toBeDefined();
    expect(errors.steps).toBeDefined();
    expect(errors.reporterDiscord).toBeDefined();
  });

  it("rejects overly long title and description", () => {
    const errors = validateReportForm({
      modId: "mod.a",
      gameBuildInput: "27174492",
      title: "t".repeat(REPORT_TITLE_MAX + 1),
      description: "d".repeat(REPORT_DESCRIPTION_MAX + 1),
      steps: "",
      reporterDiscord: "",
    });
    expect(errors.title).toBeDefined();
    expect(errors.description).toBeDefined();
  });

  it("validates flag reasons", () => {
    expect(validateFlagReason("   ")).not.toBeNull();
    expect(validateFlagReason("Spam link posted here")).toBeNull();
    expect(validateFlagReason("x".repeat(501))).not.toBeNull();
  });

  it("formats redaction categories and totals", () => {
    const counts = { usernames: 3, steamIds: 2, emails: 0, ips: 1 };
    expect(formatRedactionSummary(counts)).toEqual([
      { key: "usernames", label: "User names", count: 3 },
      { key: "steamIds", label: "Steam IDs", count: 2 },
      { key: "emails", label: "Emails", count: 0 },
      { key: "ips", label: "IP addresses", count: 1 },
    ]);
    expect(totalRedactions(counts)).toBe(6);
  });

  it("formats retry-after durations calmly", () => {
    expect(formatRetryAfter(null)).toBe("Try again shortly.");
    expect(formatRetryAfter(0)).toBe("Try again shortly.");
    expect(formatRetryAfter(1)).toBe("Try again in 1 second.");
    expect(formatRetryAfter(45)).toBe("Try again in 45 seconds.");
    expect(formatRetryAfter(60)).toBe("Try again in 1 minute.");
    expect(formatRetryAfter(125)).toBe("Try again in 3 minutes.");
  });
});
