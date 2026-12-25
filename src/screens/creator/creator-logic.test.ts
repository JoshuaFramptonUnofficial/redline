import { describe, expect, it } from "vitest";
import {
  type CreatorReport,
  type CreatorStatus,
  type CreatorSubmission,
  CreatorError,
} from "@/bridge/creator";
import type { BugReport } from "@/bridge/types";
import { ownsListing, unlockView, viewAfterError } from "./creator-access";
import {
  EMPTY_VERSION,
  canTakeBack,
  manifestHint,
  readyToSend,
  stillChecking,
  submissionWords,
  updatesHere,
  versionProblem,
  waitingSubmissions,
} from "./new-version-logic";
import { currentChoice, mergeReport, reportSteps } from "./report-tools-logic";

function status(creator: Partial<NonNullable<CreatorStatus["creator"]>> | null): CreatorStatus {
  return {
    enabled: true,
    creator: creator
      ? {
          id: "c1",
          displayName: "Maker",
          trusted: false,
          hasTwoFactor: true,
          termsAccepted: true,
          ...creator,
        }
      : null,
    unlocked: null,
  } as CreatorStatus;
}

describe("whose mod it is", () => {
  const mine = { id: "a", creator: "Maker", coOwners: [] };
  const shared = { id: "b", creator: "Other", coOwners: ["Maker"] };
  const theirs = { id: "c", creator: "Other", coOwners: ["Third"] };

  it("is nobody's for a player who is no creator", () => {
    expect(ownsListing(null, null, mine)).toBe(false);
    expect(ownsListing(status(null), null, mine)).toBe(false);
    expect(ownsListing(status(null), new Set(["a"]), mine)).toBe(false);
  });

  it("goes by the names before unlocking", () => {
    expect([mine, shared, theirs].map((item) => ownsListing(status({}), null, item))).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("goes by the server's list afterwards, whatever a name says", () => {
    const ids = new Set(["c"]);
    expect([mine, shared, theirs].map((item) => ownsListing(status({}), ids, item))).toEqual([
      false,
      false,
      true,
    ]);
  });
});

describe("which way to unlock", () => {
  it("follows what the server says about the creator", () => {
    expect(unlockView(null)).toBe("refused");
    expect(unlockView(status(null))).toBe("refused");
    expect(unlockView(status({}))).toBe("code");
    expect(unlockView(status({ hasTwoFactor: false }))).toBe("discord");
    expect(unlockView(status({ termsAccepted: false }))).toBe("terms");
    expect(unlockView({ ...status({}), enabled: false })).toBe("off");
  });

  it("moves on when an answer says so, and stays for a wrong code or a lockout", () => {
    const after = (code: string) => viewAfterError(new CreatorError(code, "x"));
    expect(after("CREATOR_TOOLS_OFF")).toBe("off");
    expect(after("TERMS_REQUIRED")).toBe("terms");
    expect(after("CODE_REQUIRED")).toBe("code");
    expect(after("CODE_NOT_SET_UP")).toBe("discord");
    expect(after("NOT_A_CREATOR")).toBe("refused");
    expect(after("INVALID_CODE")).toBeNull();
    expect(after("MFA_LOCKED")).toBeNull();
    expect(after("WRONG_DISCORD_ACCOUNT")).toBeNull();
  });
});

function submission(change: Partial<CreatorSubmission> = {}): CreatorSubmission {
  return {
    id: "s1",
    listingId: "a",
    title: "Walker",
    type: "new_version",
    version: "2.0",
    state: "waiting",
    checksStatus: "waiting",
    checksReasons: [],
    checksWarnings: [],
    holdUntil: null,
    decisionReason: null,
    createdAt: "2026-12-01T10:00:00Z",
    ...change,
  } as CreatorSubmission;
}

describe("a new version", () => {
  const ready = { version: "2.0", notes: "", gameBuild: 5, rightsConfirmed: true };

  it("is sent only when everything needed is there", () => {
    expect(readyToSend(ready, true, ["1.0"])).toBe(true);
    expect(readyToSend(EMPTY_VERSION, true, [])).toBe(false);
    expect(readyToSend(ready, false, [])).toBe(false);
    expect(readyToSend(ready, true, ["2.0"])).toBe(false);
    expect(readyToSend({ ...ready, gameBuild: null }, true, [])).toBe(false);
    expect(readyToSend({ ...ready, rightsConfirmed: false }, true, [])).toBe(false);
    expect(readyToSend({ ...ready, notes: "x".repeat(100_000) }, true, [])).toBe(false);
  });

  it("checks the name but does not nag about an empty one", () => {
    expect(versionProblem("", ["1.0"])).toBeNull();
    expect(versionProblem("1.0", ["1.0"])).toContain("already");
    expect(versionProblem("../1", [])).toContain("letters");
  });

  it("mentions a file that names another mod or version", () => {
    expect(manifestHint("a", "2.0", null)).toBeNull();
    expect(manifestHint("a", "2.0", { manifestId: "a", manifestVersion: "2.0" })).toBeNull();
    expect(manifestHint("a", "2.0", { manifestId: "b", manifestVersion: "2.0" })).toContain("b");
    expect(manifestHint("a", "2.0", { manifestId: "a", manifestVersion: "1.9" })).toContain("1.9");
  });

  it("leaves packs to the portal", () => {
    expect((["mod", "overlay", "pack", "tool"] as const).filter(updatesHere)).toEqual([
      "mod",
      "overlay",
      "tool",
    ]);
  });

  it("says where it is, and gives the reasons of a failed check", () => {
    expect(stillChecking(submission())).toBe(true);
    expect(submissionWords(submission()).text).toContain("checking");
    const passed = submission({ state: "queued", checksStatus: "passed" });
    expect(submissionWords(passed)).toEqual({
      text: "Waiting for review.",
      details: [],
      problem: false,
    });
    const hold = submission({
      state: "hold",
      checksStatus: "passed",
      holdUntil: "2026-12-01T10:30:00Z",
    });
    expect(submissionWords(hold).text).toMatch(/goes live at \d\d:\d\d\./);
    const failed = submission({
      state: "rejected",
      checksStatus: "failed",
      checksReasons: ["Bad file."],
    });
    expect(submissionWords(failed)).toMatchObject({ details: ["Bad file."], problem: true });
  });

  it("can be taken back until somebody reviews it", () => {
    const states = ["waiting", "queued", "hold", "pulled", "approved", "rejected"] as const;
    expect(states.filter((state) => canTakeBack(submission({ state })))).toEqual([
      "waiting",
      "queued",
      "hold",
    ]);
  });

  it("lists what waits, newest first, for one mod or all", () => {
    const items = [
      submission({ id: "old" }),
      submission({ id: "new", createdAt: "2026-12-02T10:00:00Z", listingId: "b" }),
      submission({ id: "done", state: "approved" }),
    ];
    expect(waitingSubmissions(items).map((item) => item.id)).toEqual(["new", "old"]);
    expect(waitingSubmissions(items, "a").map((item) => item.id)).toEqual(["old"]);
  });
});

describe("a report about your mod", () => {
  const report = {
    id: "r1",
    status: "open",
    knownKind: null,
    resolution: null,
    resolutionReason: null,
    fixedInVersion: null,
    isGameBug: false,
    creatorReply: null,
  } as unknown as CreatorReport;
  const plain = { fixedIn: "none", reason: "" };

  it("sends nothing when nothing changes", () => {
    expect(reportSteps(report, currentChoice(report), plain)).toEqual([]);
    const fixed: CreatorReport = { ...report, status: "fixed", fixedInVersion: "2.0" };
    expect(reportSteps(fixed, currentChoice(fixed), { fixedIn: "2.0", reason: "" })).toEqual([]);
  });

  it("sends each state in the server's words", () => {
    expect(reportSteps(report, "accepted", plain)).toEqual([
      { kind: "status", change: { status: "known", knownKind: "accepted" } },
    ]);
    expect(reportSteps(report, "fixed", { fixedIn: "2.0", reason: "" })).toEqual([
      { kind: "status", change: { status: "fixed", fixedInVersion: "2.0" } },
    ]);
    expect(reportSteps(report, "fixed", plain)).toEqual([
      { kind: "status", change: { status: "fixed" } },
    ]);
    expect(reportSteps(report, "not_a_bug", { fixedIn: "none", reason: " By design. " })).toEqual([
      { kind: "resolution", resolution: "not_a_bug", reason: "By design." },
    ]);
  });

  it("reopens a closed report by taking the closing away", () => {
    const closed: CreatorReport = { ...report, resolution: "duplicate" };
    expect(currentChoice(closed)).toBe("duplicate");
    expect(reportSteps(closed, "open", plain)).toEqual([{ kind: "resolution", resolution: null }]);
    const known: CreatorReport = { ...closed, status: "known", knownKind: "accepted" };
    expect(reportSteps(known, "open", plain)).toEqual([
      { kind: "resolution", resolution: null },
      { kind: "status", change: { status: "open" } },
    ]);
  });

  it("changes only the same report on the page", () => {
    const shown = { id: "r1", title: "T", status: "open", creatorReplyAt: null } as BugReport;
    const changed: CreatorReport = { ...report, status: "known", creatorReply: "Hello" };
    expect(mergeReport(shown, changed)).toMatchObject({
      title: "T",
      status: "known",
      creatorReply: "Hello",
    });
    expect(mergeReport({ ...shown, id: "r2" }, changed)).toMatchObject({ status: "open" });
  });
});
