import { describe, expect, it } from "vitest";
import { resolveTile, TILE_HOVER, tileLabel, type TileState } from "./tile-state";

const BASE_INSTALLED: TileState = {
  installed: true,
  on: true,
  kind: "mod",
  update: false,
  marked: false,
  needsNewerGame: false,
  installing: null,
  favourite: false,
  scanned: true,
  gameRunning: false,
};

const BASE_BROWSE: TileState = {
  ...BASE_INSTALLED,
  installed: false,
  on: false,
  scanned: false,
};

describe("resolveTile — each row of DESIGN-LANGUAGE 4.3", () => {
  it("on, scanned: full picture, red outline, shield, switch and version", () => {
    expect(resolveTile(BASE_INSTALLED)).toEqual({
      picture: "full",
      outline: true,
      tape: false,
      marks: ["shield"],
      strip: "switch",
      showVersion: true,
      progress: false,
    });
  });

  it("on, unscanned: no shield", () => {
    expect(resolveTile({ ...BASE_INSTALLED, scanned: false }).marks).toEqual([]);
  });

  it("off: dimmed picture, no outline, shield kept when scanned", () => {
    expect(resolveTile({ ...BASE_INSTALLED, on: false })).toEqual({
      picture: "dimmed",
      outline: false,
      tape: false,
      marks: ["shield"],
      strip: "switch",
      showVersion: true,
      progress: false,
    });
  });

  it("update waiting: adds update mark alongside on/off look", () => {
    const onLook = resolveTile({ ...BASE_INSTALLED, update: true });
    expect(onLook.picture).toBe("full");
    expect(onLook.outline).toBe(true);
    expect(onLook.marks).toEqual(["shield", "update"]);

    const offLook = resolveTile({ ...BASE_INSTALLED, on: false, update: true });
    expect(offLook.picture).toBe("dimmed");
    expect(offLook.outline).toBe(false);
    expect(offLook.marks).toEqual(["shield", "update"]);
  });

  it("creator marked not working: adds caution tape and warning mark", () => {
    const onLook = resolveTile({ ...BASE_INSTALLED, marked: true });
    expect(onLook).toEqual({
      picture: "full",
      outline: true,
      tape: true,
      marks: ["shield", "warning"],
      strip: "switch",
      showVersion: true,
      progress: false,
    });
  });

  it("a pack with a required part missing: the same caution tape and amber warning, with its own words", () => {
    const look = resolveTile({ ...BASE_INSTALLED, kind: "pack", missingParts: true });
    expect(look).toEqual({
      picture: "full",
      outline: true,
      tape: true,
      marks: ["shield", "missing"],
      strip: "switch",
      showVersion: true,
      progress: false,
    });
    expect(TILE_HOVER.missing).not.toBe(TILE_HOVER.warning);
    expect(tileLabel({ ...BASE_INSTALLED, kind: "pack", missingParts: true }, "Pack", "Me")).toContain(
      "parts missing",
    );
    // Nothing is said when no required part is missing (an optional one never counts).
    expect(resolveTile({ ...BASE_INSTALLED, kind: "pack", missingParts: false }).tape).toBe(false);
  });

  it("a version pulled as unsafe: tape and the amber warning too, with its own words", () => {
    const look = resolveTile({ ...BASE_INSTALLED, pulledUnsafe: true });
    expect(look.tape).toBe(true);
    expect(look.marks).toEqual(["shield", "unsafe"]);
    expect(tileLabel({ ...BASE_INSTALLED, pulledUnsafe: true }, "Mod", "Me")).toContain(
      "pulled as unsafe",
    );
  });

  it("a creator's mark and a missing part both show, in a fixed order", () => {
    expect(
      resolveTile({ ...BASE_INSTALLED, update: true, marked: true, missingParts: true }).marks,
    ).toEqual(["shield", "update", "warning", "missing"]);
    // A tile made for a newer game still wins over every warning.
    expect(
      resolveTile({ ...BASE_INSTALLED, needsNewerGame: true, missingParts: true }).marks,
    ).toEqual(["lock"]);
  });

  it("needs a newer game: grey picture, caution tape, lock mark, no outline, no shield", () => {
    expect(resolveTile({ ...BASE_BROWSE, needsNewerGame: true })).toEqual({
      picture: "grey",
      outline: false,
      tape: true,
      marks: ["lock"],
      strip: "none",
      showVersion: false,
      progress: false,
    });
  });

  it("installing (including 0%): dimmed picture, no outline, progress ring, no strip, no version", () => {
    for (const pct of [0, 42, 100]) {
      expect(resolveTile({ ...BASE_INSTALLED, update: true, installing: pct })).toEqual({
        picture: "dimmed",
        outline: false,
        tape: false,
        marks: ["shield"],
        strip: "none",
        showVersion: false,
        progress: true,
      });
    }
  });

  it("favourite does not change TileLook", () => {
    expect(resolveTile({ ...BASE_INSTALLED, favourite: true })).toEqual(
      resolveTile({ ...BASE_INSTALLED, favourite: false }),
    );
  });

  it("game running replaces the switch with a lock", () => {
    expect(resolveTile({ ...BASE_INSTALLED, gameRunning: true })).toEqual({
      picture: "full",
      outline: true,
      tape: false,
      marks: ["shield"],
      strip: "lock",
      showVersion: true,
      progress: false,
    });
  });
});

