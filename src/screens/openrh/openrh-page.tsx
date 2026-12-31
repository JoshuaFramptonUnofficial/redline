import { countUse } from "@/count-use";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { FolderOpen, Info, MoreHorizontal, TriangleAlert, X } from "lucide-react";
import type { OpenRhBridge, OpenRhChange, OpenRhFolder, OpenRhStatus } from "@/bridge/openrh";
import { NoticeBar, PageHeader } from "@/parts/blocks";
import { HoverText, IconButton, Menu, Switch, Tabs } from "@/parts/controls";
import { Guide } from "./guide";
import { ModulesTab } from "./modules-tab";
import { formatRunDate, isUncheckedBuild, type OpenRhOffer } from "./openrh-logic";
import { SettingsTab } from "./settings-tab";
import { Teaser } from "./teaser";
import { TerminalTab } from "./terminal-tab";

type TabId = "terminal" | "mods" | "settings" | "guide";

/** The tab to open again when the player comes back to the page. */
let lastTab: TabId = "terminal";

const FOLDER_ITEMS: { id: OpenRhFolder; label: string }[] = [
  { id: "logs", label: "Logs folder" },
  { id: "mods", label: "Mods folder" },
  { id: "settings", label: "Settings folder" },
  { id: "sounds", label: "My sounds" },
  { id: "loadingScreens", label: "My loading pictures" },
];

const LISTING_ITEM = "listing";

export interface OpenRhPageProps {
  bridge: OpenRhBridge;
  /** From the shell, which watches the game; a change reads everything again. */
  gameRunning: boolean;
  /** What Play starts. The page is about that game version, so it reads again when it changes. */
  playTarget: string;
  /** How OpenRH can be had when it is not in the game folder. */
  offer: OpenRhOffer;
  /** The newer OpenRH in the mods list, for an installed one. It comes without a Redline update. */
  updateVersion: string | null;
  /** Opens OpenRH's own page in the mods list; null while it is not listed. */
  onOpenListing: (() => void) | null;
  /** Opens a suggestion about OpenRH; null while it is not listed. */
  onAskForFeature: (() => void) | null;
  onUpdate: () => void;
  /** Switches the overlay that Redline installed on again. */
  onSwitchOnOverlay: () => void;
  onGameStarted: () => void;
}

function message(error: unknown): string {
  return typeof error === "string" ? error : "That did not work. Try again.";
}

/** One fact of the line under the title, with the dot before it. */
function Fact({ children }: { children: ReactNode }) {
  return (
    <span className="numeral inline-flex items-center gap-1">
      <span aria-hidden="true" className="mr-1">
        ·
      </span>
      {children}
    </span>
  );
}

/**
 * OpenRH in the launcher: on or off, its terminal, its mods, its settings and a guide. OpenRH
 * itself is an overlay with its own listing, versions and updates; without it in the game folder
 * the page tells what it is, and offers it once it is listed.
 */
