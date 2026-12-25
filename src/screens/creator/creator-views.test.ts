import { type ComponentProps, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CreatorReport } from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";
import { ModPage, type ModPageProps } from "@/screens/mod-page";
import { ConflictValues } from "./conflict-dialog";
import { EditBar } from "./edit-bar";
import { creatorPageParts } from "./mod-page-parts";
import { NewVersionForm, SentVersionCard } from "./new-version-panel";
import { ReportControls, ReportReply } from "./report-tools";
import { UnlockStepsView } from "./unlock-dialog";
import type { CreatorTools } from "./use-creator-tools";
import { modFacts } from "./your-mods";

// Drawing these views talks to nobody.
vi.mock("@/bridge", () => ({ bridge: {} }));

const none = () => {};
const never = () => Promise.resolve(false);

const listing: CatalogueListing = {
  id: "example.mod",
  kind: "mod",
  category: "creature",
  title: "Example Mod",
  creator: "Maker",
  description: "About text.",
  coOwners: [],
  screenshots: [],
  parts: [],
  addons: [],
  donationLink: null,
  brokenForBuilds: [],
  versions: [
    {
      version: "1.0.0",
      gameBuild: 5,
      date: "2026-12-01",
      notes: "",
      bundleSha256: "a".repeat(64),
      sizeBytes: 5,
      fileUrl: "https://files.wotwmods.download/x",
      fallbackUrl: null,
      pulled: null,
      notWorkingOn: [],
    },
  ],
};

function tools(owns: boolean): CreatorTools {
  return {
    access: { owns: () => owns, trusted: false, status: null },
    edit: { edit: null, busy: null, notice: null, error: null, problems: {} },
    version: { panel: null, busy: false, error: null },
  } as unknown as CreatorTools;
}

function page(owns: boolean, props: Partial<ModPageProps> = {}): string {
  return renderToStaticMarkup(
    createElement(ModPage, {
      listing,
      allListings: [listing],
      gameBuild: 5,
      favourite: false,
      installed: null,
      installedById: new Map(),
      installing: null,
      installError: null,
      onBack: none,
      onToggleFavourite: none,
      onOpenListing: none,
      ...props,
      ...creatorPageParts(tools(owns), listing, props.localOnly ?? false),
    } as unknown as ModPageProps),
  );
}

describe("who sees creator tools on a mod page", () => {
  it("gives Edit and New version to the mod's creator", () => {
    expect(page(true)).toContain(">Edit<");
    expect(page(true, { initialTab: "versions" })).toContain("New version");
  });

  it("gives nobody else anything", () => {
    expect(page(false)).not.toContain(">Edit<");
    expect(page(false, { initialTab: "versions" })).not.toContain("New version");
    expect(page(true, { localOnly: true })).not.toContain(">Edit<");
    expect(creatorPageParts(tools(false), listing, false)).toEqual({});
  });
});

describe("the bar", () => {
  const bar = (change: Partial<ComponentProps<typeof EditBar>>) =>
    renderToStaticMarkup(
      createElement(EditBar, {
        words: { count: "1 change", explain: "Live when you save: Labels.", button: "Save" },
        changeCount: 1,
        hasProblems: false,
        saving: false,
        busy: false,
        onDiscard: none,
        onDone: none,
        onSave: none,
        ...change,
      }),
    );

  it("offers Discard with changes and Done without", () => {
    expect(bar({})).toContain("Discard");
    expect(bar({})).toContain("Live when you save: Labels.");
    expect(bar({ changeCount: 0 })).toContain("Done");
    expect(bar({ changeCount: 0 })).toContain("disabled");
  });

  it("waits for wrong fields", () => {
    expect(bar({ hasProblems: true })).toContain("Check the marked fields first.");
    expect(bar({ hasProblems: true })).toContain("disabled");
  });
});

describe("the unlock dialog", () => {
  const view = (change: Partial<ComponentProps<typeof UnlockStepsView>>) =>
    renderToStaticMarkup(
      createElement(UnlockStepsView, {
        view: "code",
        busy: false,
        error: null,
        onCode: never,
        onStartDiscord: never,
        onDiscordCode: never,
        onCheckAgain: none,
        ...change,
      }),
    );

  it("asks for a code, or for Discord without 2FA", () => {
    expect(view({})).toContain("Code from your authenticator app");
    expect(view({ view: "discord" })).toContain("Sign in with Discord again");
    expect(view({ view: "discord" })).not.toContain("authenticator");
  });

  it("shows why a code did not work", () => {
    expect(view({ error: "Too many wrong codes." })).toContain("Too many wrong codes.");
  });

  it("sends to the portal for the terms and when switched off", () => {
    expect(view({ view: "terms" })).toContain("Open Creator Portal");
    expect(view({ view: "off" })).toContain("switched off");
  });
});

