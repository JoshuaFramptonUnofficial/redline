import { describe, expect, it } from "vitest";
import {
  isEditableTarget,
  shouldBlockBrowserShortcut,
  type KeyboardShortcutLike,
} from "./native-chrome";

function key(
  k: string,
  mods: Partial<Omit<KeyboardShortcutLike, "key">> = {},
): KeyboardShortcutLike {
  return {
    key: k,
    ctrlKey: mods.ctrlKey ?? false,
    metaKey: mods.metaKey ?? false,
    altKey: mods.altKey ?? false,
    shiftKey: mods.shiftKey ?? false,
  };
}

describe("isEditableTarget", () => {
  it("allows text inputs, search fields, textareas, and contentEditable nodes", () => {
    expect(isEditableTarget({ tagName: "INPUT", type: "text" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "INPUT", type: "search" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "INPUT", type: "" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
  });

  it("blocks non-text controls and general app chrome", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: "DIV" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "IMG" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "INPUT", type: "checkbox" } as unknown as EventTarget)).toBe(
      false,
    );
    expect(isEditableTarget({ tagName: "INPUT", type: "radio" } as unknown as EventTarget)).toBe(
      false,
    );
  });
});

describe("shouldBlockBrowserShortcut", () => {
  it("blocks browser reload, print, save, view-source, find, and history keys in all builds", () => {
    for (const isDev of [true, false]) {
      expect(shouldBlockBrowserShortcut(key("F5"), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("F3"), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("r", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("R", { ctrlKey: true, shiftKey: true }), isDev)).toBe(
        true,
      );
      expect(shouldBlockBrowserShortcut(key("p", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("s", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("u", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("f", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("g", { ctrlKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("ArrowLeft", { altKey: true }), isDev)).toBe(true);
      expect(shouldBlockBrowserShortcut(key("ArrowRight", { altKey: true }), isDev)).toBe(true);
    }
  });

  it("blocks DevTools shortcuts in release builds while leaving dev builds usable", () => {
    expect(shouldBlockBrowserShortcut(key("F12"), false)).toBe(true);
    expect(shouldBlockBrowserShortcut(key("I", { ctrlKey: true, shiftKey: true }), false)).toBe(
      true,
    );
    expect(shouldBlockBrowserShortcut(key("J", { ctrlKey: true, shiftKey: true }), false)).toBe(
      true,
    );
    expect(shouldBlockBrowserShortcut(key("C", { ctrlKey: true, shiftKey: true }), false)).toBe(
      true,
    );

    expect(shouldBlockBrowserShortcut(key("F12"), true)).toBe(false);
    expect(shouldBlockBrowserShortcut(key("I", { ctrlKey: true, shiftKey: true }), true)).toBe(
      false,
    );
  });

  it("preserves standard copy/paste/cut/select-all/undo and navigation keys", () => {
    for (const shortcut of [
      key("c", { ctrlKey: true }),
      key("v", { ctrlKey: true }),
      key("x", { ctrlKey: true }),
      key("a", { ctrlKey: true }),
      key("z", { ctrlKey: true }),
      key("y", { ctrlKey: true }),
      key("Escape"),
      key("Enter"),
      key("Tab"),
    ]) {
      expect(shouldBlockBrowserShortcut(shortcut, false)).toBe(false);
      expect(shouldBlockBrowserShortcut(shortcut, true)).toBe(false);
    }
  });
});
