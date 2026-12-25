import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "@/bridge";
import type {
  CloudLoadout,
  CloudPreferences,
  CloudSyncData,
  EditReportInput,
  LauncherSettings,
  PlayerAccount,
  PlayerReportSummary,
  PlayerSupportSummary,
  UpdatePreferences,
} from "@/bridge/types";
import {
  applyCloudPreferences,
  choosePreferencesToStore,
  localToCloudPreferences,
  makeLoadoutId,
  mergeFavourites,
  mergeFavouritesSinceSync,
  samePreferences,
  type SyncBase,
} from "./account-logic";

const SYNC_DELAY_MS = 2000;
const SYNC_BASE_KEY = "redline.account.sync.";

function errorText(error: unknown, fallback: string): string {
  if (typeof error === "string") return error;
  return error instanceof Error ? error.message : fallback;
}

function readSyncBase(accountId: string): SyncBase | null {
  try {
    const raw = window.localStorage.getItem(SYNC_BASE_KEY + accountId);
    const parsed = raw ? (JSON.parse(raw) as SyncBase) : null;
    return parsed && Array.isArray(parsed.favourites) && parsed.preferences ? parsed : null;
  } catch {
    return null;
  }
}

function writeSyncBase(accountId: string, base: SyncBase): void {
  try {
    window.localStorage.setItem(SYNC_BASE_KEY + accountId, JSON.stringify(base));
  } catch {
    // Without storage the next sync is a plain union, which loses nothing.
  }
}

export interface UseAccountOptions {
  /** True once settings and favourites have been read, so a sync cannot push empty defaults. */
  ready: boolean;
  settings: LauncherSettings;
  updatePrefs: UpdatePreferences;
  favourites: readonly string[];
  onFavouritesChanged: (favourites: string[]) => void;
  onChangeSettings: (next: LauncherSettings) => void;
  onChangeUpdatePrefs: (next: UpdatePreferences) => void;
}

