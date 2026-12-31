import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { InstalledModInfo, PausedDownloadInfo } from "@/bridge/types";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import {
  DownloadActionControls,
  ModPage,
  type ModInstalledState,
  type ModPageProps,
} from "./mod-page";

const BUILD = 27174492;

function version(overrides: Partial<CatalogueVersion> = {}): CatalogueVersion {
  return {
    version: "1.0.0",
    gameBuild: BUILD,
    date: "2026-12-01",
    notes: "",
    bundleSha256: "a".repeat(64),
    sizeBytes: 5 * 1024 * 1024 * 1024,
    fileUrl: "https://files.wotwmods.download/x",
    fallbackUrl: null,
    pulled: null,
    notWorkingOn: [],
    ...overrides,
  };
}

function listing(overrides: Partial<CatalogueListing> = {}): CatalogueListing {
  return {
    id: "example.mod",
    kind: "mod",
    category: "creature",
    title: "Example Mod",
    creator: "Creator",
    description: "About text.",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [version()],
    ...overrides,
  };
}

const skin = listing({
  id: "ztmy.skin",
  title: "Correa Tripod Skin",
  packOnly: true,
});
const horns = listing({
  id: "ztmy.horns",
  title: "Correa Uberpod Horns",
  packOnly: true,
});
const extra = listing({
  id: "ztmy.extra",
  title: "Extra Decals",
  packOnly: true,
});
const pack = listing({
  id: "ztmy.correa",
  kind: "pack",
  title: "Correa Tripod 1906",
  parts: [
    { modId: "ztmy.skin", required: true },
    { modId: "ztmy.horns", required: true },
    { modId: "ztmy.extra", required: false },
  ],
});
const all = [pack, skin, horns, extra];

function disk(id: string): InstalledModInfo {
  return {
    id,
    displayName: id,
    version: "1.0.0",
    author: "",
    slot: "tripod",
    enabled: true,
    scanned: false,
    sizeBytes: 1,
    isFolder: false,
  };
}

const INSTALLED: ModInstalledState = {
  version: "1.0.0",
  on: true,
  scanned: false,
  updateWaiting: false,
  gameRunning: false,
};

function render(
  props: Partial<ModPageProps> & { listing: CatalogueListing },
): string {
  const full: ModPageProps = {
    allListings: all,
    gameBuild: BUILD,
    favourite: false,
    onBack: () => {},
    onToggleFavourite: () => {},
    onOpenListing: () => {},
    ...props,
  };
  return renderToStaticMarkup(createElement(ModPage, full));
}

describe("the mod page of an installed pack", () => {
  it("warns about a missing required part, names it, and offers to install what is missing", () => {
    const html = render({
      listing: pack,
      installed: INSTALLED,
      installedById: new Map([["ztmy.skin", disk("ztmy.skin")]]),
      onInstallPack: vi.fn(),
    });
    expect(html).toContain("Missing parts of this mod");
    expect(html).toContain("Correa Uberpod Horns");
    expect(html).toContain("Install missing parts");
    // Only the required part that is missing is named in the notice: not the skin that is
    // here, and not the optional decals that were never chosen.
    const notice = html.slice(
      html.indexOf("Missing parts of this mod"),
      html.indexOf("Install missing parts"),
    );
    expect(notice).toContain("Correa Uberpod Horns");
    expect(notice).not.toContain("Correa Tripod Skin");
    expect(notice).not.toContain("Extra Decals");
  });

  it("says nothing when only an optional part is absent", () => {
    const html = render({
      listing: pack,
      installed: INSTALLED,
      installedById: new Map([
        ["ztmy.skin", disk("ztmy.skin")],
        ["ztmy.horns", disk("ztmy.horns")],
      ]),
      onInstallPack: vi.fn(),
    });
    expect(html).not.toContain("Missing parts of this mod");
    expect(html).not.toContain("Install missing parts");
  });

  it("shows no missing-parts warning on a pack that is not installed", () => {
    const html = render({
      listing: pack,
      installed: null,
      installedById: new Map(),
      onInstallPack: vi.fn(),
    });
    expect(html).not.toContain("Missing parts of this mod");
  });
});

