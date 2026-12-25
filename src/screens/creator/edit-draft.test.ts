import { describe, expect, it } from "vitest";
import type { CreatorMod } from "@/bridge/creator";
import {
  type ModDraft,
  barWords,
  categoryOptions,
  doneWords,
  draftFrom,
  findProblems,
  listChanges,
  movePicture,
  newerValues,
  planSave,
  rebaseDraft,
  youtubeId,
} from "./edit-draft";

const A = "https://files.wotwmods.download/pics/x/1.webp";
const B = "https://files.wotwmods.download/pics/x/2.webp";

function mod(change: Partial<CreatorMod> = {}): CreatorMod {
  return {
    id: "tripod.walker",
    kind: "mod",
    category: "tripod-skin",
    title: "Walker",
    description: "It walks.",
    screenshots: [A, B],
    video: { videoId: "abcdefghijk", title: null, channel: null, hidden: false },
    donationLink: null,
    sourceUrl: null,
    license: "MIT",
    published: true,
    hidden: false,
    isOwner: true,
    labels: [{ label: "featured", expiresAt: null }],
    updatedLabelCooldownUntil: null,
    versions: [
      {
        version: "1.0.0",
        gameBuild: 100,
        date: "2026-12-01",
        notes: "First.",
        notWorkingOn: [], notWorkingFrom: null,
        published: true,
        isNewestPublished: true,
      },
    ],
    openReportCount: 0,
    updatedAt: "2026-12-01",
    ...change,
  };
}

function edit(change: Partial<ModDraft>, from = mod()): ModDraft {
  return { ...draftFrom(from), ...change };
}

const notes = (text: string) => ({ "1.0.0": { notes: text, notWorkingOn: [], notWorkingFrom: null, gameBuild: 100 } });
const names = (draft: ModDraft, trusted = false) =>
  listChanges(mod(), draft, trusted).map((change) => change.name);

describe("counting changes", () => {
  it("counts nothing for an untouched draft, or one typed back to what it was", () => {
    expect(names(draftFrom(mod()))).toEqual([]);
    expect(names(edit({ title: " Walker ", videoLink: "youtube.com/watch?v=abcdefghijk" }))).toEqual([]);
  });

  it("counts each field and each version once, in the order of the page", () => {
    const draft = edit({
      versions: { "1.0.0": { notes: "New", notWorkingOn: [101], notWorkingFrom: null, gameBuild: 100 } },
      testing: true,
      updated: true,
      title: "Strider",
      pictures: [{ key: B, preview: null }],
    });
    expect(names(draft)).toEqual(["Title", "Labels", "Pictures", "Version 1.0.0"]);
  });
});

describe("what the bar says", () => {
  const words = (draft: ModDraft, trusted = false) => barWords(listChanges(mod(), draft, trusted));

  it("says Save when all of it is live at once", () => {
    const draft = edit({ testing: true, sourceUrl: "https://github.com/a/b", versions: notes("New") });
    expect(words(draft)).toEqual({
      count: "3 changes",
      explain: "Live when you save: Labels, Source code and Version 1.0.0.",
      button: "Save",
    });
  });

  it("says Send for review when all of it is reviewed", () => {
    expect(words(edit({ title: "Strider" }))).toEqual({
      count: "1 change",
      explain: "Reviewed before players see it: Title.",
      button: "Send for review",
    });
  });

  it("says which part does what for a mix", () => {
    expect(words(edit({ title: "Strider", testing: true }))).toEqual({
      count: "2 changes",
      explain: "Live when you save: Labels. Reviewed first: Title.",
      button: "Save and send",
    });
  });

  it("says Save to a Trusted creator, whose changes are never reviewed first", () => {
    expect(words(edit({ title: "Strider", testing: true }), true).button).toBe("Save");
  });

  it("tells afterwards what happened to what", () => {
    const after = (draft: ModDraft) => doneWords(listChanges(mod(), draft, false));
    expect(after(edit({ testing: true }))).toContain("Saved");
    expect(after(edit({ title: "Strider" }))).toContain("after a review");
    expect(after(edit({ title: "Strider", testing: true }))).toContain("waiting for review");
  });
});

