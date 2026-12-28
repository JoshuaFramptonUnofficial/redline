import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Teaser, type TeaserProps } from "./teaser";

function render(overrides: Partial<TeaserProps> = {}): string {
  return renderToStaticMarkup(
    createElement(Teaser, {
      offer: "none",
      gameRunning: false,
      onOpenListing: null,
      onSwitchOn: () => {},
      ...overrides,
    }),
  );
}

describe("the OpenRH page without OpenRH", () => {
  it("only says that it is coming while OpenRH is not listed", () => {
    const html = render();
    expect(html).toContain("Coming soon");
    expect(html).not.toContain("<button");
    expect(html).not.toMatch(/not installed/i);
  });

  it("leads to OpenRH's own listing once there is one", () => {
    const html = render({ offer: "install", onOpenListing: () => {} });
    expect(html).toContain("Get OpenRH");
    expect(html).not.toContain("Coming soon");
  });

  it("switches Redline's own copy on again, with the game closed", () => {
    expect(render({ offer: "switchOn" })).toContain("Switch on");
    expect(render({ offer: "switchOn" })).not.toContain("disabled=\"\"");
    expect(render({ offer: "switchOn", gameRunning: true })).toContain("disabled=\"\"");
  });
});
