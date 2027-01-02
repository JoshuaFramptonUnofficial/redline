import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DefenderHelp, isDefenderBlock } from "./defender-help";

describe("DefenderHelp", () => {
  it("is for a detection or a blocked file, not for a scan that broke", () => {
    expect(isDefenderBlock("Windows Defender flagged this file. It hasn't been installed.")).toBe(true);
    expect(isDefenderBlock("ReShade: Windows Defender blocked this file.")).toBe(true);
    expect(isDefenderBlock("Windows Defender couldn't check this file.")).toBe(false);
    expect(isDefenderBlock(null)).toBe(false);
  });

  it("names the folders and says that Redline's scan has to be off too", () => {
    const html = renderToStaticMarkup(<DefenderHelp folders={["C:\\Mods"]} />);
    expect(html).toContain("C:\\Mods");
    expect(html).toContain("Scan downloads with Windows Defender");
  });
});
