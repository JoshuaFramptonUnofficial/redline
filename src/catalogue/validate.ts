// Hand-written validator for the catalogue that crosses the bridge. The
// interface never trusts that data blindly: anything that does not match
// `types.ts` is refused with the path of the first problem. Unknown fields
// are accepted, so later catalogue versions can add fields early.

import type { Catalogue } from "./types";

const LISTING_KINDS = ["mod", "pack", "tool", "overlay"] as const;
const STATUS_LEVELS = ["info", "warning", "critical"] as const;
const PULLED_REASONS = ["unsafe", "removed"] as const;
const MAX_SCREENSHOTS = 8;
// A listing's video: the id is exactly 11 characters, the thumbnail is the server's copy on the
// files host (same rule as the Rust validator).
const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const VIDEO_THUMBNAIL_PREFIX = "https://files.wotwmods.download/pics/";
// Overlay signature paths (same limits as the Rust validator and the server).
const MAX_SIGNATURE_PATHS = 64;
const MAX_SIGNATURE_PATH_LENGTH = 260;
const ALLOWED_SOURCE_URL_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "gitlab.com",
  "www.gitlab.com",
  "codeberg.org",
]);

export function isValidSourceUrl(value: string): boolean {
  if (value.length === 0 || value.length > 500 || value.includes("..")) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      ch === "\\" ||
      ch === '"' ||
      ch === "'" ||
      ch === "<" ||
      ch === ">" ||
      ch === "`"
    ) {
      return false;
    }
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== ""
  ) {
    return false;
  }
  if (!ALLOWED_SOURCE_URL_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false;
  }
  return parsed.pathname.length > 1 && !parsed.pathname.includes("..");
}

export function validateCatalogue(value: unknown): Catalogue {
  const catalogue = asObject(value, "catalogue");
  if (catalogue.schemaVersion !== 1) fail("schemaVersion", "1");
  asString(catalogue.generatedAt, "generatedAt");
  asNumberFromOne(catalogue.number, "number");
  asArray(catalogue.status, "status").forEach((item, index) =>
    asStatusMessage(item, `status[${index}]`),
  );
  asArray(catalogue.news, "news").forEach((item, index) => asNewsPost(item, `news[${index}]`));
  asArray(catalogue.builds, "builds").forEach((item, index) => asGameBuild(item, `builds[${index}]`));
  asArray(catalogue.listings, "listings").forEach((item, index) =>
    asListing(item, `listings[${index}]`),
  );
  // The signature was already checked on the Rust side; the shape is checked
  // above, so the same object can be handed on as a Catalogue.
  return value as Catalogue;
}

function asStatusMessage(value: unknown, path: string): void {
  const status = asObject(value, path);
  asEnum(status.level, `${path}.level`, STATUS_LEVELS);
  asString(status.message, `${path}.message`);
  asStringOrNull(status.until, `${path}.until`);
}

function asNewsPost(value: unknown, path: string): void {
  const post = asObject(value, path);
  asString(post.id, `${path}.id`);
  asString(post.title, `${path}.title`);
  asString(post.date, `${path}.date`);
  asStringOrNull(post.picture, `${path}.picture`);
  asString(post.body, `${path}.body`);
}

function asGameBuild(value: unknown, path: string): void {
  const build = asObject(value, path);
  asSafeInteger(build.build, `${path}.build`);
  asString(build.date, `${path}.date`);
  asStringOrNull(build.label, `${path}.label`);
}

