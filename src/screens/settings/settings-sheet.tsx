import type { ReactNode } from "react";
import {
  Download,
  ExternalLink,
  HardDrive,
  LifeBuoy,
  RefreshCw,
  RotateCw,
  Trash2,
} from "lucide-react";
import type {
  CacheStatus,
  DefenderPreference,
  GameFolderValid,
  LauncherSettings,
  LauncherUpdateStatus,
  ScanFileResult,
  SetupSnapshot,
  UpdatePreferences,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { ScanFileRow, SectionTitle } from "@/parts/blocks";
import { isUiScaleSetting } from "@/lib/ui-scale";
import { Button, Segmented, Select, Sheet, Switch } from "@/parts/controls";
import { GameStatusPage } from "@/screens/game-status";
import { formatBytes } from "@/screens/mod-page";
import { VersionsSettings, type GameVersions } from "@/screens/versions";
import { WhereThingsAreContent, type WhereThingsAreProps } from "./where-things-are";
import {
  cacheGaugePercent,
  describeLauncherUpdate,
  isLauncherTheme,
  isStartPage,
  LEGAL_LINKS,
  listModOverrides,
  START_PAGE_OPTIONS,
  THEME_OPTIONS,
  UI_SCALE_OPTIONS,
} from "./settings-logic";

export interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;

  snapshot: SetupSnapshot;
  game: GameFolderValid;
  rechecking: boolean;
  onChangeFolder: () => void;
  onRecheck: () => void;
  onResetFirstRun?: () => void;

  settings: LauncherSettings;
  onChangeSettings: (next: LauncherSettings) => void;

  defenderPref: DefenderPreference;
  onChangeDefender: (enabled: boolean) => void;
  onScanFile: () => Promise<ScanFileResult>;

  listings: readonly CatalogueListing[];
  updatePrefs: UpdatePreferences;
  onChangeUpdatePrefs: (next: UpdatePreferences) => void;
  /** Turning auto-update on asks first (it pins save versions), so the sheet only asks App to. */
  onRequestEnableAutoUpdate: () => void;

  launcherVersion: string;
  update: LauncherUpdateStatus | null;
  checkingUpdate: boolean;
  updateProgress: number | null;
  onCheckUpdate: () => void;
  onDownloadUpdate: () => void;
  onRestartToUpdate: () => void;

  cache: CacheStatus | null;
  gameRunning: boolean;
  cleaningCache: boolean;
  cacheMessage: string | null;
  onCleanCache: () => void;

  onContactSupport: () => void;

  versions: GameVersions;
  /** Opens the sheet at the game versions. */
  showVersions?: boolean;

  /** Linux only: the "Where things are" group, and no Windows Defender rows. */
  linux?: WhereThingsAreProps;
  /** The launcher is packaged (deb, rpm, AUR, Flatpak) and an update has to come the way it came. */
  updateByHand?: boolean;
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex max-w-[720px] flex-col gap-4 border-t border-line pt-6">
      <SectionTitle>{title}</SectionTitle>
      <div className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
        {children}
      </div>
    </section>
  );
}