/** The signed-in Discord account and everything the Account sheet does with it. */
export function useAccount(options: UseAccountOptions) {
  const { ready, settings, updatePrefs, favourites } = options;
  const latest = useRef(options);
  latest.current = options;

  const [account, setAccount] = useState<PlayerAccount | null>(null);
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [promptClosed, setPromptClosed] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [waitingForBrowser, setWaitingForBrowser] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSuccessMessage, setAuthSuccessMessage] = useState<string | null>(null);
  const [syncData, setSyncData] = useState<CloudSyncData | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [supportTickets, setSupportTickets] = useState<PlayerSupportSummary[]>([]);
  const [supportLoading, setSupportLoading] = useState(false);
  const [supportError, setSupportError] = useState<string | null>(null);
  const [playerReports, setPlayerReports] = useState<PlayerReportSummary[]>([]);
  const [reportsLoading, setReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState<string | null>(null);

  const accountId = account?.id ?? null;
  const accountIdRef = useRef(accountId);
  accountIdRef.current = accountId;
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  // Cloud writes replace the whole document, so they run one at a time.
  const inTurn = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const next = queueRef.current.then(task, task);
    queueRef.current = next.catch(() => {});
    return next;
  }, []);

  // A refused call may mean the session ended: Rust has then already deleted it.
  const recheckSession = useCallback(async () => {
    setAccount(await bridge.account.getSession());
  }, []);

  useEffect(() => {
    let cancelled = false;
    void bridge.account.getSession().then((found) => {
      if (cancelled) return;
      setAccount((current) => current ?? found);
      setSessionLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (accountId) return;
    setSyncData(null);
    setSyncMessage(null);
    setSupportTickets([]);
    setPlayerReports([]);
  }, [accountId]);

  const completeLogin = useCallback(async (code: string) => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      const signedIn = await bridge.account.completeLogin(code);
      setAccount(signedIn);
      setWaitingForBrowser(false);
      setAuthSuccessMessage(`Signed in as ${signedIn.displayName}.`);
      setPromptClosed(true);
      latest.current.onChangeSettings({
        ...latest.current.settings,
        accountPromptDismissed: true,
      });
    } catch (error) {
      setAuthError(errorText(error, "Could not sign you in."));
    } finally {
      setAuthBusy(false);
    }
  }, []);

  // The browser hands the sign-in code back through a `wotwmods://auth` link. A link that had to
  // start Redline first comes too late: closing Redline ended the sign-in.
  useEffect(() => {
    const stop = bridge.account.onAuthCode((code) => {
      setSheetOpen(true);
      void completeLogin(code);
    });
    void bridge.account.readyAuthDeepLink().then(async (missed) => {
      if (!missed || (await bridge.account.getSession())) return;
      setAuthError("Redline was closed during the sign-in. Click Sign in with Discord to try again.");
      setSheetOpen(true);
    });
    return stop;
  }, [completeLogin]);

  const startLogin = useCallback(async () => {
    setAuthBusy(true);
    setAuthError(null);
    setAuthSuccessMessage(null);
    // A new start replaces the one before it, also when it fails.
    setWaitingForBrowser(false);
    try {
      await bridge.account.startDiscordLogin();
      setWaitingForBrowser(true);
    } catch (error) {
      setAuthError(errorText(error, "Could not start Discord sign-in."));
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const cancelLogin = useCallback(async () => {
    setWaitingForBrowser(false);
    setAuthError(null);
    await bridge.account.cancelLogin().catch(() => {});
  }, []);

  const logout = useCallback(async () => {
    setAuthBusy(true);
    try {
      await bridge.account.logout();
      setAccount(null);
      setAuthSuccessMessage(null);
      setWaitingForBrowser(false);
    } catch (error) {
      setAuthError(errorText(error, "Could not sign out."));
    } finally {
      setAuthBusy(false);
    }
  }, []);

  const dismissPrompt = useCallback(() => {
    setPromptClosed(true);
    latest.current.onChangeSettings({ ...latest.current.settings, accountPromptDismissed: true });
    void bridge.account.dismissPrompt().catch(() => {});
  }, []);

  /** Pulls, merges favourites and stores the result. `forceLocal` also stores this PC's settings. */
  const sync = useCallback(
    (forceLocal: boolean) =>
      inTurn(async () => {
        const id = accountIdRef.current;
        if (!id) return;
        const cloud = await bridge.account.pullSync();
        const base = readSyncBase(id);
        const { settings: nowSettings, updatePrefs: nowPrefs, favourites: here } = latest.current;
        const localPrefs: CloudPreferences = localToCloudPreferences(nowSettings, nowPrefs);
        const merged = mergeFavouritesSinceSync(here, cloud.favourites, base?.favourites ?? null);
        const preferences = forceLocal
          ? localPrefs
          : choosePreferencesToStore(localPrefs, cloud.preferences, base?.preferences ?? null);

        const unchanged =
          !forceLocal &&
          samePreferences(preferences, cloud.preferences) &&
          merged.length === cloud.favourites.length &&
          merged.every((item) => cloud.favourites.includes(item));
        const stored = unchanged
          ? cloud
          : await bridge.account.pushSync({
              favourites: merged,
              loadouts: cloud.loadouts,
              preferences,
            });
        setSyncData(stored);

        const changes = [
          ...merged.filter((item) => !here.includes(item)).map((item) => [item, true] as const),
          ...here.filter((item) => !merged.includes(item)).map((item) => [item, false] as const),
        ];
        let saved: string[] | null = null;
        for (const [item, favourite] of changes) {
          saved = await bridge.favourites.set(item, favourite).catch(() => saved);
        }
        if (saved) latest.current.onFavouritesChanged(saved);
        writeSyncBase(id, { favourites: merged, preferences: localPrefs });
      }),
    [inTurn],
  );

  // Quiet background sync: after signing in, and after favourites or preferences change.
  const changeKey = useMemo(
    () => JSON.stringify([favourites, localToCloudPreferences(settings, updatePrefs)]),
    [favourites, settings, updatePrefs],
  );
  useEffect(() => {
    if (!ready || !accountId) return;
    const timer = window.setTimeout(() => {
      void sync(false).catch(() => void recheckSession());
    }, SYNC_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [ready, accountId, changeKey, sync, recheckSession]);

  /** Runs a sync action the player asked for and says how it went. */
  const reportSync = useCallback(
    async (task: () => Promise<unknown>, done: string, failed: string) => {
      setSyncing(true);
      setSyncMessage(null);
      try {
        await task();
        setSyncMessage(done);
      } catch (error) {
        setSyncMessage(errorText(error, failed));
        await recheckSession();
      } finally {
        setSyncing(false);
      }
    },
    [recheckSession],
  );

  const syncNow = useCallback(
    () => reportSync(() => sync(true), "Synced.", "Could not sync."),
    [reportSync, sync],
  );

  const restoreFromCloud = useCallback(
    () =>
      reportSync(
        () =>
          inTurn(async () => {
            const cloud = await bridge.account.pullSync();
            setSyncData(cloud);
            const current = latest.current;
            const applied = applyCloudPreferences(
              cloud.preferences,
              current.settings,
              current.updatePrefs,
            );
            const wanted = mergeFavourites(current.favourites, cloud.favourites);
            let saved: string[] | null = null;
            for (const item of wanted.filter((entry) => !current.favourites.includes(entry))) {
              saved = await bridge.favourites.set(item, true).catch(() => saved);
            }
            if (saved) current.onFavouritesChanged(saved);
            current.onChangeSettings(applied.settings);
            current.onChangeUpdatePrefs(applied.updatePrefs);
          }),
        "Restored your cloud settings and favourites.",
        "Could not restore from the cloud.",
      ),
    [reportSync, inTurn],
  );

  const changeLoadouts = useCallback(
    (change: (loadouts: CloudLoadout[]) => CloudLoadout[]) =>
      inTurn(async () => {
        const cloud = await bridge.account.pullSync();
        setSyncData(
          await bridge.account.pushSync({
            favourites: cloud.favourites,
            preferences: cloud.preferences,
            loadouts: change(cloud.loadouts),
          }),
        );
      }),
    [inTurn],
  );

  const saveLoadout = useCallback(
    (name: string, enabledModIds: string[]) =>
      changeLoadouts((loadouts) => [
        ...loadouts,
        { id: makeLoadoutId(name), name, enabledModIds, updatedAt: new Date().toISOString() },
      ]),
    [changeLoadouts],
  );

  const deleteLoadout = useCallback(
    async (loadoutId: string) => {
      try {
        await changeLoadouts((loadouts) => loadouts.filter((entry) => entry.id !== loadoutId));
      } catch (error) {
        setSyncMessage(errorText(error, "Could not delete that loadout."));
        await recheckSession();
      }
    },
    [changeLoadouts, recheckSession],
  );

  // The sheet shows what is in the cloud as soon as it opens.
  useEffect(() => {
    if (!sheetOpen || !accountId) return;
    void bridge.account
      .pullSync()
      .then(setSyncData)
      .catch(() => void recheckSession());
  }, [sheetOpen, accountId, recheckSession]);

  const refreshSupport = useCallback(async () => {
    setSupportLoading(true);
    setSupportError(null);
    try {
      setSupportTickets(await bridge.account.listSupport());
    } catch (error) {
      setSupportError(errorText(error, "Could not load your support requests."));
      await recheckSession();
    } finally {
      setSupportLoading(false);
    }
  }, [recheckSession]);

  const loadSupportThread = useCallback(
    (ticketId: string) => bridge.account.getSupportThread(ticketId),
    [],
  );

  const replySupport = useCallback(
    async (ticketId: string, body: string) => {
      await bridge.account.replySupport(ticketId, body);
      void refreshSupport();
    },
    [refreshSupport],
  );

  const refreshReports = useCallback(async () => {
    setReportsLoading(true);
    setReportsError(null);
    try {
      setPlayerReports(await bridge.account.listReports());
    } catch (error) {
      setReportsError(errorText(error, "Could not load your reports."));
      await recheckSession();
    } finally {
      setReportsLoading(false);
    }
  }, [recheckSession]);

  const editReport = useCallback(async (reportId: string, patch: EditReportInput) => {
    const updated = await bridge.account.editReport(reportId, patch);
    setPlayerReports((prev) => prev.map((item) => (item.id === reportId ? updated : item)));
    return updated;
  }, []);

  const deleteReport = useCallback(async (reportId: string) => {
    await bridge.account.deleteReport(reportId);
    setPlayerReports((prev) => prev.filter((item) => item.id !== reportId));
  }, []);

  const showPrompt =
    ready &&
    sessionLoaded &&
    !account &&
    !promptClosed &&
    !sheetOpen &&
    !settings.accountPromptDismissed;

  return {
    account,
    sheetOpen,
    openSheet: useCallback(() => setSheetOpen(true), []),
    closeSheet: useCallback(() => {
      setSheetOpen(false);
      setAuthSuccessMessage(null);
      setAuthError(null);
    }, []),
    showPrompt,
    dismissPrompt,
    authBusy,
    waitingForBrowser,
    authError,
    authSuccessMessage,
    startLogin,
    cancelLogin,
    completeLogin,
    logout,
    syncData,
    syncing,
    syncMessage,
    syncNow,
    restoreFromCloud,
    saveLoadout,
    deleteLoadout,
    supportTickets,
    supportLoading,
    supportError,
    refreshSupport,
    loadSupportThread,
    replySupport,
    playerReports,
    reportsLoading,
    reportsError,
    setReportsError,
    refreshReports,
    editReport,
    deleteReport,
  };
}
