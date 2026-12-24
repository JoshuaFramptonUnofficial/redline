import { describe, expect, it } from "vitest";
import { validateCatalogue } from "./validate";

// Builds a fresh, valid catalogue on every call so each test can break its
// own copy. Typed as Catalogue so the sample itself is checked by tsc.
function sampleCatalogue() {
  const version = {
    version: "1.2.0",
    gameBuild: 43,
    date: "2026-11-02T09:00:00Z",
    notes: "Fixes a crash on launch.",
    bundleSha256: "a".repeat(64),
    sizeBytes: 4823104,
    fileUrl: "https://example.com/files/core-1.2.0.bundle",
    fallbackUrl: "https://mirror.example.com/core-1.2.0.bundle",
    pulled: null,
    notWorkingOn: [40, 41],
  };
  return {
    schemaVersion: 1,
    generatedAt: "2026-12-13T12:00:00Z",
    number: 7,
    status: [
      { level: "info", message: "Scheduled maintenance on Sunday.", until: "2026-12-14T00:00:00Z" },
      { level: "warning", message: "Server 2 is slow today.", until: null },
      { level: "critical", message: "Build 43 breaks saves.", until: null },
    ],
    news: [
      {
        id: "winter-update",
        title: "The winter update is here",
        date: "2026-12-01",
        picture: "https://example.com/pictures/winter.jpg",
        body: "Read all about it.",
      },
      {
        id: "jam-results",
        title: "Mod jam results",
        date: "2026-11-20",
        picture: null,
        body: "Congratulations to everyone.",
      },
    ],
    builds: [
      { build: 42, date: "2026-06-10", label: null },
      { build: 43, date: "2026-10-01", label: "Autumn balance pass" },
    ],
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
        versions: [{ ...version }],
      },
      {
        id: "example-extra",
        kind: "mod",
        category: "content",
        title: "Example Extra",
        creator: "A. Creator",
        description: "An add-on content mod.",
        coOwners: ["B. Owner"],
        screenshots: ["https://example.com/pictures/one.png", "https://example.com/pictures/two.png"],
        parts: [],
        addons: [],
        donationLink: "https://example.com/donate",
        brokenForBuilds: [41],
        versions: [{ ...version, version: "0.9.1", pulled: "unsafe" }],
      },
      {
        id: "example-pack",
        kind: "pack",
        category: "collections",
        title: "Example Pack",
        creator: "C. Curator",
        description: "Two mods in one install.",
        coOwners: [],
        screenshots: [],
        parts: [
          { modId: "example-core", required: true },
          { modId: "example-extra", required: false },
        ],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [],
      },
      {
        id: "example-tool",
        kind: "tool",
        category: "utilities",
        title: "Example Tool",
        creator: "D. Maker",
        description: "Edits save files.",
        coOwners: [],
        screenshots: [],
        parts: [],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [{ ...version, version: "3.0.0", sizeBytes: 910_000, startFile: "tool.exe" }],
      },
      {
        id: "example-toolkit",
        kind: "tool",
        category: "utilities",
        title: "Example Toolkit",
        creator: "D. Maker",
        description: "Named no start file.",
        coOwners: [],
        screenshots: [],
        parts: [],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [{ ...version, version: "1.0.0", sizeBytes: 400_000, startFile: null }],
      },
      {
        id: "example-launcher",
        kind: "tool",
        category: "utilities",
        title: "Example Launcher",
        creator: "E. Builder",
        description: "Has no startFile field at all.",
        coOwners: [],
        screenshots: [],
        parts: [],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [{ ...version, version: "2.2.0", sizeBytes: 300_000 }],
      },
    ],
  };
}

