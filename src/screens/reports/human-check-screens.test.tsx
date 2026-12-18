// The quick check on the three screens that use it, as markup (no browser): where it sits,
// what it says, and that "Verify and send" is offered only for an item that needs it.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QueuedBugReport, QueuedSupportRequest } from "@/bridge/types";
import { SupportFormPage } from "@/screens/support/support-form-page";
import { ReportFormPage } from "./report-form-page";
import { ReportsBoardPage } from "./reports-board-page";

const LINE = "Redline checks you are a person, not a bot. This uses Cloudflare Turnstile.";

const queuedReport = (over: Partial<QueuedBugReport> = {}): QueuedBugReport => ({
  queueId: "rep-1",
  subject: "launcher",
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
  lastError: null,
  needsVerification: false,
  ...over,
});

const queuedSupport = (over: Partial<QueuedSupportRequest> = {}): QueuedSupportRequest => ({
  queueId: "sup-1",
  topic: "download",
  description: "Download stops at ninety percent.",
  contact: null,
  createdAt: "2026-12-18T10:01:00Z",
  lastError: null,
  needsVerification: false,
  ...over,
});

function reportForm(humanCheckStandIn: boolean): string {
  return renderToStaticMarkup(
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
        available: false,
        fileName: null,
        sizeBytes: 0,
        lineCount: 0,
        truncated: false,
        redactions: { usernames: 0, steamIds: 0, emails: 0, ips: 0 },
        previewText: "",
      }),
      onSubmit: async () => ({ outcome: "failed" as const, message: "no", requestId: null }),
      humanCheckStandIn,
      onDone: () => {},
    }),
  );
}

function supportForm(queued: QueuedSupportRequest[], humanCheckStandIn: boolean): string {
  return renderToStaticMarkup(
    createElement(SupportFormPage, {
      queuedRequests: queued,
      flushingOutbox: false,
      onBack: () => {},
      onSubmit: async () => ({ outcome: "failed" as const, message: "no", requestId: null }),
      onFlushOutbox: async () => {},
      onCancelQueued: async () => {},
      onSendQueued: async () => ({
        outcome: "sent" as const,
        message: null,
        retryAfterSecs: null,
        snapshot: { reports: [], support: [] },
      }),
      humanCheckStandIn,
    }),
  );
}

function board(queued: QueuedBugReport[], withSend: boolean): string {
  return renderToStaticMarkup(
    createElement(ReportsBoardPage, {
      listings: [],
      installedModIds: [],
      reports: [],
      queuedReports: queued,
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
      ...(withSend
        ? {
            onSendQueued: async () => ({
              outcome: "sent" as const,
              message: null,
              retryAfterSecs: null,
              snapshot: { reports: [], support: [] },
            }),
          }
        : {}),
      flushingOutbox: false,
    }),
  );
}

describe("the quick check on the report form", () => {
  it("puts the check before the Send button, with the frame, and keeps the button plain", () => {
    const markup = reportForm(false);
    expect(markup).toContain("Quick check");
    expect(markup).toContain("https://wotwmods.download/verify/");
    expect(markup).toContain(LINE);
    expect(markup.indexOf("Quick check")).toBeLessThan(markup.indexOf("Submit report"));
    // The send button is never greyed for want of a token (an amber notice says so instead).
    expect(markup).not.toMatch(/<button[^>]*[ ]disabled=""[^>]*type="submit"/);
    expect(markup).not.toMatch(/<button[^>]*type="submit"[^>]*[ ]disabled=""/);
  });

  it("shows the stand-in, and no frame, in test mode", () => {
    const markup = reportForm(true);
    expect(markup).toContain("Check passed (test mode)");
    expect(markup).not.toContain("<iframe");
  });
});

describe("the quick check on the support form", () => {
  it("shows the check before the Send request button", () => {
    const markup = supportForm([], false);
    expect(markup).toContain("Quick check");
    expect(markup).toContain("https://wotwmods.download/verify/");
    expect(markup).toContain(LINE);
    expect(markup.indexOf("Quick check")).toBeLessThan(markup.indexOf("Send request"));
    expect(markup).not.toMatch(/<button[^>]*type="submit"[^>]*[ ]disabled=""/);
  });

  it("offers Verify and send only on a queued request that needs it", () => {
    const markup = supportForm(
      [
        queuedSupport({ queueId: "sup-a", needsVerification: true, lastError: "Human verification failed." }),
        queuedSupport({ queueId: "sup-b", description: "Second one, nothing wrong with it." }),
      ],
      true,
    );
    expect(markup.match(/Verify and send/g)).toHaveLength(1);
    expect(markup).toContain("Needs verification");
  });
});

describe("Verify and send on the reports board", () => {
  it("is offered on a queued report that needs verification, and not on one that does not", () => {
    const needs = board([queuedReport({ needsVerification: true })], true);
    expect(needs).toContain("Needs verification");
    expect(needs).toContain("Verify and send");

    const plain = board([queuedReport()], true);
    expect(plain).not.toContain("Verify and send");
  });

  it("is not shown when the page cannot send one item", () => {
    expect(board([queuedReport({ needsVerification: true })], false)).not.toContain("Verify and send");
  });

  it("loads no check frame until the player opens it", () => {
    expect(board([queuedReport({ needsVerification: true })], true)).not.toContain("<iframe");
  });
});
