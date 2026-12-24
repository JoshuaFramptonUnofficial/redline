import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BugReport } from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import {
  ReportsBoardPage,
  ReportStackGroupView,
  type ReportsBoardPageProps,
} from "./reports-board-page";
import {
  EXPANDED_REPORT_STACKS_STORAGE_KEY,
  groupColumnReportsBySubject,
  toggleExpandedStackKey,
} from "./reports-logic";

function makeListing(id: string, title: string): CatalogueListing {
  return {
    id,
    title,
    kind: "mod",
    category: "creature",
    creator: "Tester",
    description: "Description",
    coOwners: [],
    screenshots: [],
    parts: [],
    addons: [],
    donationLink: null,
    brokenForBuilds: [],
    versions: [],
  };
}

function makeReport(
  overrides: Partial<BugReport> & Pick<BugReport, "id" | "title">,
): BugReport {
  return {
    subject: "mod",
    modId: "mod.alpha",
    launcherVersion: null,
    version: "1.0.0",
    gameBuild: 27174492,
    description: "Detailed description of the problem.",
    steps: "",
    reporterDiscord: null,
    status: "open",
    knownKind: null,
    fixedInVersion: null,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: null,
    creatorReplyAt: null,
    meTooCount: 0,
    createdAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-10T10:00:00Z",
    attachments: [],
    ...overrides,
  };
}

const LISTINGS: CatalogueListing[] = [
  makeListing("mod.alpha", "Alpha Tripod"),
  makeListing("mod.solo", "Solo Soundpack"),
];

const REPORTS: BugReport[] = [
  makeReport({
    id: "r-alpha-1",
    modId: "mod.alpha",
    title: "Tripod audio cuts out on spawn",
    meTooCount: 5,
    notWorkingOnBuild: true,
  }),
  makeReport({
    id: "r-alpha-2",
    modId: "mod.alpha",
    title: "Heat ray beam flickers in rain",
    meTooCount: 3,
    creatorReply: "Investigating now.",
  }),
  makeReport({
    id: "r-alpha-3",
    modId: "mod.alpha",
    title: "Leg animation snaps on hills",
    meTooCount: 2,
  }),
  makeReport({
    id: "r-solo-1",
    modId: "mod.solo",
    title: "Horn pitch slightly too loud",
    meTooCount: 1,
  }),
];

function renderBoard(overrides: Partial<ReportsBoardPageProps> = {}): string {
  const props: ReportsBoardPageProps = {
    listings: LISTINGS,
    installedModIds: ["mod.alpha", "mod.solo"],
    reports: REPORTS,
    queuedReports: [],
    loading: false,
    offline: false,
    scope: "all",
    selectedModId: null,
    myReportsOnly: false,
    showGameBugs: false,
    onScopeChange: () => {},
    onSelectedModIdChange: () => {},
    onMyReportsOnlyChange: () => {},
    onShowGameBugsChange: () => {},
    onRefresh: () => {},
    onNewReport: () => {},
    onOpenReport: () => {},
    onOpenSupport: () => {},
    onFlushOutbox: () => {},
    onCancelQueued: () => {},
    flushingOutbox: false,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(ReportsBoardPage, props));
}

function findButtonByStackKey(
  node: ReactNode,
  stackKey: string,
): ReactElement<{ onClick?: () => void; "aria-expanded"?: boolean }> | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButtonByStackKey(child, stackKey);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (node.type === "button" && props["data-report-stack"] === stackKey) {
    return node as ReactElement<{
      onClick?: () => void;
      "aria-expanded"?: boolean;
    }>;
  }
  if (props.children) {
    return findButtonByStackKey(props.children as ReactNode, stackKey);
  }
  return null;
}

const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "window",
);