it("shows newer text as plain text beside the typed one", () => {
  const html = renderToStaticMarkup(
    createElement(ConflictValues, {
      values: [{ id: "title", name: "Title", newer: "<b>New</b>", mine: "Mine" }],
    }),
  );
  expect(html).toContain("&lt;b&gt;New&lt;/b&gt;");
  expect(html).toContain("Mine");
});

describe("a new version", () => {
  const form = (change: Partial<ComponentProps<typeof NewVersionForm>>) =>
    renderToStaticMarkup(
      createElement(NewVersionForm, {
        modId: "example.mod",
        versions: ["1.0.0"],
        trusted: false,
        draft: { version: "", notes: "", gameBuild: 5, rightsConfirmed: false },
        builds: [{ build: 5, label: null, latest: true }],
        file: null,
        phase: null,
        sentBytes: 0,
        manifest: null,
        busy: false,
        error: null,
        onChange: none,
        onPick: none,
        onPause: none,
        onResume: none,
        onCancelUpload: none,
        onSend: none,
        onClose: none,
        ...change,
      }),
    );
  const file = { handle: "h", name: "walker.wotwmod", sizeBytes: 200 };

  it("shows how the upload goes and what can be done about it", () => {
    expect(form({})).toContain("Choose file");
    const sending = form({ file, phase: "sending", sentBytes: 50 });
    expect(sending).toContain("25% of 200 B");
    expect(sending).toContain("Pause upload");
    expect(form({ file, phase: "paused", sentBytes: 50 })).toContain("Go on");
    expect(form({ file, phase: "failed", sentBytes: 50 })).toContain("Try again");
    expect(form({ file, phase: "done" })).toContain("uploaded");
  });

  it("promises a review, and a Trusted creator a short wait", () => {
    expect(form({})).toContain("Send for review");
    expect(form({ trusted: true })).not.toContain("Send for review");
    expect(form({ trusted: true })).toContain("goes live by itself");
  });

  it("names the reasons of a failed check and offers nothing to take back", () => {
    const html = renderToStaticMarkup(
      createElement(SentVersionCard, {
        submission: {
          id: "s",
          version: "2.0",
          state: "rejected",
          checksStatus: "failed",
          checksReasons: ["A program is in it."],
          checksWarnings: [],
        } as unknown as ComponentProps<typeof SentVersionCard>["submission"],
        busy: false,
        error: null,
        onTakeBack: none,
        onClose: none,
      }),
    );
    expect(html).toContain("A program is in it.");
    expect(html).not.toContain("Take back");
  });
});

describe("report tools", () => {
  const report = {
    id: "r",
    status: "fixed",
    knownKind: null,
    resolution: null,
    resolutionReason: null,
    fixedInVersion: "0.9",
    isGameBug: true,
  } as unknown as CreatorReport;

  it("shows the state as it is and nothing to save", () => {
    const html = renderToStaticMarkup(
      createElement(ReportControls, {
        report,
        versions: ["1.0.0"],
        busy: false,
        onSteps: none,
        onGameBug: none,
      }),
    );
    expect(html).toContain("Fixed in version");
    expect(html).toContain("0.9");
    expect(html).not.toContain("Save state");
  });

  it("takes one reply", () => {
    const reply = (replied: boolean) =>
      renderToStaticMarkup(createElement(ReportReply, { replied, busy: false, onReply: never }));
    expect(reply(false)).toContain("Send reply");
    expect(reply(true)).not.toContain("Send reply");
  });
});

it("sums a mod up in one line", () => {
  const mod = {
    id: "a",
    title: "Walker",
    kind: "mod",
    category: "tripod-skin",
    latestVersion: "1.0",
    isOwner: false,
    hidden: false,
    openReportCount: 2,
    waitingReviews: 1,
  } as Parameters<typeof modFacts>[0];
  expect(modFacts(mod, true)).toMatch(/· 1\.0 · Co-owner · 2 open reports · 1 waiting$/);
  expect(modFacts(mod, false)).toContain("Not in Redline yet");
});
