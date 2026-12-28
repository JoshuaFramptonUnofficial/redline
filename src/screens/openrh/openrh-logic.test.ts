import { describe, expect, it } from "vitest";
import { createMockOpenRh } from "@/bridge/mockOpenrh";
import type {
  OpenRhLastRun,
  OpenRhSetting,
  OpenRhStatus,
  OpenRhValue,
} from "@/bridge/openrh";
import {
  appendLogLines,
  filterLogLines,
  formatRunId,
  groupModules,
  isKeySetting,
  isUncheckedBuild,
  keyLabel,
  logText,
  MAX_LOG_LINES,
  openRhOffer,
  parseSettingText,
  patchName,
  pressedKeyName,
  searchSettings,
  settingName,
  settingText,
  type PressedKey,
} from "./openrh-logic";

const RAW = [
  "[21:18:15.232] [MelonLoader.Bootstrap] Using UnityPlayer: 'x'",
  "",
  "[21:18:15.720] ------------------------------",
  "[21:18:15.722] MelonLoader v0.7.5 Open-Beta",
  "[21:18:22.023] [WARNING] [Il2CppInterop] Class::Init signatures have been exhausted",
  "[21:18:23.000] [ERROR] [Example] It broke.",
  "   at Example.Load(String name)",
  "[21:18:24.000] [OpenRH] [SafePatch] fine",
];

describe("the terminal's lines", () => {
  it("reads time, level and source, and leaves out empty rows", () => {
    const lines = appendLogLines([], RAW);
    expect(lines.map((line) => [line.time, line.level, line.source, line.text])).toEqual([
      ["21:18:15", "info", "MelonLoader.Bootstrap", "Using UnityPlayer: 'x'"],
      ["21:18:15", "info", "", "MelonLoader v0.7.5 Open-Beta"],
      ["21:18:22", "warning", "Il2CppInterop", "Class::Init signatures have been exhausted"],
      ["21:18:23", "error", "Example", "It broke."],
      ["", "error", "", "   at Example.Load(String name)"],
      ["21:18:24", "info", "OpenRH", "[SafePatch] fine"],
    ]);
  });

  it("gives the same rows whether the log comes at once or in pieces", () => {
    let shown = appendLogLines([], []);
    for (const line of RAW) shown = appendLogLines(shown, [line]);
    expect(shown).toEqual(appendLogLines([], RAW));
  });

  it("keeps only the newest lines and never repeats a key", () => {
    const many = Array.from({ length: MAX_LOG_LINES + 50 }, (_, i) => `[21:18:15.000] line ${i}`);
    const lines = appendLogLines(appendLogLines([], many), RAW);
    expect(lines).toHaveLength(MAX_LOG_LINES);
    expect(new Set(lines.map((line) => line.key)).size).toBe(MAX_LOG_LINES);
    expect(lines[lines.length - 1]?.text).toBe("[SafePatch] fine");
  });

  it("filters by level and text; errors also show under warnings", () => {
    const lines = appendLogLines([], RAW);
    expect(filterLogLines(lines, "warning", "")).toHaveLength(3);
    expect(filterLogLines(lines, "error", "")).toHaveLength(2);
    expect(filterLogLines(lines, "all", " openrh ")).toHaveLength(1);
  });

  it("copies back what the log said", () => {
    const text = logText(filterLogLines(appendLogLines([], RAW), "error", ""));
    expect(text).toBe("[21:18:23] [ERROR] [Example] It broke.\n   at Example.Load(String name)");
  });
});

describe("the page's facts", () => {
  const status = (gameBuild: number | null, checkedBuilds: number[]) =>
    ({ gameBuild, checkedBuilds }) as OpenRhStatus;

  it("warns about a build only when both sides are known", () => {
    expect(isUncheckedBuild(status(3, [1, 2]))).toBe(true);
    expect(isUncheckedBuild(status(2, [1, 2]))).toBe(false);
    expect(isUncheckedBuild(status(null, [1]))).toBe(false);
    expect(isUncheckedBuild(status(3, []))).toBe(false);
  });

  it("names a run by its file", () => {
    expect(formatRunId("2026-12-26_21-18-15.log")).toBe("26 Dec, 21:18");
    expect(formatRunId("strange.log")).toBe("strange.log");
  });

  it("puts patches with their module and the loader's own last", () => {
    const patch = (id: string, moduleId: string, state = "Applied") => ({
      id,
      moduleId,
      state,
      reason: null,
    });
    const run: OpenRhLastRun = {
      startedAtUtc: "",
      steamBuildId: null,
      legacyMelonMods: [],
      modules: [
        { id: "a", name: "A", version: "1", author: "", status: "Active", note: null },
        { id: "b", name: "B", version: "1", author: "", status: "Dormant", note: "n" },
        { id: "c", name: "C", version: "1", author: "", status: "Failed", note: null },
      ],
      patches: [patch("openrh.core.x", "openrh.core"), patch("a.y", "a")],
    };
    expect(groupModules(run).map((group) => [group.id, group.look, group.patches.length])).toEqual([
      ["a", "on", 1],
      ["b", "waiting", 0],
      ["c", "broken", 0],
      ["openrh.core", "on", 1],
    ]);
    expect(patchName(patch("a.dev_menu_list", "a"))).toBe("Dev menu list");
  });
});

