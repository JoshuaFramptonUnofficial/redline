import { useEffect, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  CloudDownload,
  CloudUpload,
  KeyRound,
  LifeBuoy,
  LogIn,
  LogOut,
  MessageSquareReply,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  CloudLoadout,
  CloudSyncData,
  PlayerAccount,
  PlayerReportSummary,
  PlayerSupportSummary,
  SupportThreadDetail,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { SectionTitle } from "@/parts/blocks";
import {
  Button,
  Confirm,
  Field,
  IconButton,
  Sheet,
  Tabs,
  TextArea,
  TextField,
} from "@/parts/controls";
import {
  formatReportStatusLabel,
  formatShortDate,
  resolveReportSubjectTitle,
} from "@/screens/reports";
import {
  formatSupportStatusLabel,
  formatSupportTopicLabel,
  formatSyncTimestamp,
  getDisplayInitial,
} from "./account-logic";

export interface ApplyLoadoutResult {
  appliedCount: number;
  missingModIds: string[];
  error?: string | null;
}

export interface AccountSheetProps {
  open: boolean;
  onClose: () => void;

  account: PlayerAccount | null;
  authBusy: boolean;
  waitingForBrowser: boolean;
  authError: string | null;
  authSuccessMessage?: string | null;
  onStartDiscordLogin: () => Promise<void>;
  onCompleteLogin: (code: string) => Promise<void>;
  onLogout: () => Promise<void>;

  // Cloud sync
  syncData: CloudSyncData | null;
  syncing: boolean;
  syncMessage: string | null;
  localFavouritesCount: number;
  enabledCatalogueModIds: string[];
  listings: readonly CatalogueListing[];
  onSyncNow: () => Promise<void>;
  onRestoreFromCloud: () => Promise<void>;
  onSaveLoadout: (name: string) => Promise<void>;
  onApplyLoadout: (loadout: CloudLoadout) => Promise<ApplyLoadoutResult>;
  onDeleteLoadout: (loadoutId: string) => Promise<void>;

  // Support conversations
  supportTickets: PlayerSupportSummary[];
  supportLoading: boolean;
  supportError: string | null;
  onRefreshSupport: () => Promise<void>;
  onLoadSupportThread: (ticketId: string) => Promise<SupportThreadDetail>;
  onReplySupport: (ticketId: string, body: string) => Promise<void>;
  onNewSupportRequest: () => void;

  // Player reports
  playerReports: PlayerReportSummary[];
  reportsLoading: boolean;
  reportsError: string | null;
  onRefreshReports: () => Promise<void>;
  onOpenReport: (report: PlayerReportSummary) => void;
  onWithdrawReport: (reportId: string) => Promise<void>;
}

const SIGNED_OUT_PERKS = [
  {
    icon: Cloud,
    title: "Sync favourites, mod loadouts & settings",
    detail: "Carry your mod lists and preferences across PCs without ever uploading game files.",
  },
  {
    icon: Pencil,
    title: "Edit or withdraw your bug reports",
    detail: "Update details or remove an open report anytime. Reports remain anonymous by default.",
  },
  {
    icon: MessageSquareReply,
    title: "Two-way support conversations",
    detail: "See staff replies and respond directly inside Redline.",
  },
] as const;

export function AccountSheet({
  open,
  onClose,
  account,
  authBusy,
  waitingForBrowser,
  authError,
  authSuccessMessage = null,
  onStartDiscordLogin,
  onCompleteLogin,
  onLogout,
  syncData,
  syncing,
  syncMessage,
  localFavouritesCount,
  enabledCatalogueModIds,
  listings,
  onSyncNow,
  onRestoreFromCloud,
  onSaveLoadout,
  onApplyLoadout,
  onDeleteLoadout,
  supportTickets,
  supportLoading,
  supportError,
  onRefreshSupport,
  onLoadSupportThread,
  onReplySupport,
  onNewSupportRequest,
  playerReports,
  reportsLoading,
  reportsError,
  onRefreshReports,
  onOpenReport,
  onWithdrawReport,
}: AccountSheetProps) {
  const [activeTab, setActiveTab] = useState<string>("sync");
  const [showCodeBox, setShowCodeBox] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const [localAuthError, setLocalAuthError] = useState<string | null>(null);

  const [loadoutName, setLoadoutName] = useState("");
  const [savingLoadout, setSavingLoadout] = useState(false);
  const [loadoutFeedback, setLoadoutFeedback] = useState<{
    text: string;
    warning?: boolean;
  } | null>(null);

  const [activeThread, setActiveThread] = useState<SupportThreadDetail | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  const [withdrawTarget, setWithdrawTarget] = useState<PlayerReportSummary | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);

  // Automatically reveal the manual fallback code box once waiting for Discord in browser.
  useEffect(() => {
    if (waitingForBrowser) {
      setShowCodeBox(true);
    }
  }, [waitingForBrowser]);

  // Reset transient state when switching accounts or closing.
  useEffect(() => {
    if (!account) {
      setActiveThread(null);
      setReplyDraft("");
      setLoadoutFeedback(null);
    } else {
      setManualCode("");
      setLocalAuthError(null);
      setShowCodeBox(false);
    }
  }, [account]);

  // Load tab data when the sheet opens or the user switches tabs.
  useEffect(() => {
    if (!open || !account) return;
    if (activeTab === "support") {
      void onRefreshSupport();
    } else if (activeTab === "reports") {
      void onRefreshReports();
    }
  }, [open, account, activeTab, onRefreshSupport, onRefreshReports]);

  async function handleCodeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = manualCode.trim();
    if (trimmed.length < 8) {
      setLocalAuthError("Paste the full sign-in code shown in your browser.");
      return;
    }
    setLocalAuthError(null);
    await onCompleteLogin(trimmed);
  }

  async function handleSaveLoadoutSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = loadoutName.trim();
    if (!trimmed) {
      setLoadoutFeedback({ text: "Enter a name for this loadout first.", warning: true });
      return;
    }
    setSavingLoadout(true);
    setLoadoutFeedback(null);
    try {
      await onSaveLoadout(trimmed);
      setLoadoutName("");
      setLoadoutFeedback({ text: `Saved loadout "${trimmed}".` });
    } catch (err) {
      setLoadoutFeedback({
        text: typeof err === "string" ? err : err instanceof Error ? err.message : "Could not save loadout.",
        warning: true,
      });
    } finally {
      setSavingLoadout(false);
    }
  }

  async function handleApplyLoadoutClick(loadout: CloudLoadout) {
    setLoadoutFeedback(null);
    const result = await onApplyLoadout(loadout);
    if (result.error) {
      setLoadoutFeedback({ text: result.error, warning: true });
      return;
    }
    if (result.missingModIds.length > 0) {
      setLoadoutFeedback({
        text: `Applied "${loadout.name}" (${result.appliedCount} enabled). ${result.missingModIds.length} ${
          result.missingModIds.length === 1 ? "mod isn't" : "mods aren't"
        } installed on this PC yet: ${result.missingModIds.join(", ")}.`,
        warning: true,
      });
    } else {
      setLoadoutFeedback({
        text: `Applied "${loadout.name}" (${result.appliedCount} ${
          result.appliedCount === 1 ? "mod" : "mods"
        } enabled).`,
      });
    }
  }

  async function handleOpenSupportTicket(ticketId: string) {
    setThreadLoading(true);
    setThreadError(null);
    setReplyError(null);
    setReplyDraft("");
    try {
      const detail = await onLoadSupportThread(ticketId);
      setActiveThread(detail);
    } catch (err) {
      setThreadError(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "Could not load that support conversation.",
      );
    } finally {
      setThreadLoading(false);
    }
  }

  async function handleSendReply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeThread || replyBusy) return;
    const trimmed = replyDraft.trim();
    if (!trimmed) {
      setReplyError("Write a reply before sending.");
      return;
    }
    setReplyBusy(true);
    setReplyError(null);
    try {
      await onReplySupport(activeThread.ticket.id, trimmed);
      setReplyDraft("");
      const updated = await onLoadSupportThread(activeThread.ticket.id);
      setActiveThread(updated);
    } catch (err) {
      setReplyError(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "Could not send your reply.",
      );
    } finally {
      setReplyBusy(false);
    }
  }

  async function handleConfirmWithdraw() {
    if (!withdrawTarget || withdrawing) return;
    setWithdrawing(true);
    try {
      await onWithdrawReport(withdrawTarget.id);
      setWithdrawTarget(null);
    } finally {
      setWithdrawing(false);
    }
  }

  const loadouts = syncData?.loadouts ?? [];
  const favCount = Math.max(localFavouritesCount, syncData?.favourites.length ?? 0);
  const displayAuthError = localAuthError ?? authError;

  return (
    <Sheet title="Account" open={open} onClose={onClose}>
      <div className="flex flex-col gap-6 p-6">
        <div className="flex flex-col gap-1 pr-10">
          <h1 className="headline text-section leading-none text-text">Account</h1>
          <p className="text-small text-second">
            Optional Discord sign-in for cloud sync, editable reports, and support replies.
          </p>
        </div>

        {authSuccessMessage ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-line bg-raised px-4 py-2.5 text-small text-text"
          >
            <Check className="size-4 shrink-0 text-green" aria-hidden="true" />
            <span>{authSuccessMessage}</span>
          </div>
        ) : null}

        {!account ? (
          <div className="flex max-w-[680px] flex-col gap-5">
            <div className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
              <div className="flex flex-col gap-1">
                <h2 className="text-name font-semibold text-text">Sign in with Discord</h2>
                <p className="text-small text-second">
                  Redline works without an account. Sign in anytime to unlock these extras:
                </p>
              </div>

              <ul className="flex flex-col gap-3">
                {SIGNED_OUT_PERKS.map((perk) => {
                  const Icon = perk.icon;
                  return (
                    <li
                      key={perk.title}
                      className="flex items-start gap-3 rounded-xl border border-line bg-card/80 p-3.5"
                    >
                      <span
                        className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-raised text-red"
                        aria-hidden="true"
                      >
                        <Icon className="size-4" />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-body font-medium text-text">{perk.title}</span>
                        <span className="text-small text-second">{perk.detail}</span>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button
                  variant="primary"
                  icon={LogIn}
                  disabled={authBusy}
                  onClick={() => void onStartDiscordLogin()}
                >
                  {authBusy ? "Connecting…" : "Sign in with Discord"}
                </Button>
                <button
                  type="button"
                  onClick={() => setShowCodeBox((prev) => !prev)}
                  className="inline-flex cursor-pointer items-center gap-1.5 text-small text-second transition-colors hover:text-text focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                >
                  <KeyRound className="size-3.5" aria-hidden="true" />
                  <span>Have a sign-in code?</span>
                  {showCodeBox ? (
                    <ChevronDown className="size-3.5" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  )}
                </button>
              </div>

              {waitingForBrowser ? (
                <p role="status" className="text-small text-second">
                  Waiting for Discord in your browser… if Redline doesn&apos;t pop back
                  automatically, paste the code here.
                </p>
              ) : null}

              {showCodeBox ? (
                <form
                  onSubmit={handleCodeSubmit}
                  className="flex flex-col gap-3 border-t border-line pt-4"
                >
                  <Field label="Sign-in code" htmlFor="account-signin-code">
                    <TextField
                      id="account-signin-code"
                      value={manualCode}
                      onChange={(val) => {
                        setManualCode(val);
                        if (localAuthError) setLocalAuthError(null);
                      }}
                      placeholder="Paste code from browser"
                      disabled={authBusy}
                    />
                  </Field>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      variant="plain"
                      disabled={authBusy || manualCode.trim().length === 0}
                    >
                      {authBusy ? "Signing in…" : "Complete sign-in"}
                    </Button>
                  </div>
                </form>
              ) : null}

              {displayAuthError ? (
                <p role="alert" className="text-small text-amber">
                  {displayAuthError}
                </p>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="flex max-w-[720px] flex-col gap-6">
            {/* Signed-in profile header card (CSP-clean monogram badge — no external avatar images) */}
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-line bg-raised/40 p-5">
              <div className="flex min-w-0 items-center gap-3.5">
                <span
                  aria-hidden="true"
                  className="flex size-12 shrink-0 items-center justify-center rounded-full border border-red/40 bg-red/20 text-name font-bold text-text"
                >
                  {getDisplayInitial(account.displayName)}
                </span>
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-name font-semibold text-text">
                      {account.displayName}
                    </span>
                    {account.roles.creator ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-line bg-card px-2.5 py-0.5 text-small text-text">
                        <Sparkles className="size-3 text-red" aria-hidden="true" />
                        Creator
                      </span>
                    ) : null}
                    {account.roles.admin ? (
                      <span className="inline-flex items-center gap-1 rounded-full border border-line bg-card px-2.5 py-0.5 text-small text-text">
                        <Shield className="size-3 text-amber" aria-hidden="true" />
                        Admin
                      </span>
                    ) : null}
                  </div>
                  <span className="text-small text-second">Signed in with Discord</span>
                </div>
              </div>

              <Button
                variant="plain"
                icon={LogOut}
                disabled={authBusy}
                onClick={() => void onLogout()}
              >
                Sign out
              </Button>
            </div>

            <Tabs
              label="Account sections"
              value={activeTab}
              onChange={(next) => {
                setActiveTab(next);
                if (next !== "support") setActiveThread(null);
              }}
              tabs={[
                { id: "sync", label: "Cloud Sync" },
                {
                  id: "support",
                  label: "Support",
                  count: supportTickets.length > 0 ? supportTickets.length : undefined,
                },
                {
                  id: "reports",
                  label: "My Reports",
                  count: playerReports.length > 0 ? playerReports.length : undefined,
                },
              ]}
            />

            {activeTab === "sync" ? (
              <div className="flex flex-col gap-6">
                <section className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <div className="flex flex-col gap-1">
                      <span className="text-body font-medium text-text">Cloud status</span>
                      <span className="numeral text-small text-second">
                        Last synced: {formatSyncTimestamp(syncData?.updatedAt ?? null)} · {favCount}{" "}
                        {favCount === 1 ? "favourite" : "favourites"} · {loadouts.length}{" "}
                        {loadouts.length === 1 ? "loadout" : "loadouts"}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="plain"
                        icon={CloudDownload}
                        disabled={syncing}
                        onClick={() => void onRestoreFromCloud()}
                      >
                        Restore from cloud
                      </Button>
                      <Button
                        variant="primary"
                        icon={CloudUpload}
                        disabled={syncing}
                        onClick={() => void onSyncNow()}
                      >
                        {syncing ? "Syncing…" : "Sync now"}
                      </Button>
                    </div>
                  </div>
                  {syncMessage ? (
                    <p role="status" className="text-small text-text">
                      {syncMessage}
                    </p>
                  ) : null}
                  <p className="border-t border-line pt-3 text-small text-second">
                    Only your favourites, loadout mod lists, and launcher preferences are synced —
                    never game files or PC paths.
                  </p>
                </section>

                <section className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
                  <SectionTitle>Mod Loadouts</SectionTitle>
                  <p className="text-small text-second">
                    Save your currently enabled catalogue mods ({enabledCatalogueModIds.length}{" "}
                    active) as a reusable preset.
                  </p>

                  <form onSubmit={handleSaveLoadoutSubmit} className="flex flex-wrap items-end gap-2">
                    <div className="min-w-[200px] flex-1">
                      <Field label="Save current mods as loadout" htmlFor="account-loadout-name">
                        <TextField
                          id="account-loadout-name"
                          value={loadoutName}
                          onChange={setLoadoutName}
                          placeholder="e.g. Classic 2005 Setup"
                          maxLength={60}
                          disabled={savingLoadout}
                        />
                      </Field>
                    </div>
                    <Button
                      type="submit"
                      variant="plain"
                      icon={Plus}
                      disabled={savingLoadout || loadoutName.trim().length === 0}
                    >
                      {savingLoadout ? "Saving…" : "Save loadout"}
                    </Button>
                  </form>

                  {loadoutFeedback ? (
                    <p
                      role="status"
                      className={`text-small ${loadoutFeedback.warning ? "text-amber" : "text-text"}`}
                    >
                      {loadoutFeedback.text}
                    </p>
                  ) : null}

                  {loadouts.length === 0 ? (
                    <p className="text-small text-second">
                      No saved loadouts yet. Enable the mods you want and save a loadout above.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2.5">
                      {loadouts.map((loadout) => (
                        <li
                          key={loadout.id}
                          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-card px-4 py-3"
                        >
                          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate text-body font-medium text-text">
                              {loadout.name}
                            </span>
                            <span className="numeral text-small text-second">
                              {loadout.enabledModIds.length}{" "}
                              {loadout.enabledModIds.length === 1 ? "mod" : "mods"} · Updated{" "}
                              {formatShortDate(loadout.updatedAt)}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <Button
                              variant="plain"
                              onClick={() => void handleApplyLoadoutClick(loadout)}
                            >
                              Apply
                            </Button>
                            <IconButton
                              icon={Trash2}
                              label={`Delete ${loadout.name}`}
                              onClick={() => void onDeleteLoadout(loadout.id)}
                            />
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              </div>
            ) : activeTab === "support" ? (
              <div className="flex flex-col gap-4">
                {activeThread ? (
                  <div className="flex flex-col gap-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <Button
                        variant="plain"
                        icon={ArrowLeft}
                        onClick={() => {
                          setActiveThread(null);
                          setReplyError(null);
                        }}
                      >
                        All support requests
                      </Button>
                      <span className="rounded-full border border-line bg-raised px-2.5 py-0.5 text-small text-text">
                        {formatSupportStatusLabel(activeThread.ticket.status)}
                      </span>
                    </div>

                    <div className="flex flex-col gap-2 rounded-2xl border border-line bg-raised/40 p-5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-small text-second">
                        <span>{formatSupportTopicLabel(activeThread.ticket.topic)}</span>
                        <span className="numeral">
                          {formatShortDate(activeThread.ticket.createdAt)}
                        </span>
                      </div>
                      <h2 className="text-body font-semibold text-text">
                        {activeThread.ticket.subject}
                      </h2>
                      <p className="text-body whitespace-pre-wrap break-words text-text">
                        {activeThread.ticket.description}
                      </p>
                    </div>

                    <div className="flex flex-col gap-3">
                      {activeThread.messages.length === 0 ? (
                        <p className="text-small text-second">
                          No replies yet. You can add more details below while waiting for staff.
                        </p>
                      ) : (
                        activeThread.messages.map((msg) => {
                          const isAdmin = msg.senderRole === "admin";
                          return (
                            <div
                              key={msg.id}
                              className={`flex flex-col gap-1.5 rounded-xl border p-4 ${
                                isAdmin
                                  ? "border-red/30 bg-red/5"
                                  : "border-line bg-card"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 text-small">
                                <span className="font-medium text-text">
                                  {msg.senderName}
                                  {isAdmin ? " · Redline Staff" : " · You"}
                                </span>
                                <span className="numeral text-second">
                                  {formatShortDate(msg.createdAt)}
                                </span>
                              </div>
                              <p className="text-body whitespace-pre-wrap break-words text-text">
                                {msg.body}
                              </p>
                            </div>
                          );
                        })
                      )}
                    </div>

                    {activeThread.ticket.status === "closed" ? (
                      <p
                        role="status"
                        className="rounded-xl border border-line bg-raised px-4 py-3 text-small text-second"
                      >
                        This support request is closed. Open a new support request if you still
                        need help.
                      </p>
                    ) : (
                      <form
                        onSubmit={handleSendReply}
                        className="flex flex-col gap-3 rounded-2xl border border-line bg-raised/40 p-4"
                      >
                        <Field
                          label="Reply"
                          htmlFor="account-support-reply"
                          error={replyError}
                        >
                          <TextArea
                            id="account-support-reply"
                            value={replyDraft}
                            onChange={(val) => {
                              setReplyDraft(val);
                              if (replyError) setReplyError(null);
                            }}
                            placeholder="Write a reply…"
                            rows={3}
                            maxLength={3000}
                            disabled={replyBusy}
                          />
                        </Field>
                        <div className="flex justify-end">
                          <Button
                            type="submit"
                            variant="primary"
                            icon={Send}
                            disabled={replyBusy || replyDraft.trim().length === 0}
                          >
                            {replyBusy ? "Sending…" : "Send reply"}
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-small text-second">
                        Your linked support requests and staff replies.
                      </span>
                      <div className="flex items-center gap-2">
                        <IconButton
                          icon={RefreshCw}
                          label="Refresh support requests"
                          onClick={() => void onRefreshSupport()}
                          disabled={supportLoading}
                        />
                        <Button
                          variant="plain"
                          icon={LifeBuoy}
                          onClick={onNewSupportRequest}
                        >
                          New support request
                        </Button>
                      </div>
                    </div>

                    {supportError || threadError ? (
                      <p role="alert" className="text-small text-amber">
                        {threadError ?? supportError}
                      </p>
                    ) : null}

                    {supportLoading || threadLoading ? (
                      <p className="text-small text-second">Loading support requests…</p>
                    ) : supportTickets.length === 0 ? (
                      <div className="rounded-2xl border border-line bg-raised/40 p-5 text-small text-second">
                        No support requests linked to your account yet. Any request you send while
                        signed in will appear here so you can reply directly.
                      </div>
                    ) : (
                      <ul className="flex flex-col gap-2.5">
                        {supportTickets.map((ticket) => (
                          <li key={ticket.id}>
                            <button
                              type="button"
                              onClick={() => void handleOpenSupportTicket(ticket.id)}
                              className="flex w-full cursor-pointer flex-col gap-2 rounded-xl border border-line bg-card p-4 text-left transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                            >
                              <div className="flex items-start justify-between gap-3">
                                <span className="min-w-0 flex-1 truncate text-body font-medium text-text">
                                  {ticket.subject}
                                </span>
                                <span className="shrink-0 rounded-full border border-line bg-raised px-2.5 py-0.5 text-small text-text">
                                  {formatSupportStatusLabel(ticket.status)}
                                </span>
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small text-second">
                                <span>{formatSupportTopicLabel(ticket.topic)}</span>
                                <span aria-hidden="true">·</span>
                                <span className="numeral">
                                  {ticket.messageCount}{" "}
                                  {ticket.messageCount === 1 ? "reply" : "replies"}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="numeral">
                                  {formatShortDate(ticket.updatedAt)}
                                </span>
                              </div>
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-small text-second">
                    Bug reports and suggestions submitted while signed in.
                  </span>
                  <IconButton
                    icon={RefreshCw}
                    label="Refresh my reports"
                    onClick={() => void onRefreshReports()}
                    disabled={reportsLoading}
                  />
                </div>

                {reportsError ? (
                  <p role="alert" className="text-small text-amber">
                    {reportsError}
                  </p>
                ) : null}

                {reportsLoading ? (
                  <p className="text-small text-second">Loading your reports…</p>
                ) : playerReports.length === 0 ? (
                  <div className="rounded-2xl border border-line bg-raised/40 p-5 text-small text-second">
                    No bug reports linked to your account yet. Reports you submit while signed in
                    stay anonymous by default and can be edited or withdrawn while open.
                  </div>
                ) : (
                  <ul className="flex flex-col gap-2.5">
                    {playerReports.map((report) => (
                      <li
                        key={report.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-card p-4"
                      >
                        <button
                          type="button"
                          onClick={() => onOpenReport(report)}
                          className="flex min-w-0 flex-1 cursor-pointer flex-col gap-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-body font-medium text-text">
                              {report.title}
                            </span>
                            <span className="shrink-0 rounded-full border border-line bg-raised px-2 py-0.5 text-small text-text">
                              {formatReportStatusLabel(report)}
                            </span>
                            {report.editedAt ? (
                              <span className="shrink-0 rounded-full border border-line bg-raised/70 px-2 py-0.5 text-small text-second">
                                Edited
                              </span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 text-small text-second">
                            <span>{resolveReportSubjectTitle(report, listings)}</span>
                            <span aria-hidden="true">·</span>
                            <span className="numeral">{formatShortDate(report.createdAt)}</span>
                          </div>
                        </button>

                        {report.canEdit ? (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <Button
                              variant="plain"
                              icon={Pencil}
                              onClick={() => onOpenReport(report)}
                            >
                              Edit
                            </Button>
                            <IconButton
                              icon={Trash2}
                              label={`Withdraw ${report.title}`}
                              onClick={() => setWithdrawTarget(report)}
                            />
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <Confirm
        title="Withdraw this report?"
        open={withdrawTarget !== null}
        confirmLabel={withdrawing ? "Withdrawing…" : "Withdraw report"}
        cancelLabel="Cancel"
        confirmDisabled={withdrawing}
        onConfirm={() => void handleConfirmWithdraw()}
        onCancel={() => {
          if (!withdrawing) setWithdrawTarget(null);
        }}
      >
        This permanently removes &ldquo;{withdrawTarget?.title}&rdquo; and its attachments from the
        board.
      </Confirm>
    </Sheet>
  );
}
