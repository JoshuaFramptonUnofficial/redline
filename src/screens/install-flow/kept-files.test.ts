import { describe, expect, it } from "vitest";
import type { OverlayKeptFile } from "@/bridge/types";
import { describeKeptFiles, keptFilesOf } from "./kept-files";

const file = (path: string, fate: OverlayKeptFile["fate"]): OverlayKeptFile => ({ path, fate });

describe("describeKeptFiles", () => {
  it("says nothing when no file was changed", () => {
    expect(describeKeptFiles([])).toBeNull();
  });

  it("names a kept file by its file name, not its path", () => {
    expect(describeKeptFiles([file("ReShade.ini", "keptInPlace")])).toBe(
      "Kept your changes to ReShade.ini.",
    );
    expect(describeKeptFiles([file("reshade-shaders/Shaders/BEV.fx", "keptInPlace")])).toBe(
      "Kept your changes to BEV.fx.",
    );
  });

  it("lists up to three names and counts the rest", () => {
    const many = ["a.ini", "b.ini", "c.ini", "d.ini", "e.ini"].map((path) =>
      file(path, "keptInPlace"),
    );
    expect(describeKeptFiles(many.slice(0, 2))).toBe("Kept your changes to a.ini and b.ini.");
    expect(describeKeptFiles(many.slice(0, 3))).toBe("Kept your changes to a.ini, b.ini and c.ini.");
    expect(describeKeptFiles(many)).toBe("Kept your changes to a.ini, b.ini and 3 more.");
  });

  it("gives one sentence per outcome, in a fixed order", () => {
    const text = describeKeptFiles([
      file("dxgi.cfg", "movedAside"),
      file("ReShade.ini", "keptInPlace"),
    ]);
    expect(text).toBe(
      "Kept your changes to ReShade.ini. Saved your copy of dxgi.cfg in Redline's Overlays folder, because the update has its own version of that file.",
    );
  });

  it("words switching off and removing plainly", () => {
    expect(describeKeptFiles([file("ReShade.ini", "savedForLater")])).toBe(
      "Saved your changes to ReShade.ini. They come back when you turn this on.",
    );
    expect(describeKeptFiles([file("ReShade.ini", "keptCopy")])).toBe(
      "Kept a copy of your changed ReShade.ini in Redline's Overlays folder.",
    );
  });
});

describe("keptFilesOf", () => {
  it("reads the list from a result, or none", () => {
    expect(keptFilesOf({ outcome: "ok", keptFiles: [file("a", "keptCopy")] })).toEqual([
      file("a", "keptCopy"),
    ]);
    expect(keptFilesOf({ outcome: "ok" })).toEqual([]);
    expect(keptFilesOf({ outcome: "ok", keptFiles: "nope" })).toEqual([]);
  });
});
