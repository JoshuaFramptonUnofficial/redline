import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GameFolderDetection } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { MyModsPage, type MyModsPageProps, type MyModsSnapshot } from "./my-mods-page";

const overlay: CatalogueListing = {
  id: "slythixx.melonloader",
  kind: "overlay",
  category: "framework",
  title: "MelonLoader",
  creator: "Slythixx",
  description: "A loader.",
  coOwners: [],
  screenshots: [],
  parts: [],
  addons: [],
  donationLink: null,
  brokenForBuilds: [],
  versions: [],
};

function snapshot(overrides: Partial<MyModsSnapshot> = {}): MyModsSnapshot {
  return {
    mods: [],
    tools: [],
    overlays: [],
    gameRunning: false,
    profileError: null,
    duplicateIds: [],
    installedPacks: [],
    ...overrides,
  };
}

function render(overrides: Partial<MyModsPageProps> = {}): string {
  const props: MyModsPageProps = {
    snapshot: snapshot(),
    listings: [overlay],
    gameBuild: null,
    favourites: new Set<string>(),
    installing: {},
    viewMode: "tiles",
    onViewModeChange: () => {},
    onToggleMod: () => {},
    onUpdateMod: () => {},
    onToggleFavourite: () => {},
    onOpenMod: () => {},
    onOpenModsFolder: () => {},
    onBrowse: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(createElement(MyModsPage, props));
}

const found: GameFolderDetection = {
  matches: [{ listingId: "slythixx.melonloader", fileCount: 12 }],
  others: [
    { id: "mods", label: "Mods folder: Unknown.dll" },
    { id: "dxgi-dll", label: "dxgi.dll" },
  ],
};

describe("My Mods: found in your game folder", () => {
  it("shows nothing extra before anything was found", () => {
    const html = render();
    expect(html).not.toContain("Found in your game folder");
    expect(html).not.toContain("didn’t install");
    expect(render({ findings: { matches: [], others: [] } })).not.toContain("Link to Redline");
  });

  it("lists a match with its title, creator, badge, one button and a plain sentence", () => {
    const html = render({ findings: found, onLinkDetected: () => {} });
    expect(html).toContain("Found in your game folder");
    expect(html).toContain("MelonLoader");
    expect(html).toContain("Slythixx");
    expect(html).toContain("In your game folder");
    expect(html.match(/Link to Redline/g)).toHaveLength(1);
    expect(html).toContain("Redline keeps a copy and leaves your files as they are.");
  });

  it("lists the other files quietly, with no button of their own", () => {
    const html = render({ findings: found, onLinkDetected: () => {} });
    expect(html).toContain("files that Redline didn’t install");
    expect(html).toContain("Mods folder: Unknown.dll");
    // Below the mods and closed: nobody has to do anything about them.
    expect(html.indexOf("<details")).toBeGreaterThan(html.indexOf("No mods yet"));
    expect(html).not.toContain("<details open");
    expect(html).toContain("dxgi.dll");

    const onlyOthers = render({ findings: { matches: [], others: found.others } });
    expect(onlyOthers).toContain("dxgi.dll");
    expect(onlyOthers).not.toContain("Link to Redline");
    expect(onlyOthers).not.toContain("Found in your game folder");
  });

  it("does not offer a listing that is already installed, and waits for the game to close", () => {
    const installed = render({
      findings: found,
      snapshot: snapshot({
        overlays: [
          {
            id: "slythixx.melonloader",
            version: "unknown",
            sha256: "0".repeat(64),
            sizeBytes: 1,
            enabled: true,
            scanned: false,
            excludedDefender: false,
            installedAt: "2026-12-15T12:00:00Z",
            fileCount: 12,
          },
        ],
      }),
    });
    expect(installed).not.toContain("Link to Redline");

    const running = render({
      findings: found,
      onLinkDetected: () => {},
      snapshot: snapshot({ gameRunning: true }),
    });
    expect(running).toContain("Close the game to link these.");
    expect(running).toMatch(/<button[^>]*disabled[^>]*>/);
  });

  it("shows the one-line reason after a link did not go through, and its busy state", () => {
    const html = render({
      findings: found,
      onLinkDetected: () => {},
      linkingId: "slythixx.melonloader",
      linkMessage: "Couldn't link these files.",
    });
    expect(html).toContain("Couldn&#x27;t link these files.");
    expect(html).toContain("Linking");
  });

  it("shows the copyable Steam launch options line only when it is given", () => {
    const line = 'WINEDLLOVERRIDES="version=n,b;dxgi=n,b" %command%';
    const html = render({ launchOptions: line });
    expect(html).toContain("Steam &gt; game &gt; Properties &gt; Launch Options");
    expect(html).toContain("WINEDLLOVERRIDES=&quot;version=n,b;dxgi=n,b&quot; %command%");
    expect(html).toContain("Copy");
    expect(html).not.toMatch(/applied|added for you|set for you/i);
    expect(render()).not.toContain("Launch Options");
  });
});