describe("validateCatalogue", () => {
  it("accepts a full catalogue", () => {
    const catalogue = validateCatalogue(sampleCatalogue());
    expect(catalogue.number).toBe(7);
    expect(catalogue.listings).toHaveLength(6);
    expect(catalogue.listings[3].versions[0].startFile).toBe("tool.exe");
    expect(catalogue.listings[4].versions[0].startFile).toBeNull();
    expect("startFile" in catalogue.listings[5].versions[0]).toBe(false);
    expect(catalogue.listings[1].versions[0].pulled).toBe("unsafe");
  });

  it("throws with the field's path when a required field is missing", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    delete listing.title;
    expect(() => validateCatalogue(sample)).toThrowError(/listings\[0\]\.title/);
  });

  it("throws naming the expected values when an enum value is wrong", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    listing.kind = "theme";
    expect(() => validateCatalogue(sample)).toThrowError(
      'kind: expected "mod", "pack", "tool" or "overlay"',
    );
  });

  it("accepts unknown extra fields anywhere", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    sample.soon = { something: "new" };
    const listing = (sample.listings as Record<string, unknown>[])[0];
    listing.future = true;
    (listing.versions as Record<string, unknown>[])[0].changelog = ["entry"];
    expect(() => validateCatalogue(sample)).not.toThrow();
  });

  it("throws when number is below 1", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    sample.number = 0;
    expect(() => validateCatalogue(sample)).toThrowError(/number/);
  });

  it("throws on a negative integer", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    (listing.versions as Record<string, unknown>[])[0].sizeBytes = -5;
    expect(() => validateCatalogue(sample)).toThrowError(
      /listings\[0\]\.versions\[0\]\.sizeBytes/,
    );
  });

  it("throws on more than 8 screenshots", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    listing.screenshots = Array.from({ length: 9 }, (_, i) => `https://example.com/${i}.png`);
    expect(() => validateCatalogue(sample)).toThrowError(/listings\[0\]\.screenshots/);
  });

  it("accepts an overlay version with signaturePaths and the same catalogue without them", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    listing.kind = "overlay";
    const version = (listing.versions as Record<string, unknown>[])[0];
    // An old catalogue has no signaturePaths at all.
    expect(() => validateCatalogue(sample)).not.toThrow();
    expect("signaturePaths" in validateCatalogue(sample).listings[0].versions[0]).toBe(false);

    version.signaturePaths = ["version.dll", "melonloader/dependencies/core.dll"];
    const parsed = validateCatalogue(sample);
    expect(parsed.listings[0].versions[0].signaturePaths).toEqual([
      "version.dll",
      "melonloader/dependencies/core.dll",
    ]);
    version.signaturePaths = [];
    expect(() => validateCatalogue(sample)).not.toThrow();
  });

  it("refuses signaturePaths that break the limits", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    const version = (listing.versions as Record<string, unknown>[])[0];
    const bad: unknown[] = [
      "not-an-array",
      Array.from({ length: 65 }, (_, i) => `f${i}.dll`),
      ["Upper.dll"],
      ["a\\b.dll"],
      ["../escape.dll"],
      ["/abs.dll"],
      ["a//b.dll"],
      ["c:/x.dll"],
      ["trailing/"],
      [""],
      ["x".repeat(261)],
      [5],
    ];
    for (const value of bad) {
      version.signaturePaths = value;
      expect(() => validateCatalogue(sample), JSON.stringify(value).slice(0, 40)).toThrowError(
        /listings\[0\]\.versions\[0\]\.signaturePaths/,
      );
    }
    version.signaturePaths = Array.from({ length: 64 }, (_, i) => `f${i}.dll`);
    expect(() => validateCatalogue(sample)).not.toThrow();
  });

  it("accepts packOnly as a boolean, and a catalogue without it", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    expect(validateCatalogue(sample).listings[0].packOnly).toBeUndefined();
    listing.packOnly = true;
    expect(validateCatalogue(sample).listings[0].packOnly).toBe(true);
    listing.packOnly = false;
    expect(() => validateCatalogue(sample)).not.toThrow();
    for (const bad of ["true", 1, null]) {
      listing.packOnly = bad;
      expect(() => validateCatalogue(sample), String(bad)).toThrowError(/listings\[0\]\.packOnly/);
    }
  });

  it("accepts optional labels as an array of non-empty strings, and a catalogue without them", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    expect(validateCatalogue(sample).listings[0].labels).toBeUndefined();

    listing.labels = ["featured", "testing", "updated", "future-badge"];
    expect(validateCatalogue(sample).listings[0].labels).toEqual([
      "featured",
      "testing",
      "updated",
      "future-badge",
    ]);

    listing.labels = [];
    expect(validateCatalogue(sample).listings[0].labels).toEqual([]);

    for (const bad of ["featured", 123, null, [""], ["   "], ["featured", ""], [42]]) {
      listing.labels = bad;
      expect(() => validateCatalogue(sample), JSON.stringify(bad)).toThrowError(
        /listings\[0\]\.labels/,
      );
    }
  });

  it("accepts a listing video, with or without a thumbnail, and a catalogue without one", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    expect(validateCatalogue(sample).listings[0].video).toBeUndefined();

    listing.video = {
      youtubeId: "dQw4w9WgXcQ",
      title: "A trailer",
      thumbnail: "https://files.wotwmods.download/pics/ironclad.tripod/video.webp",
    };
    expect(validateCatalogue(sample).listings[0].video?.youtubeId).toBe("dQw4w9WgXcQ");
    listing.video = { youtubeId: "a_b-c1D2e3F", title: null, thumbnail: null };
    expect(() => validateCatalogue(sample)).not.toThrow();
  });

  it("refuses a video with a bad id or a thumbnail from another host", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    const goodThumb = "https://files.wotwmods.download/pics/ironclad.tripod/video.webp";
    const bad: [Record<string, unknown> | string | null, RegExp][] = [
      [{ youtubeId: "short", title: null, thumbnail: null }, /video\.youtubeId/],
      [{ youtubeId: "dQw4w9WgXcQx", title: null, thumbnail: null }, /video\.youtubeId/],
      [{ youtubeId: "dQw4w9WgXc!", title: null, thumbnail: null }, /video\.youtubeId/],
      [{ youtubeId: "dQw4w9WgXc\n", title: null, thumbnail: null }, /video\.youtubeId/],
      [{ youtubeId: 12345678901, title: null, thumbnail: null }, /video\.youtubeId/],
      [
        { youtubeId: "dQw4w9WgXcQ", title: null, thumbnail: "https://i.ytimg.com/vi/x/hqdefault.jpg" },
        /video\.thumbnail/,
      ],
      [
        {
          youtubeId: "dQw4w9WgXcQ",
          title: null,
          thumbnail: "https://files.wotwmods.download.evil.example/pics/a/video.webp",
        },
        /video\.thumbnail/,
      ],
      [{ youtubeId: "dQw4w9WgXcQ", title: null, thumbnail: goodThumb + "?x=1" }, /video\.thumbnail/],
      [{ youtubeId: "dQw4w9WgXcQ", title: null, thumbnail: goodThumb.replace("https", "http") }, /video\.thumbnail/],
      [{ youtubeId: "dQw4w9WgXcQ", title: 5, thumbnail: null }, /video\.title/],
      ["https://www.youtube.com/watch?v=dQw4w9WgXcQ", /listings\[0\]\.video/],
      [null, /listings\[0\]\.video/],
    ];
    for (const [value, pattern] of bad) {
      listing.video = value;
      expect(() => validateCatalogue(sample), JSON.stringify(value).slice(0, 60)).toThrowError(pattern);
    }
  });

  it("accepts optional sourceUrl on allowlisted HTTPS hosts and rejects unsafe links", () => {
    const sample = sampleCatalogue() as unknown as Record<string, unknown>;
    const listing = (sample.listings as Record<string, unknown>[])[0];
    expect(validateCatalogue(sample).listings[0].sourceUrl).toBeUndefined();

    listing.sourceUrl = null;
    expect(validateCatalogue(sample).listings[0].sourceUrl).toBeNull();

    for (const valid of [
      "https://github.com/JoshuaFramptonUnofficial/05-revive",
      "https://www.github.com/acme/mod",
      "https://gitlab.com/acme/sub/mod",
      "https://www.gitlab.com/acme/mod",
      "https://codeberg.org/acme/mod",
    ]) {
      listing.sourceUrl = valid;
      expect(validateCatalogue(sample).listings[0].sourceUrl).toBe(valid);
    }

    for (const bad of [
      "",
      "http://github.com/acme/mod",
      "https://github.com",
      "https://github.com/",
      "https://evil.example/acme/mod",
      "https://github.com.evil.example/acme/mod",
      "https://github.com@evil.example/acme/mod",
      "https://github.com:8443/acme/mod",
      "https://github.com/acme/../secret",
      "https://github.com/acme/mod with spaces",
      123,
    ]) {
      listing.sourceUrl = bad;
      expect(() => validateCatalogue(sample), JSON.stringify(bad)).toThrowError(
        /listings\[0\]\.sourceUrl/,
      );
    }
  });
});
