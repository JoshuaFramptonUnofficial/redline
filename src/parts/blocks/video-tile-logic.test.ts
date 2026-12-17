import { describe, expect, it } from "vitest";
import { createMockBridge } from "@/bridge/mockBridge";
import type { LauncherSettings } from "@/bridge/types";
import {
  embedSrc,
  isYoutubeId,
  pressAction,
  startFrame,
  VIDEO_FRAME_ALLOW,
  VIDEO_FRAME_FAILED,
  VIDEO_FRAME_REFERRER_POLICY,
  VIDEO_FRAME_SANDBOX,
  videoCaption,
} from "./video-tile-logic";

describe("the frame address", () => {
  it("is built only from an exact 11-character id", () => {
    expect(embedSrc("dQw4w9WgXcQ")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0",
    );
    expect(embedSrc("a_b-c1D2e3F")).toContain("/embed/a_b-c1D2e3F?");
    for (const bad of [
      "",
      "short",
      "dQw4w9WgXcQx",
      "dQw4w9WgXc/",
      "dQw4w9WgXcQ\n",
      "../../evil",
      "https://evil.example/x",
      "dQw4w9WgXc?",
      42,
      null,
      undefined,
    ]) {
      expect(embedSrc(bad), String(bad)).toBeNull();
    }
    expect(isYoutubeId("dQw4w9WgXcQ")).toBe(true);
    expect(isYoutubeId("dQw4w9WgXcQ ")).toBe(false);
  });

  it("keeps the frame attributes the rules call for", () => {
    expect(VIDEO_FRAME_SANDBOX).toBe("allow-scripts allow-same-origin allow-presentation");
    expect(VIDEO_FRAME_SANDBOX).not.toMatch(/top-navigation|popups|forms|downloads|modals/);
    expect(VIDEO_FRAME_REFERRER_POLICY).toBe("strict-origin-when-cross-origin");
    expect(VIDEO_FRAME_ALLOW).toBe("autoplay; encrypted-media; picture-in-picture; fullscreen");
  });
});

describe("what a press does", () => {
  it("opens the browser in the default mode, whatever the state", () => {
    expect(pressAction("browser", { kind: "idle" })).toBe("openBrowser");
    expect(pressAction("browser", { kind: "failed", message: "x" })).toBe("openBrowser");
  });

  it("loads the frame only from idle or failed in the inline mode", () => {
    expect(pressAction("inline", { kind: "idle" })).toBe("loadFrame");
    expect(pressAction("inline", { kind: "failed", message: "x" })).toBe("loadFrame");
    expect(pressAction("inline", { kind: "loading" })).toBe("none");
    expect(pressAction("inline", { kind: "playing", src: "x" })).toBe("none");
  });

  it("says what the tile does", () => {
    expect(videoCaption("browser", { kind: "idle" })).toBe("Opens YouTube");
    expect(videoCaption("inline", { kind: "idle" })).toMatch(/loads from YouTube when you press play/);
    expect(videoCaption("inline", { kind: "idle" })).not.toMatch(/Experimental/i);
    expect(videoCaption("inline", { kind: "playing", src: "x" })).toMatch(/Open in browser/);
  });
});

describe("starting the frame", () => {
  it("frames a valid id and refuses everything else", async () => {
    expect(await startFrame(async () => "dQw4w9WgXcQ")).toEqual({
      kind: "playing",
      src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0",
    });
    expect(await startFrame(async () => "not-an-id")).toEqual({
      kind: "failed",
      message: VIDEO_FRAME_FAILED,
    });
    expect(
      await startFrame(async () => {
        throw new Error("turned off");
      }),
    ).toEqual({ kind: "failed", message: VIDEO_FRAME_FAILED });
  });
});

describe("a press through the mock bridge", () => {
  const payload = {
    schemaVersion: 1,
    generatedAt: "2026-12-16T12:00:00Z",
    number: 1,
    status: [],
    news: [],
    builds: [],
    listings: [
      {
        id: "has.video",
        kind: "mod",
        category: "creature",
        title: "T",
        creator: "C",
        description: "D",
        coOwners: [],
        screenshots: [],
        parts: [],
        addons: [],
        donationLink: null,
        brokenForBuilds: [],
        versions: [],
        video: { youtubeId: "dQw4w9WgXcQ", title: "Trailer", thumbnail: null },
      },
    ],
  };
  const OFF: LauncherSettings = {
    startPage: "home",
    glassEnabled: true,
    cacheAutoClean: false,
    crashReports: false,
    videoInApp: false,
    uiScale: "auto",
  };

  function bridge() {
    const opened: string[] = [];
    return {
      opened,
      bridge: createMockBridge(async () => ({ payload, signature: "x" }), {
        onVideoOpened: (id) => opened.push(id),
      }),
    };
  }

  it("with the switch off, the press opens the browser and nothing is framed", async () => {
    const { bridge: b, opened } = bridge();
    await b.settings.set(OFF);
    expect((await b.settings.get()).videoInApp).toBe(false);
    expect(pressAction("browser", { kind: "idle" })).toBe("openBrowser");
    await b.video.open("has.video");
    expect(opened).toEqual(["dQw4w9WgXcQ"]);
    // Even if something asked for a frame, the bridge refuses while the switch is off.
    expect(await startFrame(() => b.video.embedId("has.video"))).toEqual({
      kind: "failed",
      message: VIDEO_FRAME_FAILED,
    });
  });

  it("the switch is on to begin with", async () => {
    const { bridge: b } = bridge();
    expect((await b.settings.get()).videoInApp).toBe(true);
  });

  it("with the switch on, the first press frames the video and the browser button still opens it", async () => {
    const { bridge: b, opened } = bridge();
    expect(pressAction("inline", { kind: "idle" })).toBe("loadFrame");
    const next = await startFrame(() => b.video.embedId("has.video"));
    expect(next).toEqual({
      kind: "playing",
      src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0",
    });
    expect(opened).toEqual([]);
    await b.video.open("has.video");
    expect(opened).toEqual(["dQw4w9WgXcQ"]);
  });
});