describe("settings", () => {
  it("makes names out of keys", () => {
    expect(settingName("F18_TopSpeed")).toBe("F18 top speed");
    expect(settingName("ParkWhenHosting")).toBe("Park when hosting");
    expect(settingName("IS7_ForwardKmh")).toBe("IS7 forward kmh");
    expect(settingName("EnableHO2UberpodHorns")).toBe("Enable HO2 uberpod horns");
  });

  it("are found by name, help and mod, in every file", async () => {
    const files = await createMockOpenRh().settings();
    const found = (query: string) =>
      searchSettings(files, query, (id) => (id === "example.pack" ? "Example pack" : "OpenRH"))
        .flatMap((file) => file.settings)
        .map((setting) => setting.key);
    expect(found("speed")).toEqual(["F18_TopSpeed"]);
    expect(found("key")).toEqual(["SniperViewKey", "OverlayKey"]);
    expect(found("example mouse")).toEqual(["SniperViewKey"]);
    expect(found("nothing like it")).toEqual([]);
  });

  it("take a pressed key by the name the game has for it", () => {
    const press = (code: string, held: Partial<PressedKey> = {}) => ({
      code,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...held,
    });
    const names = ["KeyG", "Digit1", "ArrowUp", "Backquote", "NumpadAdd", "ShiftLeft", "F5"];
    expect(names.map((code) => pressedKeyName(press(code), false))).toEqual([
      "G",
      "Digit1",
      "UpArrow",
      "Backquote",
      "NumpadPlus",
      "LeftShift",
      "F5",
    ]);
    const held = { ctrlKey: true, shiftKey: true };
    expect(pressedKeyName(press("Insert", held), true)).toBe("Ctrl+Shift+Insert");
    expect(pressedKeyName(press("Insert", held), false)).toBe("Insert");
    expect(pressedKeyName(press("ControlLeft", held), true)).toBeNull();
    for (const code of ["MediaPlayPause", "PrintScreen", "MetaLeft", "ContextMenu", "Escape"]) {
      expect(pressedKeyName(press(code), false)).toBeNull();
      expect(pressedKeyName(press(code, held), true)).toBeNull();
    }
    for (const code of ["F4", "Tab", "Enter", "Space"]) {
      expect(pressedKeyName(press(code, { altKey: true }), true)).toBeNull();
      expect(pressedKeyName(press(code), true)).toBe(code);
    }
    expect(keyLabel("Ctrl+Digit1")).toBe("Ctrl + 1");
    expect(keyLabel("LeftBracket")).toBe("Left bracket");
    expect(keyLabel("")).toBe("None");
  });

  it("know which of them hold a key", () => {
    const setting = (key: string, value: OpenRhValue): OpenRhSetting => ({
      section: "S",
      key,
      description: "",
      value,
    });
    const text: OpenRhValue = { type: "text", value: "G" };
    expect(isKeySetting(setting("SniperViewKey", text))).toBe(true);
    expect(isKeySetting(setting("F18_KeyGear", text))).toBe(true);
    expect(isKeySetting(setting("KeyboardLayout", text))).toBe(false);
    expect(isKeySetting(setting("UseKey", { type: "bool", value: true }))).toBe(false);
  });

  it("shows a stored float as it was typed", () => {
    expect(settingText({ type: "float", value: 59.599998474121094 })).toBe("59.6");
    expect(settingText({ type: "float", value: 1 })).toBe("1");
  });

  it("takes only a value of the same kind", () => {
    const float: OpenRhValue = { type: "float", value: 1 };
    const int: OpenRhValue = { type: "int", value: 1 };
    expect(parseSettingText(float, " 1,5 ")).toEqual({ type: "float", value: 1.5 });
    expect(parseSettingText(float, "fast")).toBeNull();
    expect(parseSettingText(float, "")).toBeNull();
    expect(parseSettingText(int, "3")).toEqual({ type: "int", value: 3 });
    expect(parseSettingText(int, "3.5")).toBeNull();
    expect(parseSettingText({ type: "text", value: "" }, " Insert ")).toEqual({
      type: "text",
      value: "Insert",
    });
  });
});

describe("how OpenRH can be had", () => {
  it("only teases while it is not listed", () => {
    expect(openRhOffer(false, null)).toBe("none");
  });

  it("leads to its listing, also when Redline's copy is on but gone from the folder", () => {
    expect(openRhOffer(true, null)).toBe("install");
    expect(openRhOffer(true, true)).toBe("install");
  });

  it("switches Redline's own copy on again, listed or not", () => {
    expect(openRhOffer(true, false)).toBe("switchOn");
    expect(openRhOffer(false, false)).toBe("switchOn");
  });
});
