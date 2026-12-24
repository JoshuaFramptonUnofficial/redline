import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { Button, IconButton } from "@/parts/controls";
import { UpdateInstallingScreen, UpdatePrompt } from "./index";

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
  } else if (isValidElement(node)) {
    out.push(node);
    const props = node.props as { children?: ReactNode };
    if (props.children !== undefined) {
      collectElements(props.children, out);
    }
  }
  return out;
}

describe("UpdatePrompt", () => {
  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePrompt, {
        open: false,
        version: "0.3.0",
        notes: "New features",
        onRestartAndInstall: () => {},
        onSkip: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toBe("");
  });

  it("renders version, notes, Restart and install, Skip, and Close button and fires every callback", () => {
    const onRestartAndInstall = vi.fn();
    const onSkip = vi.fn();
    const onClose = vi.fn();

    const props = {
      open: true,
      version: "0.3.0",
      notes: "- Faster downloads\n- Bug fixes",
      onRestartAndInstall,
      onSkip,
      onClose,
    };

    const html = renderToStaticMarkup(createElement(UpdatePrompt, props));
    expect(html).toContain("Redline 0.3.0 is ready");
    expect(html).toContain("Downloaded and verified in the background.");
    expect(html).toContain("- Faster downloads");
    expect(html).toContain("Restart and install");
    expect(html).toContain("Skip");
    expect(html).toContain('aria-label="Close"');

    const tree = UpdatePrompt(props);
    const elements = collectElements(tree);

    const restartBtn = elements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Restart and install",
    );
    const skipBtn = elements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Skip",
    );
    const closeBtn = elements.find(
      (el) => el.type === IconButton && (el.props as { label?: string }).label === "Close",
    );

    expect(restartBtn).toBeDefined();
    expect(skipBtn).toBeDefined();
    expect(closeBtn).toBeDefined();

    (restartBtn?.props as { onClick?: () => void }).onClick?.();
    (skipBtn?.props as { onClick?: () => void }).onClick?.();
    (closeBtn?.props as { onClick?: () => void }).onClick?.();

    expect(onRestartAndInstall).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("omits the release notes box when notes are empty", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatePrompt, {
        open: true,
        version: "0.3.0",
        notes: "   ",
        onRestartAndInstall: () => {},
        onSkip: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("Redline 0.3.0 is ready");
    expect(html).not.toContain("What&#x27;s new");
  });

  it("hides Skip and the X close button when required is true", () => {
    const onRestartAndInstall = vi.fn();
    const onSkip = vi.fn();
    const onClose = vi.fn();

    const props = {
      open: true,
      version: "0.3.1",
      notes: "Security fix.",
      required: true,
      onRestartAndInstall,
      onSkip,
      onClose,
    };

    const html = renderToStaticMarkup(createElement(UpdatePrompt, props));
    expect(html).toContain("Redline update required");
    expect(html).toContain("0.3.1");
    expect(html).toContain("Security fix.");
    expect(html).toContain("Restart and install");
    expect(html).not.toContain(">Skip<");
    expect(html).not.toContain('aria-label="Close"');

    const elements = collectElements(UpdatePrompt(props));
    expect(
      elements.find(
        (el) => el.type === Button && (el.props as { children?: unknown }).children === "Skip",
      ),
    ).toBeUndefined();
    expect(
      elements.find(
        (el) => el.type === IconButton && (el.props as { label?: string }).label === "Close",
      ),
    ).toBeUndefined();

    const restartBtn = elements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Restart and install",
    );
    (restartBtn?.props as { onClick?: () => void }).onClick?.();
    expect(onRestartAndInstall).toHaveBeenCalledTimes(1);
  });
});

describe("UpdateInstallingScreen", () => {
  it("renders nothing when closed", () => {
    const html = renderToStaticMarkup(
      createElement(UpdateInstallingScreen, { open: false, version: "0.3.0" }),
    );
    expect(html).toBe("");
  });

  it("renders the installing screen message when open without error", () => {
    const html = renderToStaticMarkup(
      createElement(UpdateInstallingScreen, { open: true, version: "0.3.0" }),
    );
    expect(html).toContain("Installing Redline 0.3.0");
    expect(html).toContain("Updating in the background — Redline will reopen automatically.");
    expect(html).not.toContain("Back to Redline");
  });

  it("renders the error fallback and fires onDismissError when Back to Redline is clicked", () => {
    const onDismissError = vi.fn();
    const props = {
      open: true,
      version: "0.3.0",
      error: "Could not start the update installer.",
      onDismissError,
    };

    const html = renderToStaticMarkup(createElement(UpdateInstallingScreen, props));
    expect(html).toContain("Could not start update");
    expect(html).toContain("Could not start the update installer.");
    expect(html).toContain("Back to Redline");
    expect(html).not.toContain("Installing Redline 0.3.0");

    const elements = collectElements(UpdateInstallingScreen(props));
    const backBtn = elements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Back to Redline",
    );
    expect(backBtn).toBeDefined();
    (backBtn?.props as { onClick?: () => void }).onClick?.();
    expect(onDismissError).toHaveBeenCalledTimes(1);
  });
});