describe("Enable all and Disable all on a pack's page", () => {
  const parts = new Map([
    ["ztmy.skin", disk("ztmy.skin")],
    ["ztmy.horns", disk("ztmy.horns")],
  ]);
  /** The opening tag of the button with this label, to read its `disabled` attribute. */
  function buttonTag(html: string, label: string): string {
    const at = html.indexOf(`>${label}</span>`);
    expect(at).toBeGreaterThan(-1);
    const start = html.lastIndexOf("<button", at);
    return html.slice(start, html.indexOf(">", start) + 1);
  }
  const isDisabled = (tag: string) => tag.includes(' disabled=""');
  const act = { onEnableAllPack: vi.fn(), onDisableAllPack: vi.fn() };

  it("are both live while the parts are partly on, even with only some parts installed", () => {
    const partly = render({
      listing: pack,
      installed: { ...INSTALLED, on: false, anyOn: true },
      installedById: new Map([["ztmy.skin", disk("ztmy.skin")]]),
      ...act,
    });
    expect(isDisabled(buttonTag(partly, "Enable all"))).toBe(false);
    expect(isDisabled(buttonTag(partly, "Disable all"))).toBe(false);
    // The missing-parts notice sits next to them.
    expect(partly).toContain("Missing parts of this mod");
  });

  it("dims Enable all when every installed part is already on", () => {
    const html = render({
      listing: pack,
      installed: { ...INSTALLED, on: true, anyOn: true },
      installedById: parts,
      ...act,
    });
    expect(isDisabled(buttonTag(html, "Enable all"))).toBe(true);
    expect(isDisabled(buttonTag(html, "Disable all"))).toBe(false);
  });

  it("dims Disable all when no installed part is on", () => {
    const html = render({
      listing: pack,
      installed: { ...INSTALLED, on: false, anyOn: false },
      installedById: parts,
      ...act,
    });
    expect(isDisabled(buttonTag(html, "Enable all"))).toBe(false);
    expect(isDisabled(buttonTag(html, "Disable all"))).toBe(true);
  });

  it("are not on a pack with nothing installed", () => {
    const html = render({
      listing: pack,
      installed: null,
      installedById: new Map(),
      ...act,
    });
    expect(html).not.toContain("Enable all");
    expect(html).not.toContain("Disable all");
  });
});

describe("the mod page of a pack-only part", () => {
  it("offers no Install, says it comes with its pack, and names the pack", () => {
    const html = render({
      listing: skin,
      installed: null,
      onInstall: vi.fn(),
      onInstallPack: vi.fn(),
    });
    expect(html).toContain("Part of a pack");
    expect(html).toContain("Comes with");
    expect(html).toContain("Correa Tripod 1906");
    expect(html).toContain("Install the pack to get this mod.");
    expect(html).not.toMatch(/>Install</);
  });

  it("keeps the part's switch but hides Update", () => {
    const html = render({
      listing: skin,
      installed: { ...INSTALLED, updateWaiting: true },
      onUpdate: vi.fn(),
      onToggle: vi.fn(),
      onInstall: vi.fn(),
    });
    expect(html).not.toContain(">Update<");
    expect(html).toContain('role="switch"');
  });
});

describe("a version pulled as unsafe", () => {
  it("is said plainly on the page of an installed copy", () => {
    const html = render({
      listing: listing(),
      installed: { ...INSTALLED, pulledUnsafe: true },
    });
    expect(html).toContain("This version was pulled as unsafe.");
  });
});