afterEach(() => {
  if (originalWindowDescriptor) {
    Object.defineProperty(globalThis, "window", originalWindowDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

describe("ReportsBoardPage: stacked mod groups", () => {
  it("collapses multiple reports for the same mod in Open into a single stack by default, while rendering single-report mods directly", () => {
    const html = renderBoard();

    // Multi-report mod collapses into a stack with count pill, top preview, and summary.
    expect(html).toContain('data-report-stack="open:mod:mod.alpha"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Alpha Tripod");
    expect(html).toContain("3 reports");
    expect(html).toContain("Tripod audio cuts out on spawn");
    expect(html).toContain("Click to expand");
    // Total me-too across the 3 Alpha reports = 5 + 3 + 2 = 10.
    expect(html).toContain('aria-label="10 me too"');
    // Other stacked report titles remain hidden until expanded.
    expect(html).not.toContain("Heat ray beam flickers in rain");
    expect(html).not.toContain("Leg animation snaps on hills");

    // Single-report mod renders directly without a stack wrapper.
    expect(html).not.toContain('data-report-stack="open:mod:mod.solo"');
    expect(html).toContain("Solo Soundpack");
    expect(html).toContain("Horn pitch slightly too loud");
  });

  it("calls onToggleStack when clicking a stack and renders all individual report cards vertically when expanded", () => {
    const [alphaGroup] = groupColumnReportsBySubject(
      "open",
      REPORTS,
      LISTINGS,
    );
    let expandedSet = new Set<string>();
    const onToggleStack = vi.fn((stackKey: string) => {
      expandedSet = toggleExpandedStackKey(expandedSet, stackKey);
    });

    const collapsedTree = ReportStackGroupView({
      group: alphaGroup,
      expanded: false,
      onToggle: onToggleStack,
      renderCard: (report) => createElement("div", { key: report.id }, report.title),
    });

    const stackButton = findButtonByStackKey(collapsedTree, "open:mod:mod.alpha");
    expect(stackButton).not.toBeNull();
    expect(stackButton?.props["aria-expanded"]).toBe(false);

    // Click the collapsed stack button.
    stackButton?.props.onClick?.();
    expect(onToggleStack).toHaveBeenCalledTimes(1);
    expect(onToggleStack).toHaveBeenCalledWith("open:mod:mod.alpha");
    expect(expandedSet.has("open:mod:mod.alpha")).toBe(true);

    // Re-render the full board with the updated expandedStacks set.
    const expandedHtml = renderBoard({
      expandedStacks: expandedSet,
      onToggleStack,
    });
    expect(expandedHtml).toContain('data-report-stack-expanded="open:mod:mod.alpha"');
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("3 reports");
    expect(expandedHtml).not.toContain("Click to expand");

    // All three individual report cards appear vertically in their original order.
    const firstIdx = expandedHtml.indexOf("Tripod audio cuts out on spawn");
    const secondIdx = expandedHtml.indexOf("Heat ray beam flickers in rain");
    const thirdIdx = expandedHtml.indexOf("Leg animation snaps on hills");
    expect(firstIdx).toBeGreaterThan(-1);
    expect(secondIdx).toBeGreaterThan(firstIdx);
    expect(thirdIdx).toBeGreaterThan(secondIdx);

    // Clicking the expanded header collapses it back via onToggleStack.
    const expandedTree = ReportStackGroupView({
      group: alphaGroup,
      expanded: true,
      onToggle: onToggleStack,
      renderCard: (report) => createElement("div", { key: report.id }, report.title),
    });
    const collapseButton = findButtonByStackKey(expandedTree, "open:mod:mod.alpha");
    expect(collapseButton?.props["aria-expanded"]).toBe(true);
    collapseButton?.props.onClick?.();
    expect(onToggleStack).toHaveBeenCalledTimes(2);
    expect(expandedSet.has("open:mod:mod.alpha")).toBe(false);
  });

  it("restores expanded stacks on remount from persisted localStorage when uncontrolled", () => {
    const storageMap = new Map<string, string>([
      [EXPANDED_REPORT_STACKS_STORAGE_KEY, JSON.stringify(["open:mod:mod.alpha"])],
    ]);
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => storageMap.get(key) ?? null,
          setItem: (key: string, value: string) => {
            storageMap.set(key, value);
          },
        },
      },
    });

    // Mount without passing expandedStacks prop: restores expanded state from localStorage.
    const remountedHtml = renderBoard();
    expect(remountedHtml).toContain('data-report-stack-expanded="open:mod:mod.alpha"');
    expect(remountedHtml).toContain("Tripod audio cuts out on spawn");
    expect(remountedHtml).toContain("Heat ray beam flickers in rain");
    expect(remountedHtml).toContain("Leg animation snaps on hills");
  });

  it("renders flat individual cards without stacking when scope is filtered to a single mod", () => {
    const html = renderBoard({
      scope: "mod",
      selectedModId: "mod.alpha",
    });

    expect(html).not.toContain('data-report-stack="open:mod:mod.alpha"');
    expect(html).not.toContain("Click to expand");
    expect(html).toContain("Tripod audio cuts out on spawn");
    expect(html).toContain("Heat ray beam flickers in rain");
    expect(html).toContain("Leg animation snaps on hills");
  });
});
