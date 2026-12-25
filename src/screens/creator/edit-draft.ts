// The pure rules of editing a mod: what changed, what goes live at once, what is reviewed first,
// what is sent, and how typed text survives a newer copy.
import { brokenBuildsText } from "@/catalogue/broken-builds";
import type {
  CreatorMod,
  CreatorVersion,
  DirectChanges,
  ReviewChanges,
  VersionChanges,
} from "@/bridge/creator";
import { kindId, MOD_KINDS } from "@/screens/browse/kinds";

export const MAX_PICTURES = 8;
export const MAX_TITLE = 120;
export const MAX_DESCRIPTION = 20_000;
export const MAX_NOTES = 4_000;
export const MAX_LICENSE = 120;

export const LICENSE_PRESETS = [
  "All Rights Reserved",
  "Personal Use Only (No Redistribution)",
  "MIT",
  "GPL-3.0",
  "Apache-2.0",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CC-BY-NC-4.0",
] as const;

/** One picture of the page: `key` is its address, or the key of one that was just added. */
export interface DraftPicture {
  key: string;
  /** What the page shows for a picture that was just added. */
  preview: string | null;
}

export interface VersionDraft {
  notes: string;
  notWorkingOn: number[];
  notWorkingFrom: number | null;
  gameBuild: number;
}

export interface ModDraft {
  title: string;
  description: string;
  category: string;
  license: string;
  sourceUrl: string;
  donationLink: string;
  videoLink: string;
  testing: boolean;
  updated: boolean;
  pictures: DraftPicture[];
  versions: Record<string, VersionDraft>;
}

export type DraftField = Exclude<keyof ModDraft, "versions" | "testing" | "updated"> | "labels";

/** One thing that differs from the mod as it is on the server. */
export interface DraftChange {
  id: string;
  name: string;
  /** Live as soon as it is saved. False: the Redline team looks at it first. */
  live: boolean;
}

export function watchLink(videoId: string): string {
  return `https://youtu.be/${videoId}`;
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);

/** The video a pasted YouTube link names, or null. The server checks it again. */
export function youtubeId(link: string): string | null {
  const text = link.trim();
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  let id: string | null = null;
  if (host === "youtu.be") {
    id = url.pathname.slice(1).replace(/\/$/, "");
  } else if (YOUTUBE_HOSTS.has(host)) {
    const path = /^\/(?:shorts|embed)\/([^/]+)\/?$/.exec(url.pathname);
    id = path ? path[1] : /^\/watch\/?$/.test(url.pathname) ? url.searchParams.get("v") : null;
  }
  return id !== null && VIDEO_ID.test(id) ? id : null;
}

/** The categories a mod can move to, always with the one it has. */
export function categoryOptions(current: string): { id: string; label: string }[] {
  const options = MOD_KINDS.filter(({ id }) => id !== "tool" && id !== "overlay").map((kind) => ({
    id: kind.id === kindId(current) ? current : kind.id.replace(/_/g, "-"),
    label: kind.label,
  }));
  return options.some((option) => option.id === current)
    ? options
    : [{ id: current, label: current }, ...options];
}

function hasLabel(mod: CreatorMod, label: string): boolean {
  return mod.labels.some((item) => item.label === label);
}

function versionDraft(version: CreatorVersion): VersionDraft {
  return {
    notes: version.notes,
    notWorkingOn: [...version.notWorkingOn].sort((a, b) => a - b),
    notWorkingFrom: version.notWorkingFrom,
    gameBuild: version.gameBuild,
  };
}

export function draftFrom(mod: CreatorMod): ModDraft {
  return {
    title: mod.title,
    description: mod.description,
    category: mod.category,
    license: mod.license ?? "",
    sourceUrl: mod.sourceUrl ?? "",
    donationLink: mod.donationLink ?? "",
    videoLink: mod.video ? watchLink(mod.video.videoId) : "",
    testing: hasLabel(mod, "testing"),
    updated: hasLabel(mod, "updated"),
    pictures: mod.screenshots.map((key) => ({ key, preview: null })),
    versions: Object.fromEntries(mod.versions.map((item) => [item.version, versionDraft(item)])),
  };
}

function sameList<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function samePictures(a: readonly DraftPicture[], b: readonly DraftPicture[]): boolean {
  return sameList(
    a.map((picture) => picture.key),
    b.map((picture) => picture.key),
  );
}