describe("resolveTile — combinations and edge cases", () => {
  it("off and marked keeps dimmed picture with tape and warning", () => {
    expect(resolveTile({ ...BASE_INSTALLED, on: false, marked: true })).toEqual({
      picture: "dimmed",
      outline: false,
      tape: true,
      marks: ["shield", "warning"],
      strip: "switch",
      showVersion: true,
      progress: false,
    });
  });

  it("needs a newer game wins over every other state", () => {
    const variants: Partial<TileState>[] = [
      { on: true, scanned: true },
      { on: false, scanned: true },
      { update: true },
      { marked: true },
      { installing: 50 },
      { gameRunning: true },
      { favourite: true },
      { kind: "pack" },
      { kind: "tool" },
      {
        installed: true,
        on: true,
        update: true,
        marked: true,
        installing: 75,
        favourite: true,
        scanned: true,
        gameRunning: true,
      },
    ];

    for (const variant of variants) {
      const look = resolveTile({ ...BASE_INSTALLED, ...variant, needsNewerGame: true });
      expect(look.picture).toBe("grey");
      expect(look.outline).toBe(false);
      expect(look.tape).toBe(true);
      expect(look.marks).toEqual(["lock"]);
      expect(look.marks).not.toContain("shield");
      expect(look.strip).toBe("none");
      expect(look.progress).toBe(false);
      expect(look.showVersion).toBe(true);
    }

    const browseLocked = resolveTile({ ...BASE_BROWSE, needsNewerGame: true });
    expect(browseLocked.showVersion).toBe(false);
  });

  it("a tool never has a switch, a locked switch or a red outline", () => {
    const onTool = resolveTile({ ...BASE_INSTALLED, kind: "tool", on: true, update: true });
    expect(onTool).toEqual({
      picture: "full",
      outline: false,
      tape: false,
      marks: ["shield", "update"],
      strip: "none",
      showVersion: true,
      progress: false,
    });

    const offTool = resolveTile({ ...BASE_INSTALLED, kind: "tool", on: false, gameRunning: true });
    expect(offTool.picture).toBe("full");
    expect(offTool.outline).toBe(false);
    expect(offTool.strip).toBe("none");
    expect(offTool.showVersion).toBe(true);
  });

  it("a pack behaves like a single mod with its own switch and outline", () => {
    const onPack = resolveTile({ ...BASE_INSTALLED, kind: "pack", on: true });
    expect(onPack.outline).toBe(true);
    expect(onPack.strip).toBe("switch");

    const offPack = resolveTile({ ...BASE_INSTALLED, kind: "pack", on: false, gameRunning: true });
    expect(offPack.picture).toBe("dimmed");
    expect(offPack.outline).toBe(false);
    expect(offPack.strip).toBe("lock");
  });

  it("an uninstalled mod has no outline, no strip, no version and no shield", () => {
    expect(
      resolveTile({
        ...BASE_BROWSE,
        on: true,
        scanned: true,
        gameRunning: true,
      }),
    ).toEqual({
      picture: "full",
      outline: false,
      tape: false,
      marks: [],
      strip: "none",
      showVersion: false,
      progress: false,
    });
  });

  it("an installing mod hides its waiting update mark but keeps a creator warning", () => {
    const look = resolveTile({
      ...BASE_INSTALLED,
      update: true,
      marked: true,
      installing: 30,
      gameRunning: true,
    });
    expect(look).toEqual({
      picture: "dimmed",
      outline: false,
      tape: true,
      marks: ["shield", "warning"],
      strip: "none",
      showVersion: false,
      progress: true,
    });
  });

  it("returns marks in the fixed order: shield, update, warning, lock", () => {
    const look = resolveTile({
      ...BASE_INSTALLED,
      scanned: true,
      update: true,
      marked: true,
    });
    expect(look.marks).toEqual(["shield", "update", "warning"]);

    const locked = resolveTile({
      ...BASE_INSTALLED,
      scanned: true,
      update: true,
      marked: true,
      needsNewerGame: true,
    });
    expect(locked.marks).toEqual(["lock"]);
  });
});

