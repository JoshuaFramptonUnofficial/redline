import { describe, expect, it } from "vitest";
import type { InstalledModInfo } from "@/bridge/types";
import {
  buildHashIndex,
  isUnknownMod,
  matchInstalledMod,
  resolveInstalledMod,
} from "./installed-match";
import type { CatalogueListing, CatalogueVersion } from "./types";

const HASH_OLD = "1".repeat(64);
const HASH_NEW = "2".repeat(64);
const HASH_OTHER = "3".repeat(64);

function version(v: string, bundleSha256: string, extra: Partial<CatalogueVersion> = {}) {
  return {
    version: v,
    gameBuild: 27174492,
    date: "2026-12-01",
    notes: "",
    bundleSha256,
    sizeBytes: 1,
    fileUrl: "https://files.wotwmods.download/x",
    fallbackUrl: null,
    pulled: null,
    notWorkingOn: [],
    ...extra,
  } satisfies CatalogueVersion;
}

function listing(id: string, versions: CatalogueVersion[], kind: "mod" | "pack" | "tool" = "mod") {
  return {
    id,
    kind,
    category: "creature",
    title: id,
    creator: "Creator",
    description: "",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions,
  } satisfies CatalogueListing;
}

function onDisk(overrides: Partial<InstalledModInfo> = {}): InstalledModInfo {
  return {
    id: "a.mod",
    displayName: "A Mod",
    version: "9.9.9",
    author: "Whoever",
    slot: "tripod",
    enabled: false,
    scanned: false,
    sizeBytes: 10,
    isFolder: false,
    sha256: HASH_NEW,
    hashPending: false,
    ...overrides,
  };
}

const listings = [
  listing("a.mod", [version("1.0.0", HASH_OLD), version("2.0.0", HASH_NEW)]),
  listing("b.mod", [version("1.0.0", HASH_OTHER)]),
];
const index = buildHashIndex(listings);

describe("matching an installed file to the catalogue", () => {
  it("matches the exact hash and says which version the file is", () => {
    const match = matchInstalledMod(onDisk({ sha256: HASH_OLD }), index);
    expect(match?.listing.id).toBe("a.mod");
    expect(match?.version.version).toBe("1.0.0");

    const item = resolveInstalledMod(onDisk({ sha256: HASH_OLD }), index);
    expect(item.listingId).toBe("a.mod");
    expect(item.matchedVersion).toBe("1.0.0");
    // The version shown is the catalogue's, whatever the file's mod.json says.
    expect(item.version).toBe("1.0.0");
    expect(isUnknownMod(item)).toBe(false);
  });

  it("is case-insensitive about the hash", () => {
    const item = resolveInstalledMod(onDisk({ sha256: HASH_NEW.replace(/2/g, "2").toUpperCase() }), index);
    expect(item.listingId).toBe("a.mod");
    const letters = "ab".repeat(32);
    const lettered = buildHashIndex([listing("c.mod", [version("1.0.0", letters)])]);
    expect(
      matchInstalledMod(onDisk({ id: "c.mod", sha256: letters.toUpperCase() }), lettered)?.listing
        .id,
    ).toBe("c.mod");
  });

  it("calls a file with a hash nobody published an unknown mod, with its own name and version", () => {
    const item = resolveInstalledMod(onDisk({ sha256: "f".repeat(64) }), index);
    expect(item.listingId).toBeNull();
    expect(item.matchedVersion).toBeNull();
    expect(item.version).toBe("9.9.9");
    expect(item.displayName).toBe("A Mod");
    expect(isUnknownMod(item)).toBe(true);
  });

  it("never matches by id, name or version alone", () => {
    // Same id, same version string as a listed version, same title: still not the listing.
    const faked = onDisk({ id: "a.mod", displayName: "a.mod", version: "2.0.0", sha256: "e".repeat(64) });
    expect(matchInstalledMod(faked, index)).toBeNull();
    // No hash at all (a file that cannot be read, or a stale snapshot) is no match either.
    expect(matchInstalledMod(onDisk({ sha256: null }), index)).toBeNull();
    expect(matchInstalledMod(onDisk({ sha256: undefined }), index)).toBeNull();
    expect(matchInstalledMod(onDisk({ sha256: "not a hash" }), index)).toBeNull();
  });

  it("treats a folder-style mod as unknown, and a file still being hashed as neither known nor unknown", () => {
    const folder = resolveInstalledMod(onDisk({ isFolder: true, sha256: HASH_NEW }), index);
    expect(folder.listingId).toBeNull();
    expect(isUnknownMod(folder)).toBe(true);

    const pending = resolveInstalledMod(onDisk({ sha256: null, hashPending: true }), index);
    expect(pending.listingId).toBeNull();
    expect(isUnknownMod(pending)).toBe(false);
  });

  it("refuses a hash that belongs to another listing's file", () => {
    // The bytes are listing b.mod's file, but the file calls itself a.mod.
    expect(matchInstalledMod(onDisk({ id: "a.mod", sha256: HASH_OTHER }), index)).toBeNull();
    expect(matchInstalledMod(onDisk({ id: "b.mod", sha256: HASH_OTHER }), index)?.listing.id).toBe(
      "b.mod",
    );
  });

  it("keeps a version pulled later matched, and says why it was pulled", () => {
    const pulled = buildHashIndex([
      listing("a.mod", [version("1.0.0", HASH_OLD, { pulled: "unsafe" }), version("2.0.0", HASH_NEW)]),
    ]);
    const item = resolveInstalledMod(onDisk({ sha256: HASH_OLD }), pulled);
    expect(item.listingId).toBe("a.mod");
    expect(item.pulled).toBe("unsafe");
    expect(resolveInstalledMod(onDisk({ sha256: HASH_NEW }), pulled).pulled).toBeNull();
  });

  it("finds two files with the same bytes the same way, and one hash held by two listings by id", () => {
    const twin = resolveInstalledMod(onDisk({ sha256: HASH_NEW }), index);
    const twin2 = resolveInstalledMod(onDisk({ sha256: HASH_NEW, displayName: "Copy" }), index);
    expect(twin.listingId).toBe(twin2.listingId);

    const shared = buildHashIndex([
      listing("first.mod", [version("1.0.0", HASH_NEW)]),
      listing("second.mod", [version("1.0.0", HASH_NEW)]),
    ]);
    expect(matchInstalledMod(onDisk({ id: "second.mod", sha256: HASH_NEW }), shared)?.listing.id).toBe(
      "second.mod",
    );
    expect(matchInstalledMod(onDisk({ id: "first.mod", sha256: HASH_NEW }), shared)?.listing.id).toBe(
      "first.mod",
    );
  });

  it("knows only mod listings, and nothing when there is no catalogue yet", () => {
    const onlyTool = buildHashIndex([listing("a.mod", [version("1.0.0", HASH_NEW)], "tool")]);
    expect(matchInstalledMod(onDisk(), onlyTool)).toBeNull();
    expect(matchInstalledMod(onDisk(), buildHashIndex([]))).toBeNull();
  });

  it("skips catalogue hashes that are not 64 hex characters", () => {
    const broken = buildHashIndex([listing("a.mod", [version("1.0.0", "abc")])]);
    expect(broken.size).toBe(0);
  });
});