function sameVideo(a: string, b: string): boolean {
  return a.trim() === b.trim() || (youtubeId(a) !== null && youtubeId(a) === youtubeId(b));
}

const TEXT_FIELDS = ["title", "description", "license", "sourceUrl", "donationLink"] as const;

function changedFields(base: ModDraft, draft: ModDraft): Set<DraftField> {
  const changed = new Set<DraftField>();
  for (const field of TEXT_FIELDS) {
    if (base[field].trim() !== draft[field].trim()) changed.add(field);
  }
  if (base.category !== draft.category) changed.add("category");
  if (!sameVideo(base.videoLink, draft.videoLink)) changed.add("videoLink");
  if (!samePictures(base.pictures, draft.pictures)) changed.add("pictures");
  if (base.testing !== draft.testing || base.updated !== draft.updated) changed.add("labels");
  return changed;
}

function versionChanges(base: VersionDraft, draft: VersionDraft): Omit<VersionChanges, "revision"> {
  return {
    ...(base.notes.trim() !== draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
    ...(sameList(base.notWorkingOn, draft.notWorkingOn)
      ? {}
      : { notWorkingOn: draft.notWorkingOn }),
    ...(base.notWorkingFrom !== draft.notWorkingFrom
      ? { notWorkingFrom: draft.notWorkingFrom }
      : {}),
    ...(base.gameBuild !== draft.gameBuild ? { gameBuild: draft.gameBuild } : {}),
  };
}

const FIELD_NAMES: Record<DraftField, string> = {
  title: "Title",
  description: "Description",
  category: "Category",
  labels: "Labels",
  pictures: "Pictures",
  videoLink: "Video",
  license: "License",
  sourceUrl: "Source code",
  donationLink: "Donation link",
};
const FIELD_ORDER = Object.keys(FIELD_NAMES) as DraftField[];
const ALWAYS_LIVE: ReadonlySet<DraftField> = new Set(["labels", "sourceUrl"]);

/** Everything that differs from the server's copy, in the order of the page. */
export function listChanges(mod: CreatorMod, draft: ModDraft, trusted: boolean): DraftChange[] {
  const base = draftFrom(mod);
  const fields = changedFields(base, draft);
  const changes: DraftChange[] = FIELD_ORDER.filter((field) => fields.has(field)).map((field) => ({
    id: field,
    name: FIELD_NAMES[field],
    live: trusted || ALWAYS_LIVE.has(field),
  }));
  for (const { version } of mod.versions) {
    const mine = draft.versions[version];
    if (mine && Object.keys(versionChanges(base.versions[version], mine)).length > 0) {
      changes.push({ id: `version:${version}`, name: `Version ${version}`, live: true });
    }
  }
  return changes;
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length > 3) return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export interface BarWords {
  count: string;
  /** What will happen, before it happens. */
  explain: string;
  button: string;
}

/** What the bottom bar says: the button never promises more than what happens. */
export function barWords(changes: readonly DraftChange[]): BarWords {
  if (changes.length === 0) {
    return { count: "No changes yet", explain: "Change anything on this page.", button: "Save" };
  }
  const count = changes.length === 1 ? "1 change" : `${changes.length} changes`;
  const live = changes.filter((change) => change.live).map((change) => change.name);
  const reviewed = changes.filter((change) => !change.live).map((change) => change.name);
  if (reviewed.length === 0) {
    return { count, explain: `Live when you save: ${joinNames(live)}.`, button: "Save" };
  }
  if (live.length === 0) {
    return {
      count,
      explain: `Reviewed before players see it: ${joinNames(reviewed)}.`,
      button: "Send for review",
    };
  }
  return {
    count,
    explain: `Live when you save: ${joinNames(live)}. Reviewed first: ${joinNames(reviewed)}.`,
    button: "Save and send",
  };
}

/** The sentence after everything went through. */
export function doneWords(changes: readonly DraftChange[]): string {
  const live = changes.some((change) => change.live);
  const reviewed = changes.some((change) => !change.live);
  if (live && reviewed) return "Saved. The rest is waiting for review.";
  return reviewed ? "Sent. It goes live after a review." : "Saved. Players see it in a few minutes.";
}

export type DraftProblems = Partial<Record<DraftField | `version:${string}`, string>>;

const SOURCE_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "gitlab.com",
  "www.gitlab.com",
  "codeberg.org",
]);

function httpsUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/** What stops a save, next to the field it is about. Only fields that changed are checked. */
export function findProblems(mod: CreatorMod, draft: ModDraft): DraftProblems {
  const base = draftFrom(mod);
  const changed = changedFields(base, draft);
  const problems: DraftProblems = {};
  const title = draft.title.trim();
  if (changed.has("title")) {
    if (!title) problems.title = "The mod needs a title.";
    else if (title.length > MAX_TITLE) problems.title = `Up to ${MAX_TITLE} characters.`;
  }
  const description = draft.description.trim();
  if (changed.has("description")) {
    if (!description) problems.description = "The mod needs a description.";
    else if (description.length > MAX_DESCRIPTION) {
      problems.description = `Up to ${MAX_DESCRIPTION.toLocaleString("en")} characters.`;
    }
  }
  if (draft.license.trim().length > MAX_LICENSE) {
    problems.license = `Up to ${MAX_LICENSE} characters.`;
  }
  const source = draft.sourceUrl.trim();
  if (changed.has("sourceUrl") && source) {
    const url = httpsUrl(source);
    if (!url || !SOURCE_HOSTS.has(url.hostname.toLowerCase()) || url.pathname.length < 2) {
      problems.sourceUrl = "Use a GitHub, GitLab or Codeberg link.";
    }
  }
  const donation = draft.donationLink.trim();
  if (changed.has("donationLink") && donation && !httpsUrl(donation)) {
    problems.donationLink = "Use a link that starts with https://.";
  }
  if (changed.has("videoLink") && draft.videoLink.trim() && !youtubeId(draft.videoLink)) {
    problems.videoLink = "That is not a link to one YouTube video.";
  }
  if (
    mod.published &&
    draft.pictures.length === 0 &&
    !draft.videoLink.trim() &&
    (changed.has("pictures") || changed.has("videoLink"))
  ) {
    problems.pictures = "Keep at least one picture or a video.";
  }
  for (const [version, mine] of Object.entries(draft.versions)) {
    if (mine.notes.trim().length > MAX_NOTES) {
      problems[`version:${version}`] = `Up to ${MAX_NOTES.toLocaleString("en")} characters.`;
    }
  }
  return problems;
}

/** One request of a save. The revision is added when it is sent: each one makes a new one. */
export type SaveStep =
  | { kind: "version"; version: string; changes: Omit<VersionChanges, "revision"> }
  | { kind: "pictures"; order: string[] }
  | { kind: "mod"; direct?: DirectChanges; review?: ReviewChanges };

/** The requests that save the draft: versions first, then the page itself in one piece. */
export function planSave(mod: CreatorMod, draft: ModDraft, trusted: boolean): SaveStep[] {
  const base = draftFrom(mod);
  const changed = changedFields(base, draft);
  const steps: SaveStep[] = [];
  for (const { version } of mod.versions) {
    const mine = draft.versions[version];
    if (!mine) continue;
    const changes = versionChanges(base.versions[version], mine);
    if (Object.keys(changes).length > 0) steps.push({ kind: "version", version, changes });
  }

  const direct: DirectChanges = {};
  if (changed.has("labels")) {
    direct.labels = [...(draft.testing ? ["testing"] : []), ...(draft.updated ? ["updated"] : [])];
  }
  if (changed.has("sourceUrl")) direct.sourceUrl = draft.sourceUrl.trim() || null;

  const review: ReviewChanges = {};
  if (changed.has("title")) review.title = draft.title.trim();
  if (changed.has("description")) review.description = draft.description.trim();
  if (changed.has("category")) review.category = draft.category;
  if (changed.has("license")) review.license = draft.license.trim() || null;
  if (changed.has("donationLink")) review.donationLink = draft.donationLink.trim() || null;
  if (changed.has("videoLink")) {
    const videoId = youtubeId(draft.videoLink);
    review.video = videoId ? { videoId } : null;
  }
  if (changed.has("pictures")) {
    const order = draft.pictures.map((picture) => picture.key);
    if (trusted && Object.keys(review).length === 0) {
      steps.push({ kind: "pictures", order });
    } else {
      review.screenshotsOrder = order;
      const added = draft.pictures.filter((picture) => picture.preview !== null);
      if (added.length > 0) review.pendingScreenshots = added.map((picture) => picture.key);
    }
  }

  const hasDirect = Object.keys(direct).length > 0;
  const hasReview = Object.keys(review).length > 0;
  if (hasDirect || hasReview) {
    steps.push({
      kind: "mod",
      ...(hasDirect ? { direct } : {}),
      ...(hasReview ? { review } : {}),
    });
  }
  return steps;
}