function asListing(value: unknown, path: string): void {
  const listing = asObject(value, path);
  asString(listing.id, `${path}.id`);
  asEnum(listing.kind, `${path}.kind`, LISTING_KINDS);
  asString(listing.category, `${path}.category`);
  asString(listing.title, `${path}.title`);
  asString(listing.creator, `${path}.creator`);
  asString(listing.description, `${path}.description`);
  asStringArray(listing.coOwners, `${path}.coOwners`);
  const screenshots = asStringArray(listing.screenshots, `${path}.screenshots`);
  if (screenshots.length > MAX_SCREENSHOTS) {
    fail(path + ".screenshots", `at most ${MAX_SCREENSHOTS} strings`);
  }
  asArray(listing.parts, `${path}.parts`).forEach((item, index) =>
    asPart(item, `${path}.parts[${index}]`),
  );
  // Optional: absence means "not pack-only", so an older catalogue still loads.
  if (
    listing.needsRedline !== undefined &&
    !(typeof listing.needsRedline === "string" && /^\d+\.\d+\.\d+$/.test(listing.needsRedline))
  ) {
    fail(`${path}.needsRedline`, "a version like 0.4.0");
  }
  if (listing.packOnly !== undefined && typeof listing.packOnly !== "boolean") {
    fail(`${path}.packOnly`, "a boolean");
  }
  // Optional: absence means not in testing, so an older catalogue still loads.
  if (listing.testing !== undefined && typeof listing.testing !== "boolean") {
    fail(`${path}.testing`, "a boolean");
  }
  // Optional: absence means no labels (older catalogues fall back to `testing`), so older catalogues still load.
  if (listing.labels !== undefined) {
    const labels = asStringArray(listing.labels, `${path}.labels`);
    labels.forEach((item, index) => {
      if ((item as string).trim().length === 0) {
        fail(`${path}.labels[${index}]`, "a non-empty string");
      }
    });
  }
  if (listing.dependencies !== undefined) {
    asArray(listing.dependencies, `${path}.dependencies`).forEach((item, index) =>
      asDependency(item, `${path}.dependencies[${index}]`),
    );
  }
  // The items are not defined yet, so only the array itself is checked.
  asArray(listing.addons, `${path}.addons`);
  asStringOrNull(listing.donationLink, `${path}.donationLink`);
  // Optional: absence or null means no source link, so an older catalogue still loads.
  if (listing.sourceUrl !== undefined && listing.sourceUrl !== null) {
    const sourceUrl = asString(listing.sourceUrl, `${path}.sourceUrl`);
    if (!isValidSourceUrl(sourceUrl)) {
      fail(
        `${path}.sourceUrl`,
        "an https:// URL on github.com, gitlab.com or codeberg.org",
      );
    }
  }
  asIntegerArray(listing.brokenForBuilds, `${path}.brokenForBuilds`);
  asArray(listing.versions, `${path}.versions`).forEach((item, index) =>
    asVersion(item, `${path}.versions[${index}]`),
  );
  // Optional: absence means "no video", so an older catalogue still loads.
  if (listing.video !== undefined) {
    asVideo(listing.video, `${path}.video`);
  }
}

function asVideo(value: unknown, path: string): void {
  const video = asObject(value, path);
  const id = asString(video.youtubeId, `${path}.youtubeId`);
  if (!YOUTUBE_ID_PATTERN.test(id)) {
    fail(`${path}.youtubeId`, "11 characters of letters, digits, - and _");
  }
  asStringOrNull(video.title, `${path}.title`);
  const thumbnail = asStringOrNull(video.thumbnail, `${path}.thumbnail`);
  if (thumbnail !== null && !isVideoThumbnail(thumbnail)) {
    fail(`${path}.thumbnail`, "a .webp picture on the Redline files host, or null");
  }
}

function isVideoThumbnail(value: string): boolean {
  if (!value.startsWith(VIDEO_THUMBNAIL_PREFIX) || !value.endsWith(".webp")) return false;
  if (value.length <= VIDEO_THUMBNAIL_PREFIX.length + ".webp".length) return false;
  if (value.includes("..")) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f || ch === "\\" || ch === "?" || ch === "#") return false;
  }
  return true;
}

function asPart(value: unknown, path: string): void {
  const part = asObject(value, path);
  asString(part.modId, `${path}.modId`);
  if (typeof part.required !== "boolean") fail(`${path}.required`, "a boolean");
}