describe("tileLabel", () => {
  it("describes an installed active mod with version and waiting update", () => {
    expect(
      tileLabel(
        { ...BASE_INSTALLED, update: true },
        "Project 05 Revive",
        "Joshua Frampton",
        "2.2.1",
      ),
    ).toBe("Project 05 Revive by Joshua Frampton, on, version 2.2.1, update waiting");
  });

  it("describes an off marked mod", () => {
    expect(
      tileLabel(
        { ...BASE_INSTALLED, on: false, marked: true },
        "Project 05 Revive",
        "Joshua Frampton",
        "2.2.0",
      ),
    ).toBe("Project 05 Revive by Joshua Frampton, off, version 2.2.0, not working on your game");
  });

  it("describes an uninstalled favourite needing a newer game", () => {
    expect(
      tileLabel(
        { ...BASE_BROWSE, needsNewerGame: true, favourite: true },
        "Project 05 Revive",
        "Joshua Frampton",
        "3.0.0",
      ),
    ).toBe("Project 05 Revive by Joshua Frampton, not installed, needs a newer game, favourite");
  });

  it("describes an installing mod without version or waiting update", () => {
    expect(
      tileLabel(
        { ...BASE_INSTALLED, update: true, installing: 60 },
        "Project 05 Revive",
        "Joshua Frampton",
        "2.2.1",
      ),
    ).toBe("Project 05 Revive by Joshua Frampton, installing");
  });

  it("describes an installed tool without on or off", () => {
    expect(
      tileLabel({ ...BASE_INSTALLED, kind: "tool" }, "Melon", "Ztmy", "1.0.0"),
    ).toBe("Melon by Ztmy, installed, version 1.0.0");
  });
});

describe("TILE_HOVER", () => {
  it("keeps the fixed texts from the specifications word for word", () => {
    expect(TILE_HOVER.shield).toBe(
      "Defender found nothing known on this PC; mods are made by players.",
    );
    expect(TILE_HOVER.gameRunning).toBe("Close the game first");
  });

  it("keeps every hover text to at most 75 characters with no exclamation marks or banned words", () => {
    for (const [key, text] of Object.entries(TILE_HOVER)) {
      expect(text.length, `${key} is too long`).toBeLessThanOrEqual(75);
      expect(text.length, `${key} is empty`).toBeGreaterThan(0);
      expect(text, `${key} has an exclamation mark`).not.toContain("!");
      expect(text.toLowerCase(), `${key} uses banned wording`).not.toMatch(
        /\b(great|optional)\b|don't worry/,
      );
    }
  });
});