/** One thing that is newer on the server, for the creator to look at. */
export interface NewerValue {
  id: string;
  name: string;
  newer: string;
  /** What the creator typed for the same thing, or null when they left it alone. */
  mine: string | null;
}

function shown(field: DraftField, draft: ModDraft): string {
  switch (field) {
    case "labels": {
      const labels = [draft.testing ? "Testing" : "", draft.updated ? "Updated" : ""];
      return labels.filter(Boolean).join(", ") || "None";
    }
    case "pictures":
      return draft.pictures.length === 1 ? "1 picture" : `${draft.pictures.length} pictures`;
    case "category":
      return (
        categoryOptions(draft.category).find((option) => option.id === draft.category)?.label ??
        draft.category
      );
    default:
      return draft[field].trim() || "Empty";
  }
}

function shownVersion(draft: VersionDraft): string {
  const broken = brokenBuildsText(draft);
  return `Build ${draft.gameBuild}${broken ? `, not working on ${broken}` : ""}. ${draft.notes.trim() || "No notes"}`;
}

/** What somebody changed on the server between the opened copy and the newer one. */
export function newerValues(opened: CreatorMod, newer: CreatorMod, draft: ModDraft): NewerValue[] {
  const base = draftFrom(opened);
  const theirs = draftFrom(newer);
  const changedThere = changedFields(base, theirs);
  const changedHere = changedFields(base, draft);
  const values: NewerValue[] = FIELD_ORDER.filter((field) => changedThere.has(field)).map(
    (field) => ({
      id: field,
      name: FIELD_NAMES[field],
      newer: shown(field, theirs),
      mine: changedHere.has(field) ? shown(field, draft) : null,
    }),
  );
  for (const { version } of newer.versions) {
    const was = base.versions[version];
    const now = theirs.versions[version];
    const mine = draft.versions[version];
    if (was && Object.keys(versionChanges(was, now)).length === 0) continue;
    values.push({
      id: `version:${version}`,
      name: `Version ${version}`,
      newer: was ? shownVersion(now) : "New",
      mine:
        was && mine && Object.keys(versionChanges(was, mine)).length > 0
          ? shownVersion(mine)
          : null,
    });
  }
  return values;
}

/**
 * Puts the draft on top of a newer copy: what the creator changed stays, everything they left
 * alone takes the newer value. So a save sends their changes and nothing else.
 */
export function rebaseDraft(opened: CreatorMod, newer: CreatorMod, draft: ModDraft): ModDraft {
  const base = draftFrom(opened);
  const next = draftFrom(newer);
  const mine = changedFields(base, draft);
  for (const field of TEXT_FIELDS) {
    if (mine.has(field)) next[field] = draft[field];
  }
  if (mine.has("category")) next.category = draft.category;
  if (mine.has("videoLink")) next.videoLink = draft.videoLink;
  if (mine.has("pictures")) next.pictures = draft.pictures;
  if (base.testing !== draft.testing) next.testing = draft.testing;
  if (base.updated !== draft.updated) next.updated = draft.updated;
  for (const version of Object.keys(next.versions)) {
    const was = base.versions[version];
    const here = draft.versions[version];
    if (!was || !here) continue;
    const changes = versionChanges(was, here);
    if (changes.notes !== undefined) next.versions[version].notes = here.notes;
    if (changes.notWorkingOn || changes.notWorkingFrom !== undefined) {
      next.versions[version].notWorkingOn = here.notWorkingOn;
      next.versions[version].notWorkingFrom = here.notWorkingFrom;
    }
    if (changes.gameBuild !== undefined) next.versions[version].gameBuild = here.gameBuild;
  }
  return next;
}

/** Moves the picture at `from` by one place, or leaves the list as it is at an end. */
export function movePicture(
  pictures: readonly DraftPicture[],
  from: number,
  by: -1 | 1,
): DraftPicture[] {
  const to = from + by;
  const next = [...pictures];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length) return next;
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