export function OpenRhPage({
  bridge,
  gameRunning,
  playTarget,
  offer,
  updateVersion,
  onOpenListing,
  onAskForFeature,
  onUpdate,
  onSwitchOnOverlay,
  onGameStarted,
}: OpenRhPageProps) {
  const [status, setStatus] = useState<OpenRhStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** What a change made during play will do, because nothing visible happens yet. */
  const [later, setLater] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>(lastTab);

  const refresh = useCallback(async () => {
    try {
      setStatus(await bridge.status());
    } catch (reason) {
      setStatus(null);
      setError(message(reason));
    }
  }, [bridge]);

  useEffect(() => {
    setError(null);
    setLater(null);
    void refresh();
  }, [refresh, gameRunning, playTarget, offer]);

  // OpenRH may be put into the game folder while Redline is open: look when the player is back.
  useEffect(() => {
    const look = () => void refresh();
    window.addEventListener("focus", look);
    return () => window.removeEventListener("focus", look);
  }, [refresh]);

  /** Shows the state after a change, and the reason when there was none. */
  async function apply(change: Promise<OpenRhChange>): Promise<boolean> {
    try {
      const answer = await change;
      setStatus(answer.status);
      setError(answer.error);
      return answer.error === null;
    } catch (reason) {
      setError(message(reason));
      return false;
    }
  }

  function openFolder(folder: OpenRhFolder) {
    setError(null);
    bridge.openFolder(folder).catch((reason) => setError(message(reason)));
  }

  const errorBar = error ? (
    <NoticeBar
      trailing={<IconButton icon={X} label="Close" onClick={() => setError(null)} />}
    >
      {error}
    </NoticeBar>
  ) : later ? (
    <NoticeBar
      trailing={<IconButton icon={X} label="Close" onClick={() => setLater(null)} />}
    >
      {later}
    </NoticeBar>
  ) : null;

  if (!status) {
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="OpenRH" />
        {errorBar}
      </div>
    );
  }

  if (!status.found) {
    return (
      <Teaser
        offer={offer}
        gameRunning={gameRunning}
        onOpenListing={onOpenListing}
        onSwitchOn={onSwitchOnOverlay}
      />
    );
  }

  const on = status.switch === "on";
  const canSwitch = (on || status.switch === "off") && !status.gameRunning;
  const unchecked = isUncheckedBuild(status);
  const lastRun = status.lastRun ? formatRunDate(status.lastRun.startedAtUtc) : null;
  // The loader reads this only when the game starts, so it can be changed during play. Redline
  // never closes the open window: Windows would end the game with it.
  const setConsoleWindow = (shown: boolean) =>
    void apply(bridge.setConsoleWindow(shown)).then((saved) => {
      if (!saved || !status.gameRunning) return;
      setLater(
        shown
          ? "The black window opens again from the next start of the game."
          : "The black window stays hidden from the next start. You can minimise it now, but closing it closes the game.",
      );
    });

  // Redline updates the overlay in Steam's game folder; a kept version stays as it was kept.
  const update =
    updateVersion !== null && status.versionName === null ? (
      <NoticeBar
        tone="plain"
        role="status"
        action={{ label: "Update", onClick: onUpdate, disabled: status.gameRunning }}
      >
        OpenRH {updateVersion} is ready.
      </NoticeBar>
    ) : null;

  const warning =
    status.switch === "conflict" ? (
      <NoticeBar>
        Both winhttp.dll and winhttp.dll.disabled are in the game folder. Delete the older one.
      </NoticeBar>
    ) : status.switch === "missing" ? (
      <NoticeBar>OpenRH&apos;s loader file is gone, so it can&apos;t start. Put winhttp.dll back.</NoticeBar>
    ) : status.otherLoaders.length > 0 ? (
      <NoticeBar>
        Another MelonLoader is in the game folder ({status.otherLoaders.join(", ")}). It runs even
        when OpenRH is off.
      </NoticeBar>
    ) : on && unchecked ? (
      <NoticeBar
        action={{
          label: "Switch off",
          onClick: () => void apply(bridge.setEnabled(false)),
          disabled: !canSwitch,
        }}
      >
        OpenRH was not checked on this game version yet. Patches that don&apos;t fit stay off.
      </NoticeBar>
    ) : null;

  const tabs = [
    { id: "terminal", label: "Terminal" },
    { id: "mods", label: "Mods", count: status.lastRun?.modules.length },
    { id: "settings", label: "Settings" },
    { id: "guide", label: "Guide" },
  ];

  return (
    <div className="flex h-[calc(100vh-var(--bar-height)-48px)] flex-col gap-4">
      <PageHeader
        title="OpenRH"
        actions={
          <div className="flex items-center gap-3">
            <HoverText
              text={
                status.gameRunning
                  ? "Close the game first"
                  : on
                    ? "On. The next start uses OpenRH."
                    : "Off. The next start is without OpenRH."
              }
            >
              <span className="inline-flex">
                <Switch
                  checked={on}
                  disabled={!canSwitch}
                  onChange={(enabled) => void apply(bridge.setEnabled(enabled))}
                  label="OpenRH"
                />
              </span>
            </HoverText>
            <Menu
              trigger={<IconButton icon={MoreHorizontal} label="More" />}
              items={[
                ...(onOpenListing
                  ? [{ id: LISTING_ITEM, label: "About OpenRH", icon: Info }]
                  : []),
                ...FOLDER_ITEMS.map((item) => ({ ...item, icon: FolderOpen })),
              ]}
              onSelect={(id) => {
                if (id === LISTING_ITEM) onOpenListing?.();
                else openFolder(id as OpenRhFolder);
              }}
            />
          </div>
        }
      />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-small text-second">
        <span className="text-text">{on ? "On" : "Off"}</span>
        {status.version ? <Fact>{status.version}</Fact> : null}
        {status.gameBuild !== null && status.checkedBuilds.length > 0 ? (
          <Fact>
            {unchecked ? (
              <TriangleAlert className="size-3.5 text-amber" aria-hidden="true" />
            ) : null}
            {unchecked ? "Not checked on" : "Checked on"} {status.gameBuild}
          </Fact>
        ) : null}
        {status.versionName ? <Fact>Kept version {status.versionName}</Fact> : null}
        {status.gameRunning ? (
          <Fact>Game running</Fact>
        ) : lastRun ? (
          <Fact>Last run {lastRun}</Fact>
        ) : null}
      </p>
      {errorBar ?? warning ?? update}
      <Tabs
        label="OpenRH"
        tabs={tabs}
        value={tab}
        onChange={(id) => {
          lastTab = id as TabId;
          setTab(lastTab);
        }}
        className="shrink-0"
      />
      {tab === "terminal" ? (
        <TerminalTab
          // Another game version has another log.
          key={status.versionName ?? ""}
          bridge={bridge}
          status={status}
          onConsoleWindow={setConsoleWindow}
          onNewRun={() => {
            void refresh();
            onGameStarted();
          }}
        />
      ) : (
        <div className="-mx-6 -mt-1 min-h-0 flex-1 overflow-y-auto px-6 pt-1">
          {tab === "mods" ? (
            <ModulesTab
              status={status}
              onPatch={(id, enabled) => void apply(bridge.setPatchEnabled(id, enabled))}
            />
          ) : tab === "settings" ? (
            <SettingsTab
              bridge={bridge}
              status={status}
              onConsoleWindow={setConsoleWindow}
              onSet={(file, setting, value) => {
                countUse("openrh_setting");
                return apply(bridge.setSetting(file, setting.section, setting.key, value));
              }}
              onReset={(file) => apply(bridge.resetSettings(file))}
            />
          ) : (
            <Guide onOpenFolder={openFolder} onAskForFeature={onAskForFeature} />
          )}
        </div>
      )}
    </div>
  );
}