describe("who made it", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, "");

  it("names the owner and every co-owner, each in bold", () => {
    const html = render({ listing: listing({ creator: "Ann", coOwners: ["Ben"] }) });
    expect(text(html)).toContain("Creators: Ann &amp; Ben");
    expect(html).toMatch(/<strong[^>]*>Ann<\/strong>/);
    expect(html).toMatch(/<strong[^>]*>Ben<\/strong>/);
  });

  it("says Creator for one", () => {
    expect(text(render({ listing: listing({ creator: "Ann" }) }))).toContain("Creator: Ann");
  });
});

describe("a mod Redline does not know", () => {
  it("shows the file's own words and author, never the store's", () => {
    const local = listing({
      id: "local.mod",
      title: "Edited Skin",
      creator: "Unknown mod",
      description:
        "Redline doesn't know this file: it matches no mod in the mods list.",
    });
    const html = render({
      listing: local,
      localOnly: true,
      localAuthor: "Somebody",
      installed: INSTALLED,
    });
    expect(html).toContain("Unknown mod");
    expect(html).toContain("Author (from the file)");
    expect(html).toContain("Somebody");
  });
});

describe("a Tool on Linux", () => {
  const tool = listing({ id: "example.tool", kind: "tool", title: "Example Tool" });

  it("shows Windows only in place of Install", () => {
    const html = render({ listing: tool, windowsOnly: true, onInstall: vi.fn() });
    expect(html).toContain("Windows only");
    expect(html).not.toContain(">Install<");
  });

  it("shows Windows only in place of Open when it is somehow installed", () => {
    const html = render({ listing: tool, windowsOnly: true, installed: INSTALLED });
    expect(html).toContain("Windows only");
    expect(html).not.toContain(">Open<");
  });

  it("keeps Install on Windows, and does not touch a mod on Linux", () => {
    expect(render({ listing: tool, onInstall: vi.fn() })).not.toContain("Windows only");
    expect(render({ listing: skin, windowsOnly: true, onInstall: vi.fn() })).not.toContain(
      "Windows only",
    );
  });
});

describe("cross-creator pack part attribution", () => {
  const sameCreatorPart = listing({
    id: "05-base",
    title: "05 Base Model",
    creator: "  creator a  ",
    packOnly: true,
  });
  const otherCreatorPart = listing({
    id: "05-cyan-hud",
    title: "Cyan HUD",
    creator: "ztmy",
  });
  const mixedPack = listing({
    id: "05-faithful",
    kind: "pack",
    title: "05 Faithful",
    creator: "Creator A",
    parts: [
      { modId: "05-base", required: true },
      { modId: "05-cyan-hud", required: false },
    ],
  });

  it("shows 'by <creator>' only when a part's creator differs from the pack's creator", () => {
    const html = render({
      listing: mixedPack,
      allListings: [mixedPack, sameCreatorPart, otherCreatorPart],
      initialTab: "pack",
    });
    expect(html).toContain("05 Base Model");
    expect(html).toContain("Cyan HUD");
    expect(html).toContain("by ztmy");
    expect(html).not.toMatch(/by\s+creator a/i);
  });
});

describe("optional Source code button", () => {
  it("renders a Source code button next to Report and Favourite when sourceUrl is set", () => {
    const withSource = listing({
      sourceUrl: "https://github.com/JoshuaFramptonUnofficial/05-revive",
    });
    const html = render({
      listing: withSource,
      onReportBug: vi.fn(),
      onOpenSourceCode: vi.fn(),
    });
    expect(html).toContain("Source code");
    expect(html.indexOf("Source code")).toBeLessThan(html.indexOf("Report a bug"));

    const withoutSource = render({
      listing: listing(),
      onReportBug: vi.fn(),
      onOpenSourceCode: vi.fn(),
    });
    expect(withoutSource).not.toContain("Source code");

    const localOnly = render({
      listing: withSource,
      localOnly: true,
      onOpenSourceCode: vi.fn(),
    });
    expect(localOnly).not.toContain("Source code");
  });
});

