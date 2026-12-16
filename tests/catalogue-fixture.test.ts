// The test catalogue that every developer build is developed against has to be valid
// for the interface exactly as the interface receives it across the bridge.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validateCatalogue } from "@/catalogue/validate";

const file = resolve(import.meta.dirname, "../fixtures/catalogue/catalogue.json");
const text = readFileSync(file, "utf8");
const envelope = JSON.parse(text) as {
  payload: unknown;
  signature: { keyId: string; value: string };
};
const catalogue = validateCatalogue(envelope.payload);

describe("the test catalogue", () => {
  it("is written as one envelope, with the payload's bytes exactly recoverable", () => {
    // The Rust side signs and checks the payload's exact bytes, so the file must be
    // written by one fixed rule and no other.
    const canonical = `{"payload":${JSON.stringify(envelope.payload)},"signature":${JSON.stringify(envelope.signature)}}\n`;
    expect(text).toBe(canonical);
    expect(text.slice(0, -1)).not.toContain("\n");
  });

  it("is signed under the id of the test key", () => {
    expect(envelope.signature.keyId).toBe("dev");
    // 64 bytes in standard base64, with padding.
    expect(envelope.signature.value).toMatch(/^[A-Za-z0-9+/]{86}==$/);
  });

  it("uses every field of the contract at least once", () => {
    const fields = [
      "schemaVersion",
      "generatedAt",
      "number",
      "status",
      "news",
      "builds",
      "listings",
      "level",
      "message",
      "until",
      "picture",
      "label",
      "id",
      "kind",
      "category",
      "title",
      "creator",
      "coOwners",
      "description",
      "screenshots",
      "parts",
      "addons",
      "donationLink",
      "brokenForBuilds",
      "versions",
      "version",
      "gameBuild",
      "date",
      "notes",
      "bundleSha256",
      "sizeBytes",
      "fileUrl",
      "fallbackUrl",
      "pulled",
      "notWorkingOn",
      "startFile",
      "modId",
      "required",
      "packOnly",
      "body",
    ];
    for (const field of fields) {
      expect(text, `the field "${field}" is never used`).toContain(`"${field}"`);
    }
  });

  it("holds about a dozen listings and every shape the launcher must handle", () => {
    const { listings } = catalogue;
    expect(listings.length).toBeGreaterThanOrEqual(12);
    expect(listings.length).toBeLessThanOrEqual(16);
    expect(catalogue.number).toBe(12);

    const kinds = new Set(listings.map((listing) => listing.kind));
    expect(kinds).toEqual(new Set(["mod", "pack", "tool"]));

    const pack = listings.find((listing) => listing.kind === "pack");
    expect(pack?.parts.some((part) => part.required)).toBe(true);
    expect(pack?.parts.some((part) => !part.required)).toBe(true);
    for (const part of pack?.parts ?? []) {
      expect(listings.some((listing) => listing.id === part.modId)).toBe(true);
    }
    // Some of the pack's parts are pack-only and one stays installable on its own; the key is
    // left out (never false) on every other listing.
    const partListings = (pack?.parts ?? []).map((part) =>
      listings.find((listing) => listing.id === part.modId),
    );
    expect(partListings.some((listing) => listing?.packOnly === true)).toBe(true);
    expect(partListings.some((listing) => listing?.packOnly === undefined)).toBe(true);
    for (const listing of listings) {
      expect(listing.packOnly === undefined || listing.packOnly === true).toBe(true);
    }

    const tools = listings.filter((listing) => listing.kind === "tool");
    expect(tools.some((tool) => typeof tool.versions[0].startFile === "string")).toBe(true);
    expect(tools.some((tool) => tool.versions[0].startFile === null)).toBe(true);
    for (const listing of listings.filter((item) => item.kind !== "tool")) {
      for (const version of listing.versions) {
        expect(version).not.toHaveProperty("startFile");
      }
    }

    const versions = listings.flatMap((listing) => listing.versions);
    const pulled = versions.map((version) => version.pulled);
    expect(pulled).toContain("removed");
    expect(pulled).toContain("unsafe");
    expect(versions.some((version) => version.notWorkingOn.length > 0)).toBe(true);
    expect(listings.some((listing) => listing.brokenForBuilds.length > 0)).toBe(true);
    expect(listings.some((listing) => listing.coOwners.length > 0)).toBe(true);
    expect(listings.filter((listing) => listing.donationLink !== null)).toHaveLength(1);
    expect(versions.some((version) => version.fallbackUrl !== null)).toBe(true);
    expect(versions.some((version) => version.fallbackUrl === null)).toBe(true);
    for (const version of versions) {
      expect(version.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(version.fileUrl).toMatch(/^https:\/\//);
    }
  });

  it("describes three known game builds, the real current one among them", () => {
    expect(catalogue.builds).toHaveLength(3);
    const current = catalogue.builds.find((build) => build.label === "current");
    expect(current?.build).toBe(27174492);
    expect(catalogue.builds.map((build) => build.build)).toEqual(
      [...catalogue.builds.map((build) => build.build)].sort((a, b) => a - b),
    );
  });

  it("carries notices and news of every shape", () => {
    expect(catalogue.status.map((message) => message.level)).toEqual(["info", "warning", "critical"]);
    expect(catalogue.status.some((message) => message.until === null)).toBe(true);
    expect(catalogue.status.some((message) => message.until !== null)).toBe(true);
    expect(catalogue.news).toHaveLength(2);
    expect(catalogue.news.some((post) => post.picture === null)).toBe(true);
    expect(catalogue.news.some((post) => post.picture !== null)).toBe(true);
  });
});

describe("the developer browse catalogue", () => {
  const dev = JSON.parse(
    readFileSync(resolve(import.meta.dirname, "../fixtures/catalogue/dev-browse.json"), "utf8"),
  ) as { payload: unknown };
  const devCatalogue = validateCatalogue(dev.payload);

  it("gives Project 05 Revive, and only it, a placeholder video with no thumbnail", () => {
    expect(devCatalogue.listings.map((listing) => listing.id)).toEqual([
      "legacy05.module3-active-26369083",
    ]);
    expect(devCatalogue.listings[0].video).toEqual({
      youtubeId: "REVIVE-demo",
      title: "Project 05 Revive: placeholder video",
      thumbnail: null,
    });
  });

  it("leaves the made-up test catalogue without any video", () => {
    expect(catalogue.listings.some((listing) => listing.video !== undefined)).toBe(false);
  });
});
