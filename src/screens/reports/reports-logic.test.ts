import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BugReport, InstalledModInfo, QueuedBugReport } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { ReportDetailPage } from "./report-detail-page";
import { ReportFormPage } from "./report-form-page";
import { ReportsBoardPage } from "./reports-board-page";
import {
  DISCORD_BUG_REPORTS_URL,
  GAME_BUG_REDIRECT_TEXT,
  hasUnsavedReportText,
  NO_MOD_GAME_BUG_ID,
  REDLINE_SUBJECT_ID,
  REDLINE_SUBJECT_LABEL,
  REPORT_DESCRIPTION_MAX,
  REPORT_DISCORD_MAX,
  REPORT_STEPS_MAX,
  REPORT_TITLE_MAX,
  SUGGESTION_SUBJECT_ID,
  SUGGESTION_SUBJECT_LABEL,
  buildModPickerOptions,
  buildSubmitBugReportInput,
  filterReportsForBoard,
  formatRedactionSummary,
  formatReportCardSubLabel,
  formatReportStatusLabel,
  formatRetryAfter,
  groupColumnReportsBySubject,
  groupReportsByStatus,
  hasReportFormErrors,
  isReportScope,
  parseGameBuild,
  readPersistedExpandedStacks,
  resolveDefaultLogAttachments,
  resolveDefaultModVersion,
  resolveModTitle,
  resolveReportSubjectTitle,
  resolveReportVersionLabel,
  toggleExpandedStackKey,
  totalRedactions,
  validateFlagReason,
  validateReportForm,
  writePersistedExpandedStacks,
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
    subject: "mod",
    modId: "legacy05.module3-active-26369083",
    launcherVersion: null,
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
    expect(isReportScope("launcher")).toBe(true);
    expect(isReportScope("suggestion")).toBe(true);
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

  it("lists Redline, Suggestion, then installed mods, then remaining catalogue mods, then game bug", () => {
    const options = buildModPickerOptions(listings, installed);
    expect(options).toEqual([
      {
        id: REDLINE_SUBJECT_ID,
        label: "Redline (the launcher)",
        kind: "launcher",
      },
      {
        id: SUGGESTION_SUBJECT_ID,
        label: "General suggestion",
        kind: "suggestion",
      },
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

describe("Redline (launcher) reports: defaults, validation, filtering, and rendering", () => {
  const redlineReport = makeReport({
    id: "r-redline",
    subject: "launcher",
    modId: null,
    launcherVersion: "0.1.0",
    version: null,
    gameBuild: null,
    title: "Launcher title bar clips when maximised",
    notWorkingOnBuild: false,
    creatorReply: "Fixed in the next release.",
    creatorReplyAt: "2026-12-14T16:00:00Z",
  });

  const modReport = makeReport({
    id: "r-mod",
    subject: "mod",
    modId: "legacy05.module3-active-26369083",
    launcherVersion: null,
    version: "2.2.1",
  });

  const queuedRedline: QueuedBugReport = {
    queueId: "rep-queued-rl",
    subject: "launcher",
    modId: null,
    launcherVersion: "0.1.0",
    version: null,
    gameBuild: null,
    title: "Offline launcher crash on startup",
    description: "Launcher froze while refreshing the catalogue offline.",
    steps: "",
    reporterDiscord: null,
    notWorkingOnBuild: false,
    attachmentCount: 0,
    hasLog: false,
    hasLauncherLog: true,
    createdAt: "2026-12-14T17:00:00Z",
    lastError: null,
    needsVerification: false,
  };

  it("swaps default log ticks between Redline and mod reports (D19)", () => {
    expect(resolveDefaultLogAttachments("launcher", true, true)).toEqual({
      attachLog: false,
      attachLauncherLog: true,
    });
    expect(resolveDefaultLogAttachments("launcher", true, false)).toEqual({
      attachLog: false,
      attachLauncherLog: false,
    });
    expect(resolveDefaultLogAttachments("mod", true, true)).toEqual({
      attachLog: true,
      attachLauncherLog: false,
    });
    expect(resolveDefaultLogAttachments("mod", false, true)).toEqual({
      attachLog: false,
      attachLauncherLog: false,
    });
  });

  it("validates Redline drafts without requiring game build and builds the D19 payload", () => {
    const valid = validateReportForm({
      modId: REDLINE_SUBJECT_ID,
      gameBuildInput: "",
      title: "Launcher freezes on refresh",
      description: "Clicking refresh while offline leaves the button spinning.",
      steps: "1. Disconnect network\n2. Click refresh",
      reporterDiscord: "",
    });
    expect(hasReportFormErrors(valid)).toBe(false);

    const invalidBuild = validateReportForm({
      modId: REDLINE_SUBJECT_ID,
      gameBuildInput: "not-a-number",
      title: "Launcher freezes on refresh",
      description: "Clicking refresh while offline leaves the button spinning.",
      steps: "",
      reporterDiscord: "",
    });
    expect(invalidBuild.gameBuild).toBeDefined();

    const payload = buildSubmitBugReportInput({
      selectedModId: REDLINE_SUBJECT_ID,
      version: "9.9.9",
      launcherVersion: "0.1.0",
      gameBuildInput: "",
      title: "  Launcher freezes on refresh  ",
      description: "  Clicking refresh while offline leaves the button spinning.  ",
      steps: "",
      reporterDiscord: "",
      notWorkingOnBuild: true,
      attachmentIds: [],
      attachLog: false,
      attachLauncherLog: true,
    });

    expect(payload).toEqual({
      subject: "launcher",
      modId: null,
      launcherVersion: "0.1.0",
      version: null,
      gameBuild: null,
      title: "Launcher freezes on refresh",
      description: "Clicking refresh while offline leaves the button spinning.",
      steps: "",
      reporterDiscord: null,
      notWorkingOnBuild: false,
      attachmentIds: [],
      attachLog: false,
      attachLauncherLog: true,
    });
  });

  it("filters board reports by Redline scope and excludes launcher reports from mod scopes", () => {
    const mixed = [redlineReport, modReport];

    expect(
      filterReportsForBoard(mixed, {
        scope: "launcher",
        selectedModId: null,
        installedModIds: ["legacy05.module3-active-26369083"],
        showGameBugs: false,
      }).map((r) => r.id),
    ).toEqual(["r-redline"]);

    expect(
      filterReportsForBoard(mixed, {
        scope: "installed",
        selectedModId: null,
        installedModIds: ["legacy05.module3-active-26369083"],
        showGameBugs: false,
      }).map((r) => r.id),
    ).toEqual(["r-mod"]);

    expect(
      filterReportsForBoard(mixed, {
        scope: "all",
        selectedModId: null,
        installedModIds: [],
        showGameBugs: false,
      }).map((r) => r.id),
    ).toEqual(["r-redline", "r-mod"]);
  });

  it("resolves Redline label and launcherVersion for cards, detail, and queued My reports", () => {
    expect(resolveReportSubjectTitle(redlineReport, [])).toBe(REDLINE_SUBJECT_LABEL);
    expect(resolveReportVersionLabel(redlineReport)).toBe("0.1.0");
    expect(resolveReportSubjectTitle(queuedRedline, [])).toBe(REDLINE_SUBJECT_LABEL);
    expect(resolveReportVersionLabel(queuedRedline)).toBe("0.1.0");
    expect(resolveModTitle(null, [])).toBe(REDLINE_SUBJECT_LABEL);
  });

  it("renders Redline form without 'not working' tickbox, board Redline scope, My reports, and detail", () => {
    const formMarkup = renderToStaticMarkup(
      createElement(ReportFormPage, {
        listings: [],
        installedMods: [],
        gameBuild: null,
        launcherVersion: "0.1.0",
        initialModId: null,
        initialSubject: "launcher",
        onBack: () => {},
        onFindSimilar: async () => [],
        onOpenSimilarReport: () => {},
        onPickAttachments: async () => ({ attachments: [], rejectedReason: null }),
        onRemoveDraftAttachment: async () => [],
        onClearDraftAttachments: async () => {},
        onPrepareRecentLog: async () => ({
          available: false,
          fileName: null,
          sizeBytes: 0,
          lineCount: 0,
          truncated: false,
          redactions: { usernames: 0, steamIds: 0, emails: 0, ips: 0 },
          previewText: "",
        }),
        onPrepareLauncherLog: async () => ({
          available: true,
          fileName: "redline.log",
          sizeBytes: 120,
          lineCount: 2,
          truncated: false,
          redactions: { usernames: 0, steamIds: 0, emails: 0, ips: 0 },
          previewText: "2026-12-14T17:00:00Z [INFO] action=startup version=0.1.0",
        }),
        onSubmit: async () => ({
          outcome: "submitted" as const,
          id: "r-1",
          status: "open" as const,
          createdAt: "2026-12-14T17:00:00Z",
        }),
        onDone: () => {},
      }),
    );
    expect(formMarkup).toContain("Redline version");
    expect(formMarkup).toContain("0.1.0");
    expect(formMarkup).not.toContain("Not working on this game build");

    const boardMarkup = renderToStaticMarkup(
      createElement(ReportsBoardPage, {
        listings: [],
        installedModIds: [],
        reports: [redlineReport],
        queuedReports: [queuedRedline],
        loading: false,
        offline: false,
        scope: "launcher",
        selectedModId: null,
        myReportsOnly: true,
        showGameBugs: false,
        onScopeChange: () => {},
        onSelectedModIdChange: () => {},
        onMyReportsOnlyChange: () => {},
        onShowGameBugsChange: () => {},
        onRefresh: () => {},
        onNewReport: () => {},
        onOpenReport: () => {},
        onOpenSupport: () => {},
        onFlushOutbox: () => {},
        onCancelQueued: () => {},
        flushingOutbox: false,
      }),
    );
    expect(boardMarkup).toContain("Redline");
    expect(boardMarkup).toContain("Offline launcher crash on startup");
    expect(boardMarkup).toContain("Launcher title bar clips when maximised");

    const detailMarkup = renderToStaticMarkup(
      createElement(ReportDetailPage, {
        report: redlineReport,
        modTitle: REDLINE_SUBJECT_LABEL,
        alreadyMeToo: false,
        alreadyFlagged: false,
        onBack: () => {},
        onMeToo: async () => {},
        onFlag: async () => ({ outcome: "flagged" as const }),
        onLoadAttachmentPreview: async () => null,
        onLoadAttachmentPoster: async () => null,
        onLoadClip: async () => null,
        onSaveAttachment: async () => ({ outcome: "cancelled" as const }),
      }),
    );
    expect(detailMarkup).toContain("Redline");
    expect(detailMarkup).toContain("0.1.0");
    expect(detailMarkup).toContain("Admin reply");
    expect(detailMarkup).not.toContain("Build null");
  });
});

describe("Suggestion reports: validation, payload, filtering, and rendering", () => {
  const suggestionReport = makeReport({
    id: "r-suggestion",
    subject: "suggestion",
    modId: null,
    launcherVersion: "0.1.0",
    version: null,
    gameBuild: null,
    title: "Let me sort my installed mods by name",
    description: "A sort option would make a long list easier to scan.",
    creatorReply: "We will look at this.",
    creatorReplyAt: "2026-12-16T10:00:00Z",
  });
  const redlineReport = makeReport({
    id: "r-redline",
    subject: "launcher",
    modId: null,
    launcherVersion: "0.1.0",
    version: null,
  });
  const modReport = makeReport({ id: "r-mod" });

  const emptyLogSummary = {
    available: false,
    fileName: null,
    sizeBytes: 0,
    lineCount: 0,
    truncated: false,
    redactions: { usernames: 0, steamIds: 0, emails: 0, ips: 0 },
    previewText: "",
  };

  it("validates a suggestion without a mod, game build or steps", () => {
    const valid = validateReportForm({
      modId: SUGGESTION_SUBJECT_ID,
      gameBuildInput: "",
      title: "Add a dark mode",
      description: "It would be nice to switch the look.",
      steps: "",
      reporterDiscord: "",
    });
    expect(hasReportFormErrors(valid)).toBe(false);

    // A stray game build value is ignored rather than reported.
    expect(
      hasReportFormErrors(
        validateReportForm({
          modId: SUGGESTION_SUBJECT_ID,
          gameBuildInput: "abc",
          title: "Add a dark mode",
          description: "It would be nice to switch the look.",
          steps: "",
          reporterDiscord: "",
        }),
      ),
    ).toBe(false);
  });

  it("keeps the title and description limits for suggestions", () => {
    const base = {
      modId: SUGGESTION_SUBJECT_ID,
      gameBuildInput: "",
      steps: "",
      reporterDiscord: "",
    };
    expect(
      validateReportForm({ ...base, title: "abcd", description: "long enough text" }).title,
    ).toBeDefined();
    expect(
      validateReportForm({ ...base, title: "abcde", description: "long enough text" }).title,
    ).toBeUndefined();
    expect(
      validateReportForm({
        ...base,
        title: "x".repeat(REPORT_TITLE_MAX + 1),
        description: "long enough text",
      }).title,
    ).toBeDefined();
    expect(
      validateReportForm({ ...base, title: "A fine idea", description: "too short" })
        .description,
    ).toBeDefined();
  });

  it("builds a suggestion payload with the launcher version and no bug-report fields", () => {
    const payload = buildSubmitBugReportInput({
      selectedModId: SUGGESTION_SUBJECT_ID,
      version: "9.9.9",
      launcherVersion: "0.1.0",
      gameBuildInput: "27174492",
      title: "  Add a dark mode  ",
      description: "  It would be nice to switch the look.  ",
      steps: "1. Open Settings",
      reporterDiscord: "",
      notWorkingOnBuild: true,
      attachmentIds: ["att-1"],
      attachLog: true,
      attachLauncherLog: true,
    });

    expect(payload).toEqual({
      subject: "suggestion",
      modId: null,
      launcherVersion: "0.1.0",
      version: null,
      gameBuild: null,
      title: "Add a dark mode",
      description: "It would be nice to switch the look.",
      steps: "",
      reporterDiscord: null,
      notWorkingOnBuild: false,
      attachmentIds: ["att-1"],
      attachLog: false,
      attachLauncherLog: false,
    });
  });

  it("attaches no logs by default for a suggestion", () => {
    expect(resolveDefaultLogAttachments("suggestion", true, true)).toEqual({
      attachLog: false,
      attachLauncherLog: false,
    });
  });

  it("filters the Suggestions scope without mixing in Redline or mod reports", () => {
    const mixed = [suggestionReport, redlineReport, modReport];
    const base = { selectedModId: null, installedModIds: [], showGameBugs: false };

    expect(
      filterReportsForBoard(mixed, { ...base, scope: "suggestion" }).map((r) => r.id),
    ).toEqual(["r-suggestion"]);
    expect(
      filterReportsForBoard(mixed, { ...base, scope: "launcher" }).map((r) => r.id),
    ).toEqual(["r-redline"]);
    expect(
      filterReportsForBoard(mixed, {
        ...base,
        scope: "installed",
        installedModIds: ["legacy05.module3-active-26369083"],
      }).map((r) => r.id),
    ).toEqual(["r-mod"]);
    expect(
      filterReportsForBoard(mixed, { ...base, scope: "all" }).map((r) => r.id),
    ).toEqual(["r-suggestion", "r-redline", "r-mod"]);
  });

  it("labels suggestions 'Suggestion' and shows the launcher version", () => {
    expect(SUGGESTION_SUBJECT_LABEL).toBe("Suggestion");
    expect(resolveReportSubjectTitle(suggestionReport, [])).toBe("Suggestion");
    expect(resolveReportVersionLabel(suggestionReport)).toBe("0.1.0");
  });

  it("renders the suggestion form, the Suggestions board tab and the detail page", () => {
    const formMarkup = renderToStaticMarkup(
      createElement(ReportFormPage, {
        listings: [],
        installedMods: [],
        gameBuild: 27174492,
        launcherVersion: "0.1.0",
        initialModId: null,
        initialSubject: "suggestion",
        onBack: () => {},
        onFindSimilar: async () => [],
        onOpenSimilarReport: () => {},
        onPickAttachments: async () => ({ attachments: [], rejectedReason: null }),
        onRemoveDraftAttachment: async () => [],
        onClearDraftAttachments: async () => {},
        onPrepareRecentLog: async () => emptyLogSummary,
        onPrepareLauncherLog: async () => emptyLogSummary,
        onSubmit: async () => ({
          outcome: "submitted" as const,
          id: "r-1",
          status: "open" as const,
          createdAt: "2026-12-18T17:00:00Z",
        }),
        onDone: () => {},
      }),
    );
    expect(formMarkup).toContain("Your suggestion");
    expect(formMarkup).toContain("What would you like to see?");
    expect(formMarkup).toContain("Tell us more");
    expect(formMarkup).toContain("Send suggestion");
    expect(formMarkup).not.toContain("Steps to reproduce");
    expect(formMarkup).not.toContain("Not working on this game build");
    expect(formMarkup).toContain("Redline version");
    expect(formMarkup).not.toContain("Mod version");
    expect(formMarkup).not.toContain("Bug or suggestion");
    expect(formMarkup).not.toContain("Game build");
    expect(formMarkup).not.toContain("Attach Redline log");
    expect(formMarkup).not.toContain("Attach game log");
    expect(formMarkup).not.toContain("Submit report");

    const boardMarkup = renderToStaticMarkup(
      createElement(ReportsBoardPage, {
        listings: [],
        installedModIds: [],
        reports: [suggestionReport],
        queuedReports: [],
        loading: false,
        offline: false,
        scope: "suggestion",
        selectedModId: null,
        myReportsOnly: false,
        showGameBugs: false,
        onScopeChange: () => {},
        onSelectedModIdChange: () => {},
        onMyReportsOnlyChange: () => {},
        onShowGameBugsChange: () => {},
        onRefresh: () => {},
        onNewReport: () => {},
        onOpenReport: () => {},
        onOpenSupport: () => {},
        onFlushOutbox: () => {},
        onCancelQueued: () => {},
        flushingOutbox: false,
      }),
    );
    expect(boardMarkup).toContain("Suggestions");
    expect(boardMarkup).toContain("Let me sort my installed mods by name");
    expect(boardMarkup).toContain("Suggestion");
    expect(boardMarkup).toContain("Admin replied");

    const detailMarkup = renderToStaticMarkup(
      createElement(ReportDetailPage, {
        report: suggestionReport,
        modTitle: SUGGESTION_SUBJECT_LABEL,
        alreadyMeToo: false,
        alreadyFlagged: false,
        onBack: () => {},
        onMeToo: async () => {},
        onFlag: async () => ({ outcome: "flagged" as const }),
        onLoadAttachmentPreview: async () => null,
        onLoadAttachmentPoster: async () => null,
        onLoadClip: async () => null,
        onSaveAttachment: async () => ({ outcome: "cancelled" as const }),
      }),
    );
    expect(detailMarkup).toContain("Suggestion");
    expect(detailMarkup).toContain("0.1.0");
    expect(detailMarkup).toContain("Admin reply");
  });
});

describe("Suggestions about a mod", () => {
  const idea = makeReport({ id: "r-idea", subject: "mod", modId: "mod.alpha", isSuggestion: true });
  const bug = makeReport({ id: "r-bug", subject: "mod", modId: "mod.alpha" });
  const general = makeReport({ id: "r-general", subject: "suggestion", modId: null });
  const board = { selectedModId: "mod.alpha", installedModIds: ["mod.alpha"], showGameBugs: false };
  const fields = {
    selectedModId: "mod.alpha",
    version: "1.0.0",
    launcherVersion: "0.4.0",
    gameBuildInput: "27174492",
    title: "A slider for the horn",
    description: "I would like to turn only the horn down.",
    steps: "1. Typed before switching to Suggestion",
    reporterDiscord: "",
    notWorkingOnBuild: true,
    attachmentIds: [],
    attachLog: true,
    attachLauncherLog: true,
  };

  it("shows under Suggestions with the general ones, and still under its mod", () => {
    const shown = (scope: "suggestion" | "mod" | "installed") =>
      filterReportsForBoard([idea, bug, general], { ...board, scope }).map((r) => r.id);
    expect(shown("suggestion")).toEqual(["r-idea", "r-general"]);
    expect(shown("mod")).toEqual(["r-idea", "r-bug"]);
    expect(shown("installed")).toEqual(["r-idea", "r-bug"]);
  });

  it("sends the mod and the label, without steps, logs or a not-working mark", () => {
    expect(buildSubmitBugReportInput({ ...fields, isSuggestion: true })).toMatchObject({
      subject: "mod",
      modId: "mod.alpha",
      version: "1.0.0",
      gameBuild: 27174492,
      isSuggestion: true,
      steps: "",
      notWorkingOnBuild: false,
      attachLog: false,
      attachLauncherLog: false,
    });
    const asBug = buildSubmitBugReportInput({ ...fields, isSuggestion: false });
    expect(asBug.isSuggestion).toBeUndefined();
    expect(asBug.steps).toBe(fields.steps);
  });

  it("ignores the label when the report is about Redline", () => {
    const payload = buildSubmitBugReportInput({
      ...fields,
      selectedModId: REDLINE_SUBJECT_ID,
      isSuggestion: true,
    });
    expect(payload.isSuggestion).toBeUndefined();
    expect(payload.steps).toBe(fields.steps);
  });
});

describe("hasUnsavedReportText", () => {
  const empty = { title: "", description: "", steps: "", reporterDiscord: "", attachmentCount: 0 };

  it("is false for an untouched form, also with only spaces typed", () => {
    expect(hasUnsavedReportText(empty)).toBe(false);
    expect(hasUnsavedReportText({ ...empty, description: "   \n " })).toBe(false);
  });

  it("is true once any field holds text or a draft attachment is added", () => {
    expect(hasUnsavedReportText({ ...empty, title: "x" })).toBe(true);
    expect(hasUnsavedReportText({ ...empty, description: "It crashes" })).toBe(true);
    expect(hasUnsavedReportText({ ...empty, steps: "1. Start" })).toBe(true);
    expect(hasUnsavedReportText({ ...empty, reporterDiscord: "me" })).toBe(true);
    expect(hasUnsavedReportText({ ...empty, attachmentCount: 1 })).toBe(true);
  });
});

describe("groupColumnReportsBySubject and stack persistence helpers", () => {
  const listings: CatalogueListing[] = [
    makeListing({ id: "mod.alpha", title: "Alpha Mod" }),
    makeListing({ id: "mod.beta", title: "Beta Mod" }),
  ];

  it("groups reports by mod, launcher, and suggestion while preserving first-seen group order and internal report order", () => {
    const items: BugReport[] = [
      makeReport({
        id: "r1",
        subject: "mod",
        modId: "mod.alpha",
        meTooCount: 5,
        notWorkingOnBuild: false,
        creatorReply: null,
      }),
      makeReport({
        id: "r2",
        subject: "launcher",
        modId: null,
        meTooCount: 2,
        adminReply: "Looking into it.",
      }),
      makeReport({
        id: "r3",
        subject: "mod",
        modId: "mod.alpha",
        meTooCount: 3,
        notWorkingOnBuild: true,
        creatorReply: "Fixed locally.",
      }),
      makeReport({
        id: "r4",
        subject: "suggestion",
        modId: null,
        meTooCount: 4,
      }),
      makeReport({
        id: "r5",
        subject: "mod",
        modId: "mod.beta",
        meTooCount: 1,
      }),
      makeReport({
        id: "r6",
        subject: "launcher",
        modId: null,
        meTooCount: 7,
      }),
    ];

    const groups = groupColumnReportsBySubject("open", items, listings);
    expect(groups.map((g) => g.stackKey)).toEqual([
      "open:mod:mod.alpha",
      "open:launcher",
      "open:suggestion",
      "open:mod:mod.beta",
    ]);

    expect(groups[0]).toMatchObject({
      stackKey: "open:mod:mod.alpha",
      subjectKey: "mod:mod.alpha",
      title: "Alpha Mod",
      totalMeToo: 8,
      hasNotWorkingOnBuild: true,
      hasReply: true,
    });
    expect(groups[0].reports.map((r) => r.id)).toEqual(["r1", "r3"]);

    expect(groups[1]).toMatchObject({
      stackKey: "open:launcher",
      subjectKey: "launcher",
      title: REDLINE_SUBJECT_LABEL,
      totalMeToo: 9,
      hasNotWorkingOnBuild: false,
      hasReply: true,
    });
    expect(groups[1].reports.map((r) => r.id)).toEqual(["r2", "r6"]);

    expect(groups[2]).toMatchObject({
      stackKey: "open:suggestion",
      subjectKey: "suggestion",
      title: SUGGESTION_SUBJECT_LABEL,
      totalMeToo: 4,
      hasNotWorkingOnBuild: false,
      hasReply: false,
    });
    expect(groups[2].reports.map((r) => r.id)).toEqual(["r4"]);

    expect(groups[3]).toMatchObject({
      stackKey: "open:mod:mod.beta",
      subjectKey: "mod:mod.beta",
      title: "Beta Mod",
      totalMeToo: 1,
    });
  });

  it("scopes stackKey by status column so open/known/fixed stacks expand independently", () => {
    const r = makeReport({ id: "r1", subject: "mod", modId: "mod.alpha" });
    expect(groupColumnReportsBySubject("open", [r], listings)[0].stackKey).toBe(
      "open:mod:mod.alpha",
    );
    expect(groupColumnReportsBySubject("known", [r], listings)[0].stackKey).toBe(
      "known:mod:mod.alpha",
    );
    expect(groupColumnReportsBySubject("fixed", [r], listings)[0].stackKey).toBe(
      "fixed:mod:mod.alpha",
    );
  });

  it("reads, writes, and toggles persisted expanded stack keys safely", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(readPersistedExpandedStacks(fakeStorage).size).toBe(0);

    const expanded = toggleExpandedStackKey(new Set(), "open:mod:mod.alpha");
    expect(expanded.has("open:mod:mod.alpha")).toBe(true);
    writePersistedExpandedStacks(expanded, fakeStorage);

    const reloaded = readPersistedExpandedStacks(fakeStorage);
    expect([...reloaded]).toEqual(["open:mod:mod.alpha"]);

    const collapsed = toggleExpandedStackKey(reloaded, "open:mod:mod.alpha");
    expect(collapsed.size).toBe(0);

    // Malformed JSON falls back cleanly to an empty set.
    fakeStorage.setItem("redline.reports.expandedStacks.v1", "{bad-json");
    expect(readPersistedExpandedStacks(fakeStorage).size).toBe(0);
  });
});
