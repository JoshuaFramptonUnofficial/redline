import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CatalogueStatus } from "@/bridge/types";
import type {
  CatalogueListing,
  CatalogueVersion,
  NewsPost,
} from "@/catalogue/types";
import { HomePage, type HomePageProps } from "./home-page";

const BUILD = 27174492;

function makeVersion(
  overrides: Partial<CatalogueVersion> = {},
): CatalogueVersion {
  return {
    version: "1.0.0",
    gameBuild: BUILD,
    date: "2026-12-01",
    notes: "Release notes",
    bundleSha256: "a".repeat(64),
    sizeBytes: 1024 * 1024,
    fileUrl: "https://files.wotwmods.download/mods/example/1.0.0.wotwmod",
    fallbackUrl: null,
    pulled: null,
    notWorkingOn: [],
    ...overrides,
  };
}

function makeListing(
  overrides: Partial<CatalogueListing> = {},
): CatalogueListing {
  return {
    id: "example.mod",
    kind: "mod",
    category: "creature",
    title: "Example Mod",
    creator: "Creator",
    description: "Description",
    coOwners: [],
    screenshots: ["https://files.wotwmods.download/pics/example.mod/1.webp"],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [makeVersion()],
    ...overrides,
  };
}

function makePost(overrides: Partial<NewsPost> = {}): NewsPost {
  return {
    id: "post-1",
    title: "Update",
    date: "2026-12-01",
    picture: "https://files.wotwmods.download/pics/news/1.webp",
    body: "Body.",
    ...overrides,
  };
}

function makeCatalogueStatus(
  listings: CatalogueListing[],
  news: NewsPost[],
): CatalogueStatus {
  return {
    state: "verified",
    catalogue: {
      schemaVersion: 1,
      generatedAt: "2026-12-20T12:00:00Z",
      number: 1,
      status: [],
      builds: [{ build: BUILD, date: "2026-12-01", label: null }],
      listings,
      news,
    },
  };
}

function renderHome(overrides: Partial<HomePageProps> = {}): string {
  const props: HomePageProps = {
    catalogueStatus: makeCatalogueStatus([], []),
    installedEntries: [],
    installedById: new Map(),
    installing: {},
    gameBuild: BUILD,
    gameRunning: false,
    favourites: new Set<string>(),
    onOpenListing: () => {},
    onOpenNews: () => {},
    onBrowse: () => {},
    onToggleMod: () => {},
    onUpdateMod: () => {},
    onToggleFavourite: () => {},
    onRetryCatalogue: () => {},
    ...overrides,
  };
  return renderToStaticMarkup(createElement(HomePage, props));
}

