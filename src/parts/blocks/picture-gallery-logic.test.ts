import { describe, expect, it } from "vitest";
import { neighbourTile, scrollTopToReveal } from "./picture-gallery-logic";

describe("scrollTopToReveal", () => {
  const column = { top: 100, bottom: 400, scrollTop: 50 };

  it("stays where it is while the thumbnail is in view", () => {
    expect(scrollTopToReveal(column, { top: 150, bottom: 240 })).toBe(50);
  });

  it("scrolls down just enough for a thumbnail below the column", () => {
    // Its bottom is 60 below the column's bottom; the margin is kept in view too.
    expect(scrollTopToReveal(column, { top: 370, bottom: 460 })).toBe(
      50 + 60 + 4,
    );
  });

  it("scrolls up just enough for a thumbnail above the column, never past the top", () => {
    expect(scrollTopToReveal(column, { top: 60, bottom: 150 })).toBe(6);
    expect(
      scrollTopToReveal({ ...column, scrollTop: 10 }, { top: 60, bottom: 150 }),
    ).toBe(0);
  });
});

describe("neighbourTile", () => {
  it("moves one tile with the arrows and stops at the ends", () => {
    expect(neighbourTile("ArrowDown", 2, 8)).toBe(3);
    expect(neighbourTile("ArrowRight", 7, 8)).toBe(7);
    expect(neighbourTile("ArrowUp", 2, 8)).toBe(1);
    expect(neighbourTile("ArrowLeft", 0, 8)).toBe(0);
    expect(neighbourTile("Home", 5, 8)).toBe(0);
    expect(neighbourTile("End", 5, 8)).toBe(7);
  });

  it("ignores other keys and an empty gallery", () => {
    expect(neighbourTile("a", 2, 8)).toBeNull();
    expect(neighbourTile("ArrowDown", 0, 0)).toBeNull();
  });
});