describe("download pause and resume controls", () => {
  const GIB = 1024 * 1024 * 1024;

  function findClickableByText(node: ReactNode, target: string): (() => void) | null {
    if (!node) return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findClickableByText(child, target);
        if (hit) return hit;
      }
      return null;
    }
    if (!isValidElement(node)) return null;
    const props = node.props as {
      children?: ReactNode;
      onClick?: () => void;
      label?: string;
      "aria-label"?: string;
    };
    if (
      typeof props.onClick === "function" &&
      (props.label === target ||
        props["aria-label"] === target ||
        props.children === target)
    ) {
      return props.onClick;
    }
    return findClickableByText(props.children, target);
  }

  it("shows Pause and Cancel controls while downloading and invokes callbacks", () => {
    const onPauseInstall = vi.fn();
    const onCancelInstall = vi.fn();
    const props: ModPageProps = {
      listing: listing(),
      allListings: all,
      gameBuild: BUILD,
      favourite: false,
      onBack: () => {},
      onToggleFavourite: () => {},
      onOpenListing: () => {},
      installing: {
        modId: "example.mod",
        stage: "downloading",
        percent: 42,
        bytesDone: Math.round(1.2 * GIB),
        bytesTotal: Math.round(2.8 * GIB),
      },
      onPauseInstall,
      onCancelInstall,
    };

    const html = renderToStaticMarkup(createElement(ModPage, props));
    expect(html).toContain("Downloading");
    expect(html).toContain("42% (1.2 GB / 2.8 GB)");
    expect(html).toContain("Pause");
    expect(html).toContain('aria-label="Cancel install"');

    // Verify Pause button is hidden during post-download stages (e.g. verifying).
    const verifyingHtml = render({
      listing: listing(),
      installing: {
        modId: "example.mod",
        stage: "verifying",
        percent: 100,
      },
      onPauseInstall,
      onCancelInstall,
    });
    expect(verifyingHtml).toContain("Checking");
    expect(verifyingHtml).not.toContain(">Pause<");

    // Verify callback wiring directly via the pure DownloadActionControls element tree.
    const tree = DownloadActionControls({
      installing: props.installing,
      onPauseInstall,
      onCancelInstall,
    });
    const pauseClick = findClickableByText(tree, "Pause");
    const cancelClick = findClickableByText(tree, "Cancel install");
    expect(pauseClick).toBeTypeOf("function");
    expect(cancelClick).toBeTypeOf("function");
    pauseClick?.();
    cancelClick?.();
    expect(onPauseInstall).toHaveBeenCalledTimes(1);
    expect(onCancelInstall).toHaveBeenCalledTimes(1);
  });

  it("shows paused summary with Resume and Cancel controls when pausedDownload is set", () => {
    const onResumeInstall = vi.fn();
    const onCancelInstall = vi.fn();
    const pausedDownload: PausedDownloadInfo = {
      listingId: "example.mod",
      version: "1.0.0",
      expectedSha256: "a".repeat(64),
      totalBytes: Math.round(2.8 * GIB),
      downloadedBytes: Math.round(1.2 * GIB),
      percent: 42,
      kind: "mod",
    };

    const html = render({
      listing: listing(),
      pausedDownload,
      onResumeInstall,
      onCancelInstall,
    });
    expect(html).toContain("Paused · 42% (1.2 GB / 2.8 GB)");
    expect(html).toContain("Resume");
    expect(html).toContain('aria-label="Cancel download"');
    expect(html).not.toContain(">Install<");

    const tree = DownloadActionControls({
      pausedDownload,
      onResumeInstall,
      onCancelInstall,
    });
    const resumeClick = findClickableByText(tree, "Resume");
    const cancelClick = findClickableByText(tree, "Cancel download");
    expect(resumeClick).toBeTypeOf("function");
    expect(cancelClick).toBeTypeOf("function");
    resumeClick?.();
    cancelClick?.();
    expect(onResumeInstall).toHaveBeenCalledTimes(1);
    expect(onCancelInstall).toHaveBeenCalledTimes(1);
  });
});