describe("HomePage: News + Featured 50/50 layout", () => {
  it("renders News (left) and Featured (right) side-by-side with uncondensed featured tile and newest-first scrollable news", () => {
    const featuredListing = makeListing({
      id: "spotlight.mod",
      title: "Project 05 Spotlight",
      creator: "Joshua",
      labels: ["featured"],
      versions: [makeVersion({ version: "2.4.0", date: "2026-12-18" })],
    });
    const otherFeatured = makeListing({
      id: "second.featured",
      title: "Lower Ranked Featured",
      creator: "OtherCreator",
      labels: ["featured"],
      versions: [makeVersion({ version: "1.1.0", date: "2026-12-10" })],
    });
    const news: NewsPost[] = [
      makePost({ id: "old", title: "Oldest Announcement", date: "2026-10-01" }),
      makePost({ id: "newest", title: "Newest Release Note", date: "2026-12-20" }),
      makePost({ id: "mid", title: "Mid-Month Patch", date: "2026-11-15" }),
    ];

    const html = renderHome({
      catalogueStatus: makeCatalogueStatus([featuredListing, otherFeatured], news),
      downloadCounts: {
        "spotlight.mod": { total: 5_000, recent7d: 500 },
        "second.featured": { total: 100, recent7d: 10 },
      },
    });

    // 50/50 split container with both News and Featured sections side-by-side.
    expect(html).toContain("lg:grid-cols-2");
    expect(html).toContain('aria-label="News"');
    expect(html).toContain('aria-label="Featured"');
    expect(html.indexOf('aria-label="News"')).toBeLessThan(
      html.indexOf('aria-label="Featured"'),
    );

    // News renders all posts newest-first in a scrollable list.
    expect(html).toContain("data-home-news-list");
    expect(html).toContain("overflow-y-auto");
    const newestIdx = html.indexOf("Newest Release Note");
    const midIdx = html.indexOf("Mid-Month Patch");
    const oldestIdx = html.indexOf("Oldest Announcement");
    expect(newestIdx).toBeGreaterThan(-1);
    expect(midIdx).toBeGreaterThan(newestIdx);
    expect(oldestIdx).toBeGreaterThan(midIdx);

    // Featured displays ONLY the single top-ranked featured mod, uncondensed (full Tile with title, creator, gold Featured badge).
    const featuredSectionStart = html.indexOf('aria-label="Featured"');
    const trendingSectionStart = html.indexOf('aria-label="Trending"');
    const featuredSlice = html.slice(featuredSectionStart, trendingSectionStart);

    expect(featuredSlice).toContain("Project 05 Spotlight");
    expect(featuredSlice).toContain("Joshua");
    expect(featuredSlice).toContain('data-listing-label="featured"');
    expect(featuredSlice).toContain("Featured");
    expect(featuredSlice).not.toContain("Lower Ranked Featured");
    // Uncondensed Tile renders a single <article> with aspect-video hero artwork and full normal-tile title/creator overlay.
    expect(featuredSlice.match(/<article\b/g)).toHaveLength(1);
    expect(featuredSlice).toContain("aspect-video");

    // When the featured mod is installed, its version and toggle switch render in the normal Tile hover strip.
    const installedHtml = renderHome({
      catalogueStatus: makeCatalogueStatus([featuredListing], news),
      installedById: new Map([
        [
          "spotlight.mod",
          {
            id: "spotlight.mod",
            displayName: "Project 05 Spotlight",
            version: "2.4.0",
            author: "Joshua",
            slot: "creature",
            enabled: true,
            scanned: true,
            sizeBytes: 4096,
            isFolder: false,
            listingId: "spotlight.mod",
            matchedVersion: "2.4.0",
            pulled: null,
          },
        ],
      ]),
    });
    const installedFeaturedSlice = installedHtml.slice(
      installedHtml.indexOf('aria-label="Featured"'),
      installedHtml.indexOf('aria-label="Trending"'),
    );
    expect(installedFeaturedSlice).toContain("2.4.0");
    expect(installedFeaturedSlice).toContain('role="switch"');
  });

  it("shows a subtle 'No news yet.' card to keep the 50/50 split balanced when a mod is featured with no news", () => {
    const featuredListing = makeListing({
      id: "spotlight.mod",
      title: "Only Featured Mod",
      labels: ["featured"],
    });

    const html = renderHome({
      catalogueStatus: makeCatalogueStatus([featuredListing], []),
    });

    expect(html).toContain("lg:grid-cols-2");
    expect(html).toContain('aria-label="News"');
    expect(html).toContain("No news yet.");
    expect(html).toContain('aria-label="Featured"');
    expect(html).toContain("Only Featured Mod");
  });

  it("hides the Featured column when no listing is featured while still rendering News", () => {
    const regularListing = makeListing({ id: "regular.mod", title: "Regular Mod" });
    const news = [makePost({ id: "p1", title: "Launcher News", date: "2026-12-20" })];

    const html = renderHome({
      catalogueStatus: makeCatalogueStatus([regularListing], news),
    });

    expect(html).toContain('aria-label="News"');
    expect(html).toContain("Launcher News");
    expect(html).not.toContain('aria-label="Featured"');
    expect(html).not.toContain("lg:grid-cols-2");
  });
});
