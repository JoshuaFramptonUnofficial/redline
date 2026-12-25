import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createMockAccount } from "@/bridge/mockBridge";
import type { BugReport } from "@/bridge/types";
import { NavStrip } from "@/parts/frame/nav-strip";
import { ReportDetailPage, ReportFormPage } from "@/screens/reports";
import {
  applyCloudPreferences,
  choosePreferencesToStore,
  mergeFavouritesSinceSync,
} from "./account-logic";

describe("cloud sync merging", () => {
  it("is a union on the first sync", () => {
    expect(mergeFavouritesSinceSync(["a"], ["b"], null)).toEqual(["a", "b"]);
  });

  it("keeps additions and honours removals from either side", () => {
    // Base a, b, c. This PC removed a and added d; another PC removed b and added e.
    expect(
      mergeFavouritesSinceSync(["b", "c", "d"], ["a", "c", "e"], ["a", "b", "c"]),
    ).toEqual(["c", "d", "e"]);
  });

  it("never overwrites saved preferences from a PC that has not synced", () => {
    const local = { theme: "dark" as const };
    const cloud = { theme: "light" as const };
    expect(choosePreferencesToStore(local, cloud, null)).toBe(cloud);
    expect(choosePreferencesToStore(local, cloud, local)).toBe(cloud);
    expect(choosePreferencesToStore(local, cloud, { theme: "light" })).toBe(local);
    expect(choosePreferencesToStore(local, {}, null)).toBe(local);
  });

  it("keeps PC-only settings when cloud preferences are applied", () => {
    const applied = applyCloudPreferences(
      { theme: "light", startPage: "myMods" },
      {
        theme: "dark",
        startPage: "home",
        uiScale: "auto",
        glassEnabled: false,
        crashReports: false,
      } as Parameters<typeof applyCloudPreferences>[1],
      { autoUpdateEnabled: false, saveVersionWarning: true, perModOverrides: { a: true } },
    );
    expect(applied.settings.theme).toBe("light");
    expect(applied.settings.startPage).toBe("my-mods");
    expect(applied.settings.glassEnabled).toBe(false);
    expect(applied.updatePrefs.perModOverrides).toEqual({ a: true });
  });
});

describe("account bridge stand-in", () => {
  it("needs a sign-in and ends the session on sign-out", async () => {
    const account = createMockAccount();
    await expect(account.pullSync()).rejects.toThrow("Sign in with Discord");
    await expect(account.completeLogin("abcdefgh1234")).rejects.toThrow("Sign in with Discord first");
    await account.startDiscordLogin();
    await account.cancelLogin();
    await expect(account.completeLogin("abcdefgh1234")).rejects.toThrow("Sign in with Discord first");
    await account.startDiscordLogin();
    await account.completeLogin("abcdefgh1234");
    await expect(account.pullSync()).resolves.toMatchObject({ version: 0 });
    await account.logout();
    await expect(account.getSession()).resolves.toBeNull();
  });
});

describe("the Account button", () => {
  const render = (signedIn: boolean) =>
    renderToStaticMarkup(
      createElement(NavStrip, {
        pages: [],
        active: "home",
        onNavigate: vi.fn(),
        onSettings: vi.fn(),
        onAccount: vi.fn(),
        account: signedIn ? { displayName: "pilot", signedIn: true } : null,
      }),
    );

  it("sits below Settings and never loads a picture from Discord", () => {
    const html = render(true);
    expect(html.indexOf('aria-label="Settings"')).toBeLessThan(
      html.indexOf('aria-label="Account'),
    );
    expect(html).toContain("Account · pilot");
    expect(html).not.toContain("<img");
    expect(render(false)).toContain('aria-label="Account"');
  });
});

const REPORT: BugReport = {
  id: "r1",
  subject: "launcher",
  modId: null,
  launcherVersion: "0.3.0",
  version: null,
  gameBuild: null,
  title: "Window flickers",
  description: "It flickers when the window is resized.",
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
  createdAt: "2026-12-20T10:00:00Z",
  updatedAt: "2026-12-20T10:00:00Z",
  attachments: [],
};

function renderDetail(report: BugReport): string {
  return renderToStaticMarkup(
    createElement(ReportDetailPage, {
      report,
      modTitle: "Redline",
      alreadyMeToo: false,
      alreadyFlagged: false,
      onBack: vi.fn(),
      onMeToo: vi.fn(),
      onFlag: vi.fn(),
      onLoadAttachmentPreview: vi.fn(),
      onLoadAttachmentPoster: vi.fn(),
      onLoadClip: vi.fn(),
      onSaveAttachment: vi.fn(),
      onEditReport: vi.fn(),
      onDeleteReport: vi.fn(),
    }),
  );
}

describe("a player's own report", () => {
  it("offers Edit and Withdraw while it is open", () => {
    const html = renderDetail({ ...REPORT, isMine: true });
    expect(html).toContain("Edit report");
    expect(html).toContain("Withdraw");
  });

  it("offers neither on someone else's or a fixed report", () => {
    expect(renderDetail(REPORT)).not.toContain("Edit report");
    expect(renderDetail({ ...REPORT, isMine: true, status: "fixed" })).not.toContain(
      "Edit report",
    );
  });

  it("shows the Edited tag and the name only when they are there", () => {
    expect(renderDetail(REPORT)).not.toContain("Edited");
    const html = renderDetail({
      ...REPORT,
      editedAt: "2026-12-21T10:00:00Z",
      authorDisplayName: "pilot",
    });
    expect(html).toContain("Edited");
    expect(html).toContain("by pilot");
  });
});

describe("the report form", () => {
  const render = (signedIn: boolean) =>
    renderToStaticMarkup(
      createElement(ReportFormPage, {
        listings: [],
        installedMods: [],
        gameBuild: null,
        launcherVersion: "0.3.0",
        initialSubject: "launcher",
        signedInAccount: signedIn
          ? {
              id: "p",
              discordId: "1",
              displayName: "pilot",
              avatarUrl: null,
              roles: { creator: false, admin: false },
              createdAt: "2026-12-20T10:00:00Z",
            }
          : null,
      } as unknown as Parameters<typeof ReportFormPage>[0]),
    );

  it("offers to show the Discord name only to a signed-in player", () => {
    expect(render(true)).toContain("Show my Discord name");
    expect(render(false)).not.toContain("Show my Discord name");
  });
});
