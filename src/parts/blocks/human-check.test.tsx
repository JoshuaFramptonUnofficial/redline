import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HumanCheck } from "./human-check";
import { HUMAN_CHECK_LINE, type HumanCheckState } from "./human-check-logic";
import type { HumanCheckHandle } from "./use-human-check";

function handle(state: HumanCheckState, standIn = false): HumanCheckHandle {
  return {
    state,
    token: state.kind === "verified" ? state.token : null,
    standIn,
    frameKey: 0,
    frameRef: () => {},
    resetToken: () => {},
    retry: () => {},
  };
}

function html(check: HumanCheckHandle): string {
  return renderToStaticMarkup(createElement(HumanCheck, { check }));
}

describe("the quick check part", () => {
  it("shows the heading, the one frame at 300 by 65 and the Turnstile line", () => {
    const markup = html(handle({ kind: "loading" }));
    expect(markup).toContain("Quick check");
    expect(markup).toContain('src="https://wotwmods.download/verify/"');
    expect(markup).toContain("width:300px");
    expect(markup).toContain("height:65px");
    expect(markup).toContain(HUMAN_CHECK_LINE);
    expect(markup).not.toContain("Retry");
    expect(markup).not.toContain("test mode");
    expect(markup.match(/<iframe/g)).toHaveLength(1);
  });

  it("closes the frame in: scripts and its own origin, no popups and no top navigation", () => {
    const markup = html(handle({ kind: "ready" }));
    expect(markup).toContain('sandbox="allow-scripts allow-same-origin allow-forms"');
    expect(markup).toContain('referrerPolicy="strict-origin-when-cross-origin"');
  });

  it("grows to 300 by 80 while the widget needs a click, and stays visible", () => {
    const markup = html(handle({ kind: "needsClick" }));
    expect(markup).toContain("height:80px");
    expect(markup).not.toMatch(/<iframe[^>]*hidden/);
  });

  it("keeps the frame as it is once verified", () => {
    const markup = html(handle({ kind: "verified", token: "tok" }));
    expect(markup).toContain("height:65px");
    expect(markup).not.toContain("tok");
  });

  it("says why and offers Retry when the check failed, and hides the empty frame", () => {
    const markup = html(handle({ kind: "failed", code: "offline" }));
    expect(markup).toContain("Retry");
    expect(markup).toContain("You are offline");
    expect(markup).toMatch(/<iframe[^>]*hidden/);
    expect(markup).toContain(HUMAN_CHECK_LINE);
  });

  it("loads no frame in test mode and says the check passed", () => {
    const markup = html(handle({ kind: "verified", token: "test-mode" }, true));
    expect(markup).toContain("Check passed (test mode)");
    expect(markup).not.toContain("<iframe");
    expect(markup).toContain(HUMAN_CHECK_LINE);
  });
});
