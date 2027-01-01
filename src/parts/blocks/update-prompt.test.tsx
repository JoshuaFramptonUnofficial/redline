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

  it("renders pre-download, live background progress bar, and packaged-install states when downloaded is false", () => {
    const onDownload = vi.fn();
    const onClose = vi.fn();

    const availableProps = {
      open: true,
      version: "0.4.2",
      notes: "Instant update prompt.",
      downloaded: false,
      progress: null,
      onDownload,
      onRestartAndInstall: () => {},
      onSkip: () => {},
      onClose,
    };
    const availableHtml = renderToStaticMarkup(createElement(UpdatePrompt, availableProps));
    expect(availableHtml).toContain("Redline 0.4.2 is available");
    expect(availableHtml).toContain("A new version of Redline is ready to download.");
    expect(availableHtml).toContain("Download update");
    expect(availableHtml).not.toContain('role="progressbar"');

    const availableElements = collectElements(UpdatePrompt(availableProps));
    const downloadBtn = availableElements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Download update",
    );
    expect(downloadBtn).toBeDefined();
    (downloadBtn?.props as { onClick?: () => void }).onClick?.();
    expect(onDownload).toHaveBeenCalledTimes(1);

    const downloadingProps = {
      ...availableProps,
      progress: 42,
    };
    const downloadingHtml = renderToStaticMarkup(createElement(UpdatePrompt, downloadingProps));
    expect(downloadingHtml).toContain("Redline 0.4.2 is available");
    expect(downloadingHtml).toContain("Downloading update in the background\u2026 42%");
    expect(downloadingHtml).toContain('role="progressbar"');
    expect(downloadingHtml).toContain('aria-valuenow="42"');
    expect(downloadingHtml).toContain("width:42%");
    expect(downloadingHtml).toContain("Downloading\u2026");

    const downloadingElements = collectElements(UpdatePrompt(downloadingProps));
    const downloadingBtn = downloadingElements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Downloading\u2026",
    );
    expect((downloadingBtn?.props as { disabled?: boolean }).disabled).toBe(true);

    const packagedProps = {
      ...availableProps,
      updateByHand: true,
    };
    const packagedHtml = renderToStaticMarkup(createElement(UpdatePrompt, packagedProps));
    expect(packagedHtml).toContain("Redline 0.4.2 is available");
    expect(packagedHtml).toContain("A new version is out. Update it the way you installed Redline.");
    expect(packagedHtml).toContain(">Close<");

    const packagedElements = collectElements(UpdatePrompt(packagedProps));
    const closePrimaryBtn = packagedElements.find(
      (el) => el.type === Button && (el.props as { children?: unknown }).children === "Close",
    );
    expect(closePrimaryBtn).toBeDefined();
    (closePrimaryBtn?.props as { onClick?: () => void }).onClick?.();
    expect(onClose).toHaveBeenCalledTimes(1);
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
