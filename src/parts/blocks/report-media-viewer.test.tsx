import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { BugReport } from "@/bridge/types";
import { ReportDetailPage } from "@/screens/reports";
import {
  formatLightboxCounter,
  isPlayableSanitizedClip,
  lightboxStepIndex,
  ReportClipCard,
  shouldAutoLoadClipPoster,
  UNSANITIZED_CLIP_NOTICE,
} from "./index";

function makeReport(attachments: BugReport["attachments"]): BugReport {
  return {
    id: "rep-media-1",
    subject: "mod",
    modId: "legacy05.module3-active-26369083",
    launcherVersion: null,
    version: "2.2.1",
    gameBuild: 27174492,
    title: "Tripod audio stutters during combat",
    description: "Short clip attached showing the audio drop.",
    steps: "1. Spawn tripod\n2. Fire heat ray",
    reporterDiscord: null,
    status: "open",
    knownKind: null,
    fixedInVersion: null,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: null,
    creatorReplyAt: null,
    meTooCount: 1,
    createdAt: "2026-12-21T12:00:00Z",
    updatedAt: "2026-12-21T12:00:00Z",
    attachments,
  };
}

describe("report media viewer logic", () => {
  it("marks only sanitized clip attachments as playable", () => {
    expect(isPlayableSanitizedClip({ kind: "clip", sanitized: true })).toBe(true);
    expect(isPlayableSanitizedClip({ kind: "clip", sanitized: false })).toBe(false);
    expect(isPlayableSanitizedClip({ kind: "clip" })).toBe(false);
    expect(isPlayableSanitizedClip({ kind: "image", sanitized: true })).toBe(false);
  });

  it("auto-loads posters only for sanitized clips with a posterUrl", () => {
    expect(
      shouldAutoLoadClipPoster({
        kind: "clip",
        sanitized: true,
        posterUrl: "/attachments/c1/poster",
      }),
    ).toBe(true);
    expect(
      shouldAutoLoadClipPoster({
        kind: "clip",
        sanitized: true,
        posterUrl: null,
      }),
    ).toBe(false);
    expect(
      shouldAutoLoadClipPoster({
        kind: "clip",
        sanitized: false,
        posterUrl: "/attachments/c1/poster",
      }),
    ).toBe(false);
  });

  it("navigates lightbox indices with wrap-around and formats 1-based counters", () => {
    expect(lightboxStepIndex("ArrowRight", 0, 4)).toBe(1);
    expect(lightboxStepIndex("ArrowRight", 3, 4)).toBe(0);
    expect(lightboxStepIndex("ArrowLeft", 0, 4)).toBe(3);
    expect(lightboxStepIndex("Home", 2, 4)).toBe(0);
    expect(lightboxStepIndex("End", 1, 4)).toBe(3);
    expect(lightboxStepIndex("Enter", 1, 4)).toBeNull();
    expect(lightboxStepIndex("ArrowRight", 0, 1)).toBeNull();

    expect(formatLightboxCounter(0, 4)).toBe("1 / 4");
    expect(formatLightboxCounter(3, 4)).toBe("4 / 4");
    expect(formatLightboxCounter(0, 0)).toBe("0 / 0");
  });
});

describe("report clip rendering", () => {
  it("renders a sanitized clip with a play button and never renders a video element up front", () => {
    const html = renderToStaticMarkup(
      createElement(ReportClipCard, {
        fileName: "repro.mp4",
        sizeLabel: "2.4 MB",
        sanitized: true,
        posterDataUrl: "data:image/webp;base64,UklGRg==",
        onPlay: () => {},
        onSave: () => {},
      }),
    );

    expect(html).toContain('aria-label="Play clip: repro.mp4"');
    expect(html).toContain('src="data:image/webp;base64,UklGRg=="');
    expect(html).toContain("Save clip");
    expect(html).not.toContain("<video");
    expect(html).not.toContain(UNSANITIZED_CLIP_NOTICE);
  });

  it("renders an unsanitized clip as download-only with no play button or video element", () => {
    const html = renderToStaticMarkup(
      createElement(ReportClipCard, {
        fileName: "legacy.mp4",
        sizeLabel: "4.1 MB",
        sanitized: false,
        posterDataUrl: null,
        onPlay: () => {},
        onSave: () => {},
      }),
    );

    expect(html).toContain("legacy.mp4");
    expect(html).toContain("Save clip");
    expect(html).toContain(UNSANITIZED_CLIP_NOTICE);
    expect(html).not.toContain("Play clip:");
    expect(html).not.toContain("<video");
  });

  it("renders sanitized vs unsanitized clips in ReportDetailPage without auto-loading video bytes", () => {
    const loadClip = vi.fn(async () => null);
    const loadPoster = vi.fn(async () => null);
    const loadPreview = vi.fn(async () => null);

    const report = makeReport([
      {
        id: "clip-sanitized",
        kind: "clip",
        fileName: "clean-repro.mp4",
        contentType: "video/mp4",
        sizeBytes: 1_500_000,
        url: "/attachments/clip-sanitized",
        sanitized: true,
        posterUrl: "/attachments/clip-sanitized/poster",
      },
      {
        id: "clip-legacy",
        kind: "clip",
        fileName: "old-raw.mp4",
        contentType: "video/mp4",
        sizeBytes: 3_200_000,
        url: "/attachments/clip-legacy",
        sanitized: false,
        posterUrl: null,
      },
    ]);

    const html = renderToStaticMarkup(
      createElement(ReportDetailPage, {
        report,
        modTitle: "Project 05 Revive",
        alreadyMeToo: false,
        alreadyFlagged: false,
        onBack: () => {},
        onMeToo: async () => {},
        onFlag: async () => ({ outcome: "flagged" as const }),
        onLoadAttachmentPreview: loadPreview,
        onLoadAttachmentPoster: loadPoster,
        onLoadClip: loadClip,
        onSaveAttachment: async () => ({ outcome: "cancelled" as const }),
      }),
    );

    expect(html).toContain('aria-label="Play clip: clean-repro.mp4"');
    expect(html).not.toContain('aria-label="Play clip: old-raw.mp4"');
    expect(html).toContain(UNSANITIZED_CLIP_NOTICE);
    expect(html).not.toContain("<video");
    expect(loadClip).not.toHaveBeenCalled();
  });
});
