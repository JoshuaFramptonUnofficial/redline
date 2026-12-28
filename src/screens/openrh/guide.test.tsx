import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Guide } from "./guide";

describe("the guide tab, for modders", () => {
  it("shows neither the guides nor the request button while OpenRH is not listed", () => {
    const html = renderToStaticMarkup(createElement(Guide, { onAskForFeature: null }));
    expect(html).toContain("Make your own mod");
    expect(html).not.toContain("wotwmods.download/openrh");
    expect(html).not.toContain("Ask for a feature");
  });

  it("leads to the guides and to a request once OpenRH is listed", () => {
    const html = renderToStaticMarkup(createElement(Guide, { onAskForFeature: () => {} }));
    expect(html).toContain('href="https://wotwmods.download/openrh/"');
    expect(html).toContain("Ask for a feature");
  });
});