function asDependency(value: unknown, path: string): void {
  const dep = asObject(value, path);
  asString(dep.listingId, `${path}.listingId`);
  if (typeof dep.required !== "boolean") fail(`${path}.required`, "a boolean");
}

function asVersion(value: unknown, path: string): void {
  const version = asObject(value, path);
  asString(version.version, `${path}.version`);
  asSafeInteger(version.gameBuild, `${path}.gameBuild`);
  asString(version.date, `${path}.date`);
  asString(version.notes, `${path}.notes`);
  asString(version.bundleSha256, `${path}.bundleSha256`);
  asSafeInteger(version.sizeBytes, `${path}.sizeBytes`);
  asString(version.fileUrl, `${path}.fileUrl`);
  asStringOrNull(version.fallbackUrl, `${path}.fallbackUrl`);
  asPulled(version.pulled, `${path}.pulled`);
  asIntegerArray(version.notWorkingOn, `${path}.notWorkingOn`);
  if (version.notWorkingFrom !== undefined) {
    asSafeInteger(version.notWorkingFrom, `${path}.notWorkingFrom`);
  }
  // Optional: only a tool has it, so absence is fine, presence is checked.
  if (version.startFile !== undefined) {
    asStringOrNull(version.startFile, `${path}.startFile`);
  }
  // Optional: only an overlay version can have it; absence means "no signature".
  if (version.signaturePaths !== undefined) {
    asSignaturePaths(version.signaturePaths, `${path}.signaturePaths`);
  }
}

function asSignaturePaths(value: unknown, path: string): void {
  const items = asStringArray(value, path);
  if (items.length > MAX_SIGNATURE_PATHS) {
    fail(path, `at most ${MAX_SIGNATURE_PATHS} paths`);
  }
  items.forEach((item, index) => {
    if (!isNormalisedSignaturePath(item as string)) {
      fail(`${path}[${index}]`, "a lower-case relative path with forward slashes");
    }
  });
}

/**
 * A signature path is relative, lower case, uses only forward slashes, has no empty, `.` or
 * `..` segment, no colon and no control character, and is at most 260 characters.
 */
function isNormalisedSignaturePath(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SIGNATURE_PATH_LENGTH) return false;
  if (value !== value.toLowerCase()) return false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || ch === "\\" || ch === ":") return false;
  }
  return value
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function asObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(path, "an object");
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, "an array");
  return value;
}

function asString(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "a string");
  return value;
}

function asStringOrNull(value: unknown, path: string): string | null {
  if (typeof value !== "string" && value !== null) fail(path, "a string or null");
  return value as string | null;
}

function asStringArray(value: unknown, path: string): unknown[] {
  const items = asArray(value, path);
  items.forEach((item, index) => asString(item, `${path}[${index}]`));
  return items;
}

function asIntegerArray(value: unknown, path: string): void {
  asArray(value, path).forEach((item, index) => asSafeInteger(item, `${path}[${index}]`));
}

function asSafeInteger(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(path, "a safe non-negative integer");
  }
  return value;
}

function asNumberFromOne(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    fail(path, "a safe integer of 1 or more");
  }
  return value;
}

function asEnum(value: unknown, path: string, allowed: readonly string[]): void {
  if (typeof value !== "string" || !allowed.includes(value)) fail(path, quotedList(allowed));
}

function asPulled(value: unknown, path: string): void {
  if (value !== null && !PULLED_REASONS.includes(value as (typeof PULLED_REASONS)[number])) {
    fail(path, `null, ${quotedList(PULLED_REASONS)}`);
  }
}

function quotedList(values: readonly string[]): string {
  const quoted = values.map((value) => `"${value}"`);
  if (quoted.length === 1) return quoted[0];
  return `${quoted.slice(0, -1).join(", ")} or ${quoted[quoted.length - 1]}`;
}

function fail(path: string, expected: string): never {
  throw new Error(`${path}: expected ${expected}`);
}