function Row({
  title,
  detail,
  children,
  divided = false,
}: {
  title: string;
  detail?: ReactNode;
  children?: ReactNode;
  divided?: boolean;
}) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-4 ${divided ? "border-t border-line pt-4" : ""}`}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-body text-text">{title}</span>
        {detail ? <span className="text-small break-words text-second">{detail}</span> : null}
      </div>
      {children}
    </div>
  );
}

/** The sheet builds its content when it opens, so this runs once each time. */
function scrollHere(node: HTMLElement | null) {
  node?.scrollIntoView({ block: "start" });
}

/** The Settings sheet (F12): game, look, security, updates, cache and support in one place. */
export function SettingsSheet({
  open,
  onClose,
  snapshot,
  game,
  rechecking,
  onChangeFolder,
  onRecheck,
  onResetFirstRun,
  settings,
  onChangeSettings,
  defenderPref,
  onChangeDefender,
  onScanFile,
  listings,
  updatePrefs,
  onChangeUpdatePrefs,
  onRequestEnableAutoUpdate,
  launcherVersion,
  update,
  checkingUpdate,
  updateProgress,
  onCheckUpdate,
  onDownloadUpdate,
  onRestartToUpdate,
  cache,
  gameRunning,
  cleaningCache,
  cacheMessage,
  onCleanCache,
  onContactSupport,
  versions,
  showVersions = false,
  linux,
  updateByHand = false,
}: SettingsSheetProps) {
  const overrides = listModOverrides(updatePrefs, listings);
  const gauge = cache && cache.available ? cacheGaugePercent(cache) : 0;
  const canClean = Boolean(cache && cache.reclaimableCount > 0) && !gameRunning && !cleaningCache;

  return (
    <Sheet title="Settings" open={open} onClose={onClose}>
      <div className="flex flex-col gap-8 p-6">
        <GameStatusPage
          snapshot={snapshot}
          game={game}
          rechecking={rechecking}
          onChangeFolder={onChangeFolder}
          onRecheck={onRecheck}
          onResetFirstRun={onResetFirstRun}
        />

        <div ref={showVersions ? scrollHere : undefined}>
          <Group title="Game versions">
            <VersionsSettings versions={versions} gameRunning={gameRunning} />
          </Group>
        </div>

        <Group title="Appearance">
          <Row title="Theme" detail="Colour themes for supporters coming later.">
            <Segmented
              label="Theme"
              options={THEME_OPTIONS}
              value={settings.theme ?? "dark"}
              onChange={(id) => {
                if (isLauncherTheme(id)) onChangeSettings({ ...settings, theme: id });
              }}
            />
          </Row>
          <Row divided title="Start page" detail="Where Redline opens.">
            <Segmented
              label="Start page"
              options={START_PAGE_OPTIONS}
              value={settings.startPage}
              onChange={(id) => {
                if (isStartPage(id)) onChangeSettings({ ...settings, startPage: id });
              }}
            />
          </Row>
          <Row
            divided
            title="Interface size"
            detail="Auto makes everything larger as the window grows. Pick a size to keep it fixed."
          >
            <div className="w-32">
              <Select
                label="Interface size"
                options={UI_SCALE_OPTIONS}
                value={settings.uiScale}
                onChange={(id) => {
                  if (isUiScaleSetting(id)) onChangeSettings({ ...settings, uiScale: id });
                }}
              />
            </div>
          </Row>
          <Row
            divided
            title="Frosted glass"
            detail="Soft see-through panels. Turn off for plain ones."
          >
            <Switch
              checked={settings.glassEnabled}
              onChange={(glassEnabled) => onChangeSettings({ ...settings, glassEnabled })}
              label="Frosted glass"
            />
          </Row>
          <Row
            divided
            title="Play videos in Redline"
            detail="Watch a mod's video inside Redline instead of opening your browser. Nothing loads from YouTube until you press play."
          >
            <Switch
              checked={settings.videoInApp}
              onChange={(videoInApp) => onChangeSettings({ ...settings, videoInApp })}
              label="Play videos in Redline"
            />
          </Row>
          <Row
            divided
            title="Minimise when you play"
            detail="Redline goes to the taskbar when it starts the game."
          >
            <Switch
              checked={settings.minimizeOnPlay ?? false}
              onChange={(minimizeOnPlay) => onChangeSettings({ ...settings, minimizeOnPlay })}
              label="Minimise when you play"
            />
          </Row>
          <Row divided title="Language" detail="English. More languages later." />
        </Group>

        {linux ? (
          <Group title="Where things are">
            <WhereThingsAreContent {...linux} />
          </Group>
        ) : null}

        <Group title="Security and privacy">
          {linux ? null : (
            <>
              <Row
                title="Scan downloads with Windows Defender"
                detail="Checks for known malware only; it is not a promise that a mod is safe."
              >
                <Switch
                  checked={defenderPref.enabled}
                  onChange={onChangeDefender}
                  label="Scan downloads with Windows Defender"
                />
              </Row>
              <div className="border-t border-line pt-4">
                <ScanFileRow onScan={onScanFile} />
              </div>
            </>
          )}
          <Row
            divided={!linux}
            title="Crash reports"
            detail="Send a crash report when Redline stops unexpectedly."
          >
            <Switch
              checked={settings.crashReports}
              onChange={(crashReports) => onChangeSettings({ ...settings, crashReports })}
              label="Crash reports"
            />
          </Row>
          <Row
            title="Usage counts"
            detail="Anonymous: which parts of Redline are used, once a day each. Never who or on which PC."
          >
            <Switch
              checked={settings.usageCounts ?? true}
              onChange={(usageCounts) => onChangeSettings({ ...settings, usageCounts })}
              label="Usage counts"
            />
          </Row>
        </Group>

        <Group title="Updates">
          <Row
            title="Auto-update mods"
            detail="Mods and overlays update while the game is closed. Marked updates are skipped."
          >
            <Switch
              checked={updatePrefs.autoUpdateEnabled}
              onChange={(next) => {
                if (next && !updatePrefs.autoUpdateEnabled) {
                  onRequestEnableAutoUpdate();
                } else {
                  onChangeUpdatePrefs({ ...updatePrefs, autoUpdateEnabled: false });
                }
              }}
              label="Auto-update mods"
            />
          </Row>
          <Row
            divided
            title="Warn about save versions"
            detail="Ask before updating or installing an older version."
          >
            <Switch
              checked={updatePrefs.saveVersionWarning}
              onChange={(saveVersionWarning) =>
                onChangeUpdatePrefs({ ...updatePrefs, saveVersionWarning })
              }
              label="Warn about save versions"
            />
          </Row>
          {overrides.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-line pt-4">
              <span className="text-body text-text">Set per mod</span>
              <ul className="flex flex-col gap-2">
                {overrides.map((entry) => (
                  <li key={entry.id} className="flex items-center justify-between gap-4">
                    <span className="min-w-0 truncate text-body text-text">{entry.title}</span>
                    <span className="flex shrink-0 items-center gap-3">
                      <span className="text-small text-second">
                        {entry.mode === "always" ? "Always update" : "Never update"}
                      </span>
                      <Button
                        variant="plain"
                        onClick={() => {
                          const next = { ...updatePrefs.perModOverrides };
                          delete next[entry.id];
                          onChangeUpdatePrefs({ ...updatePrefs, perModOverrides: next });
                        }}
                      >
                        Use global
                      </Button>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <Row
            divided
            title="Download Redline updates automatically"
            detail="Downloads verified launcher updates in the background and asks before restarting to install."
          >
            <Switch
              checked={settings.autoDownloadLauncherUpdates ?? true}
              onChange={(autoDownloadLauncherUpdates) =>
                onChangeSettings({ ...settings, autoDownloadLauncherUpdates })
              }
              label="Download Redline updates automatically"
            />
          </Row>
          <Row
            divided
            title="Redline updates"
            detail={
              <>
                {describeLauncherUpdate(update, launcherVersion, updateByHand)}
                {update?.state === "available" && update.notes ? (
                  <span className="mt-1 block whitespace-pre-line">{update.notes}</span>
                ) : null}
                {update?.state === "available" && update.required && !update.downloaded ? (
                  <span className="mt-1 block text-amber">
                    This is a security update. Redline needs it before it goes on.
                  </span>
                ) : null}
              </>
            }
          >
            {update?.state === "available" && !(updateByHand && !update.downloaded) ? (
              update.downloaded ? (
                <Button variant="primary" icon={RotateCw} onClick={onRestartToUpdate}>
                  Restart and install
                </Button>
              ) : (
                <Button
                  variant="primary"
                  icon={Download}
                  disabled={updateProgress !== null}
                  onClick={onDownloadUpdate}
                >
                  {updateProgress !== null ? `Downloading ${updateProgress}%` : "Download update"}
                </Button>
              )
            ) : (
              <Button
                variant="plain"
                icon={RefreshCw}
                disabled={checkingUpdate}
                onClick={onCheckUpdate}
              >
                {checkingUpdate ? "Checking…" : "Check for updates"}
              </Button>
            )}
          </Row>
        </Group>

        <Group title="Storage">
          <Row
            title="Mod download cache"
            detail={
              cache && cache.available
                ? `${formatBytes(cache.totalBytes)} used. ${formatBytes(cache.reclaimableBytes)} can be cleared; mods you have installed are kept.`
                : "Nothing is cached yet."
            }
          >
            <Button variant="plain" icon={Trash2} disabled={!canClean} onClick={onCleanCache}>
              {cleaningCache ? "Cleaning…" : "Clean cache"}
            </Button>
          </Row>
          {cache && cache.available ? (
            <div className="flex flex-col gap-1.5">
              <div
                role="meter"
                aria-label="Mod download cache"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={gauge}
                className="h-2 w-full overflow-hidden rounded-full bg-raised"
              >
                <div
                  className={`h-full rounded-full ${cache.overThreshold ? "bg-amber" : "bg-second"}`}
                  style={{ width: `${gauge}%` }}
                />
              </div>
              <span className="flex items-center gap-1.5 text-small text-second">
                <HardDrive className="size-3.5 shrink-0" aria-hidden="true" />
                {formatBytes(cache.totalBytes)} of {formatBytes(cache.thresholdBytes)} before Redline
                suggests a clean-up
              </span>
            </div>
          ) : null}
          {gameRunning ? (
            <span className="text-small text-second">Close the game to clean the cache.</span>
          ) : null}
          {cacheMessage ? (
            <span role="status" className="text-small text-text">
              {cacheMessage}
            </span>
          ) : null}
          <Row
            divided
            title="Clean automatically"
            detail="Clears unused downloads when Redline starts and after updates. Keeps what you have and the previous version of each mod."
          >
            <Switch
              checked={settings.cacheAutoClean}
              onChange={(cacheAutoClean) => onChangeSettings({ ...settings, cacheAutoClean })}
              label="Clean cache automatically"
            />
          </Row>
        </Group>

        <Group title="Support and about">
          <Row title="Need help or want to appeal?" detail="Send a support request to the Redline admin.">
            <Button variant="plain" icon={LifeBuoy} onClick={onContactSupport}>
              Contact support
            </Button>
          </Row>
          <Row divided title="Legal" detail="Policies and terms on wotwmods.download.">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
              {LEGAL_LINKS.map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-small text-second underline-offset-4 transition-colors duration-(--time-state) hover:text-text hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <span>{link.label}</span>
                  <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
                </a>
              ))}
            </div>
          </Row>
          <Row divided title="About Redline" detail="A launcher for mods of The War of the Worlds: Red Horizon.">
            <span className="numeral text-small text-second">
              Version {launcherVersion} · Terms v{snapshot.termsAcceptedVersion}
            </span>
          </Row>
        </Group>
      </div>
    </Sheet>
  );
}
