import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LABEL_PILL_HOVER, LabelPill, ListingLabelPills } from "./label-pill";
import { TESTING_PILL_HOVER, TestingPill } from "./testing-pill";

describe("LabelPill and ListingLabelPills", () => {
  it("renders Featured (gold), Testing (amber), and Updated (green/teal) in canonical order", () => {
    const html = renderToStaticMarkup(
      createElement(ListingLabelPills, {
        labels: ["updated", "testing", "featured"],
      }),
    );

    const featuredIdx = html.indexOf('data-listing-label="featured"');
    const testingIdx = html.indexOf('data-listing-label="testing"');
    const updatedIdx = html.indexOf('data-listing-label="updated"');

    expect(featuredIdx).toBeGreaterThan(-1);
    expect(testingIdx).toBeGreaterThan(featuredIdx);
    expect(updatedIdx).toBeGreaterThan(testingIdx);

    expect(html).toContain("border-featured-border bg-featured-bg");
    expect(html).toContain("text-featured-text");
    expect(html).toContain("border-testing-border bg-testing-bg");
    expect(html).toContain("text-testing-text");
    expect(html).toContain("border-updated-border bg-updated-bg");
    expect(html).toContain("text-updated-text");

    expect(html).toContain(`Featured: ${LABEL_PILL_HOVER.featured}`);
    expect(html).toContain(`Testing: ${LABEL_PILL_HOVER.testing}`);
    expect(html).toContain(`Updated: ${LABEL_PILL_HOVER.updated}`);
  });

  it("uses compact high-contrast pill classes over artwork when compact is true", () => {
    const html = renderToStaticMarkup(
      createElement(ListingLabelPills, {
        labels: ["featured", "testing", "updated"],
        compact: true,
      }),
    );

    expect(html).toContain("border-featured-pill-border bg-featured-pill-bg");
    expect(html).toContain("text-featured-pill-text");
    expect(html).toContain("border-testing-pill-border bg-testing-pill-bg");
    expect(html).toContain("text-testing-pill-text");
    expect(html).toContain("border-updated-pill-border bg-updated-pill-bg");
    expect(html).toContain("text-updated-pill-text");
  });

  it("renders nothing when no known labels are active", () => {
    expect(renderToStaticMarkup(createElement(ListingLabelPills, { labels: [] }))).toBe("");
    expect(renderToStaticMarkup(createElement(ListingLabelPills, { labels: ["unknown"] }))).toBe("");
  });

  it("keeps TestingPill exported and backwards compatible", () => {
    expect(TESTING_PILL_HOVER).toBe("The creator marked this mod as in testing");
    expect(LABEL_PILL_HOVER.featured).toBe("Featured by the Redline team");
    expect(LABEL_PILL_HOVER.updated).toBe("Recently updated");

    const testingHtml = renderToStaticMarkup(createElement(TestingPill));
    const labelHtml = renderToStaticMarkup(createElement(LabelPill, { label: "testing" }));
    expect(testingHtml).toBe(labelHtml);
    expect(testingHtml).toContain("Testing");
  });
});
