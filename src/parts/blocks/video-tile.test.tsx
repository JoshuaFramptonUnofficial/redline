import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PictureGallery, type GalleryVideo } from "./picture-gallery";
import { VideoTile } from "./video-tile";

const PICTURES = [
  { src: "https://files.wotwmods.download/pics/a.b/1.webp", alt: "one" },
  { src: "https://files.wotwmods.download/pics/a.b/2.webp", alt: "two" },
];

function video(over: Partial<GalleryVideo> = {}): GalleryVideo {
  return {
    title: "Official trailer",
    thumbnail: "",
    mode: "browser",
    onOpenBrowser: () => {},
    ...over,
  };
}

function gallery(v?: GalleryVideo, pictures = PICTURES): string {
  return renderToStaticMarkup(createElement(PictureGallery, { pictures, video: v }));
}

describe("the gallery with a video", () => {
  it("puts the video first, with a play badge, and keeps the pictures after it", () => {
    const html = gallery(video());
    const videoAt = html.indexOf('aria-label="Video"');
    expect(videoAt).toBeGreaterThan(-1);
    expect(videoAt).toBeLessThan(html.indexOf('aria-label="Picture 1"'));
    expect(videoAt).toBeLessThan(html.indexOf('aria-label="Picture 2"'));
    // The first tile is selected, so the stage is the video tile with its label.
    expect(html).toContain('aria-label="Play video: Official trailer"');
    expect(html).toContain("Opens YouTube");
    expect(html).toContain("lucide-play");
    expect(html).not.toContain("<iframe");
  });

  it("shows a plain dark tile with the title when there is no thumbnail", () => {
    const html = renderToStaticMarkup(
      createElement(VideoTile, {
        title: "Official trailer",
        thumbnail: "",
        mode: "browser",
        onOpenBrowser: () => {},
      }),
    );
    expect(html).toContain("Official trailer");
    expect(html).toContain("from-raised to-black");
    expect(html).not.toContain("<img");
    expect(html).toContain("lucide-play");
  });

  it("uses the thumbnail picture when there is one", () => {
    const html = renderToStaticMarkup(
      createElement(VideoTile, {
        title: null,
        thumbnail: "https://files.wotwmods.download/pics/a.b/video.webp",
        mode: "browser",
        onOpenBrowser: () => {},
      }),
    );
    expect(html).toContain('src="https://files.wotwmods.download/pics/a.b/video.webp"');
    expect(html).toContain('aria-label="Play video: Video"');
  });

  it("leaves a gallery without a video unchanged", () => {
    const html = gallery(undefined);
    expect(html).not.toContain('aria-label="Video"');
    expect(html).not.toContain("Opens YouTube");
    expect(html).toContain('aria-label="Picture 1"');
    expect(html).toContain('src="https://files.wotwmods.download/pics/a.b/1.webp"');
  });

  it("shows a lone video without a strip", () => {
    const html = gallery(video(), []);
    expect(html).toContain("Opens YouTube");
    expect(html).not.toContain('aria-label="Pictures"');
  });
});

describe("the video tile before anything is pressed", () => {
  it("in the inline mode shows the note and the browser button, and frames nothing", () => {
    const html = renderToStaticMarkup(
      createElement(VideoTile, {
        title: "T",
        thumbnail: "",
        mode: "inline",
        onOpenBrowser: () => {},
        loadEmbedId: async () => "dQw4w9WgXcQ",
      }),
    );
    expect(html).toContain("loads from YouTube when you press play");
    expect(html).not.toContain("Experimental");
    expect(html).toContain("Open in browser");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain("youtube");
  });

  it("falls back to the browser way when the inline mode has no way to ask for the id", () => {
    const html = renderToStaticMarkup(
      createElement(VideoTile, { title: "T", thumbnail: "", mode: "inline", onOpenBrowser: () => {} }),
    );
    expect(html).toContain("Opens YouTube");
    expect(html).not.toContain("Open in browser");
  });
});