describe("what is sent", () => {
  it("sends only what changed, and null to remove", () => {
    const draft = edit({
      title: " Strider ",
      license: "",
      videoLink: "",
      testing: true,
      versions: { "1.0.0": { notes: "First.", notWorkingOn: [101], notWorkingFrom: null, gameBuild: 100 } },
    });
    expect(planSave(mod(), draft, false)).toEqual([
      { kind: "version", version: "1.0.0", changes: { notWorkingOn: [101] } },
      {
        kind: "mod",
        direct: { labels: ["testing"] },
        review: { title: "Strider", license: null, video: null },
      },
    ]);
  });

  it("names new pictures apart from the order they go in", () => {
    const pictures = [
      { key: "pics/c/new.webp", preview: "data:x" },
      { key: A, preview: null },
    ];
    const order = ["pics/c/new.webp", A];
    expect(planSave(mod(), edit({ pictures }), false)).toEqual([
      { kind: "mod", review: { screenshotsOrder: order, pendingScreenshots: ["pics/c/new.webp"] } },
    ]);
    expect(planSave(mod(), edit({ pictures }), true)).toEqual([{ kind: "pictures", order }]);
    expect(planSave(mod(), edit({ pictures, title: "Strider" }), true)).toHaveLength(1);
  });
});

describe("problems", () => {
  it("checks only what changed", () => {
    const old = mod({ sourceUrl: "https://example.org/x", title: "x".repeat(200) });
    expect(findProblems(old, draftFrom(old))).toEqual({});
  });

  it("names the field that stops the save", () => {
    const draft = edit({
      title: " ",
      sourceUrl: "https://evil.example/a",
      donationLink: "javascript:alert(1)",
      pictures: [],
      videoLink: "https://youtube.com/playlist?list=1",
      versions: notes("x".repeat(4001)),
    });
    expect(Object.keys(findProblems(mod(), draft)).sort()).toEqual([
      "donationLink",
      "sourceUrl",
      "title",
      "version:1.0.0",
      "videoLink",
    ]);
    expect(findProblems(mod(), edit({ pictures: [], videoLink: "" })).pictures).toBeTruthy();
  });
});

describe("a newer copy on the server", () => {
  const newer = mod({ title: "Their title", license: "GPL-3.0" });

  it("shows what is newer beside what was typed", () => {
    expect(newerValues(mod(), newer, edit({ title: "My title", description: "Mine." }))).toEqual([
      { id: "title", name: "Title", newer: "Their title", mine: "My title" },
      { id: "license", name: "License", newer: "GPL-3.0", mine: null },
    ]);
  });

  it("keeps what was typed and takes the rest, so nothing is put back by accident", () => {
    const draft = edit({ title: "My title", versions: notes("Mine") });
    const theirs = mod({
      ...newer,
      versions: [{ ...mod().versions[0], notWorkingOn: [101] }],
    });
    const next = rebaseDraft(mod(), theirs, draft);
    expect([next.title, next.license]).toEqual(["My title", "GPL-3.0"]);
    expect(planSave(theirs, next, false)).toEqual([
      { kind: "version", version: "1.0.0", changes: { notes: "Mine" } },
      { kind: "mod", review: { title: "My title" } },
    ]);
  });
});

describe("not working on", () => {
  const marked = (from: number | null, on: number[] = []) =>
    edit({ versions: { "1.0.0": { ...notes("First.")["1.0.0"], notWorkingOn: on, notWorkingFrom: from } } });

  it("saves a build with every newer one, and takes it off again", () => {
    expect(planSave(mod(), marked(101), false)).toEqual([
      { kind: "version", version: "1.0.0", changes: { notWorkingFrom: 101 } },
    ]);
    const saved = mod({ versions: [{ ...mod().versions[0], notWorkingFrom: 101 }] });
    expect(planSave(saved, marked(null), false)).toEqual([
      { kind: "version", version: "1.0.0", changes: { notWorkingFrom: null } },
    ]);
  });

  it("keeps the marks together on a newer copy", () => {
    const theirs = mod({ versions: [{ ...mod().versions[0], notWorkingOn: [102] }] });
    expect(rebaseDraft(mod(), theirs, marked(101)).versions["1.0.0"]).toMatchObject({
      notWorkingOn: [],
      notWorkingFrom: 101,
    });
  });
});

describe("small rules", () => {
  it("reads only links to one YouTube video", () => {
    for (const link of [
      "https://www.youtube.com/watch?v=abcdefghijk&list=1",
      "https://youtu.be/abcdefghijk?t=3",
      "youtube.com/shorts/abcdefghijk",
    ]) {
      expect(youtubeId(link)).toBe("abcdefghijk");
    }
    for (const link of ["", "abcdefghijk", "https://youtube.com.evil.example/watch?v=abcdefghijk"]) {
      expect(youtubeId(link)).toBeNull();
    }
  });

  it("keeps the category as it is written, whichever way that is", () => {
    for (const current of ["tripod-skin", "tripod_skin", "something-new"]) {
      expect(categoryOptions(current).filter((option) => option.id === current)).toHaveLength(1);
    }
  });

  it("moves a picture and stops at the ends", () => {
    const list = ["a", "b"].map((key) => ({ key, preview: null }));
    expect(movePicture(list, 1, -1).map((picture) => picture.key)).toEqual(["b", "a"]);
    expect(movePicture(list, 1, 1)).toEqual(list);
  });
});
