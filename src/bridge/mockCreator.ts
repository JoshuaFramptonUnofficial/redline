// The stand-in for creator tools: enough of a server to try every state in a plain browser.
import type { Catalogue, CatalogueListing } from "@/catalogue/types";
import { listingLabels } from "@/catalogue/labels";
import type { BugReport } from "./types";
import {
  type CreatorBridge,
  type CreatorMod,
  type CreatorReport,
  type CreatorSubmission,
  type CreatorVideo,
  type PickedModFile,
  type SavedMod,
  type UnlockedSession,
  type UploadProgress,
  CreatorError,
} from "./creator";

export interface MockCreatorOptions {
  /** Whose mods these are: null for a player who is no creator, "first" for the first mod's maker. */
  displayName: string | null;
  trusted?: boolean;
  twoFactor?: boolean;
  /** The player is an admin. */
  admin?: boolean;
  /** The Admin off switch. */
  off?: boolean;
  termsMissing?: boolean;
  canSetDonationLink?: boolean;
  /** The first save meets a newer copy. */
  conflict?: boolean;
  /** The session ends at the first save. */
  lockOnSave?: boolean;
  /** A new version fails its checks. */
  failCheck?: boolean;
  /** An edit already waits for review. */
  waitingEdit?: boolean;
  /** Milliseconds each answer takes. */
  delay?: number;
}

/** The code that always works in the stand-in; any other six digits are refused. */
export const MOCK_CODE = "123456";
const HOLD_MS = 15 * 60_000;
const FILE_BYTES = 148 * 1024 * 1024;

const STILL_WAITING = new Set(["waiting", "queued", "hold", "pulled"]);

function toCreatorMod(listing: CatalogueListing): CreatorMod {
  const newest = listing.versions[listing.versions.length - 1];
  return {
    id: listing.id,
    kind: listing.kind,
    category: listing.category.replace(/_/g, "-"),
    title: listing.title,
    description: listing.description,
    screenshots: [...listing.screenshots],
    video: listing.video
      ? {
          videoId: listing.video.youtubeId,
          title: listing.video.title,
          channel: null,
          hidden: false,
        }
      : null,
    donationLink: listing.donationLink,
    sourceUrl: listing.sourceUrl ?? null,
    license: listing.license ?? null,
    published: true,
    hidden: false,
    isOwner: true,
    labels: listingLabels(listing).map((label) => ({ label, expiresAt: null })),
    updatedLabelCooldownUntil: null,
    versions: listing.versions.map((version) => ({
      version: version.version,
      gameBuild: version.gameBuild,
      date: version.date,
      notes: version.notes,
      notWorkingOn: [...version.notWorkingOn],
      notWorkingFrom: version.notWorkingFrom ?? null,
      published: true,
      isNewestPublished: version === newest,
    })),
    openReportCount: 0,
    updatedAt: newest?.date ?? "2026-12-01",
  };
}

function toCreatorReport(report: BugReport, modTitle: string): CreatorReport {
  return {
    id: report.id,
    modId: report.modId ?? "",
    modTitle,
    version: report.version,
    gameBuild: report.gameBuild ?? 0,
    title: report.title,
    status: report.status,
    knownKind: report.knownKind,
    fixedInVersion: report.fixedInVersion,
    resolution: null,
    resolutionReason: null,
    isGameBug: report.isGameBug,
    isSuggestion: Boolean(report.isSuggestion),
    meTooCount: report.meTooCount,
    attachmentCount: report.attachments.length,
    hasPrivateLog: false,
    hasCreatorReply: report.creatorReply !== null,
    creatorReply: report.creatorReply,
    createdAt: report.createdAt,
  };
}

export function createMockCreator(
  load: () => Promise<Catalogue>,
  options: MockCreatorOptions,
  seedReports: readonly BugReport[] = [],
): CreatorBridge & { lock(): Promise<void> } {
  const trusted = options.trusted === true;
  const twoFactor = options.twoFactor !== false;
  const delay = options.delay ?? 250;
  const lockedListeners = new Set<() => void>();
  const progressListeners = new Set<(progress: UploadProgress) => void>();

  let maker = options.displayName;
  let session: UnlockedSession | null = null;
  let conflictLeft = options.conflict === true;
  let lockLeft = options.lockOnSave === true;
  let sequence = 0;
  let submissions: CreatorSubmission[] = [];
  let mods: Map<string, { mod: CreatorMod; revision: number }> | null = null;
  let reports: Map<string, CreatorReport> | null = null;
  let builds: { build: number; label: string | null; latest: boolean }[] = [];
  /** The picture behind each key `addPictures` handed out. */
  const pending = new Map<string, string>();
  let file: (PickedModFile & { sent: number; done: boolean; wish: "pause" | "cancel" | null }) | null =
    null;

  const wait = (ms = delay) =>
    ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

  function lockNow() {
    if (!session) return;
    session = null;
    for (const listener of lockedListeners) listener();
  }

  async function needSession(): Promise<void> {
    await wait();
    if (!session) {
      throw new CreatorError("CREATOR_LOCKED", "Creator tools are closed right now. Try again.");
    }
  }

  function needOpenable() {
    if (options.off) {
      throw new CreatorError("CREATOR_TOOLS_OFF", "Creator tools are switched off right now.");
    }
    if (options.displayName === null) {
      throw new CreatorError("NOT_A_CREATOR", "This account is not a creator.");
    }
    if (options.termsMissing) {
      throw new CreatorError("TERMS_REQUIRED", "Accept the creator terms in the Creator Portal first.");
    }
  }

  function openNow(): UnlockedSession {
    session = {
      creator: {
        id: "mock-creator",
        displayName: maker ?? "",
        trusted,
        hasTwoFactor: twoFactor,
      },
      expiresAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
    };
    return session;
  }

  async function loadMods() {
    if (mods && reports) return { mods, reports };
    const catalogue = await load();
    if (maker === "first") maker = catalogue.listings[0]?.creator ?? null;
    const own = catalogue.listings.filter(
      (listing) =>
        maker !== null && (listing.creator === maker || listing.coOwners.includes(maker)),
    );
    builds = [...catalogue.builds]
      .sort((a, b) => b.build - a.build)
      .map((entry, index) => ({ build: entry.build, label: entry.label ?? null, latest: index === 0 }));
    mods = new Map(own.map((listing) => [listing.id, { mod: toCreatorMod(listing), revision: 1 }]));
    reports = new Map(
      seedReports.flatMap((report) => {
        const entry = report.modId ? mods?.get(report.modId) : undefined;
        return entry ? [[report.id, toCreatorReport(report, entry.mod.title)] as const] : [];
      }),
    );
    if (options.waitingEdit && own[0]) {
      submissions.push(submission("listing_edit", own[0].id, own[0].title, null, "queued"));
    }
    return { mods, reports };
  }

  async function findMod(modId: string) {
    const entry = (await loadMods()).mods.get(modId);
    if (!entry) throw new CreatorError("NOT_FOUND", "That mod is not one of yours.");
    return entry;
  }

  async function findReport(reportId: string) {
    const report = (await loadMods()).reports.get(reportId);
    if (!report) throw new CreatorError("NOT_FOUND", "That report is not about one of your mods.");
    return report;
  }

  function submission(
    type: CreatorSubmission["type"],
    listingId: string,
    title: string,
    version: string | null,
    state: CreatorSubmission["state"],
  ): CreatorSubmission {
    sequence += 1;
    return {
      id: `mock-submission-${sequence}`,
      type,
      state,
      listingId,
      title,
      version,
      checksStatus: state === "waiting" ? "waiting" : "passed",
      checksReasons: [],
      checksWarnings: [],
      holdUntil: null,
      decisionReason: null,
      createdAt: new Date().toISOString(),
    };
  }

  function waitingEdit(modId: string): CreatorSubmission | null {
    return (
      submissions.find(
        (item) =>
          item.listingId === modId && item.type === "listing_edit" && STILL_WAITING.has(item.state),
      ) ?? null
    );
  }

  function openReports(modId: string): number {
    return [...(reports?.values() ?? [])].filter(
      (report) => report.modId === modId && report.status === "open" && !report.resolution,
    ).length;
  }

  /** The checks every save goes through: the session, then the revision. */
  function checkSave(entry: { mod: CreatorMod; revision: number }, revision: string) {
    if (lockLeft) {
      lockLeft = false;
      lockNow();
      throw new CreatorError("CREATOR_LOCKED", "Creator tools are closed right now. Try again.");
    }
    if (conflictLeft) {
      conflictLeft = false;
      entry.revision += 1;
      entry.mod = {
        ...entry.mod,
        title: `${entry.mod.title} (new name)`,
        license: "MIT",
      };
    }
    if (revision !== String(entry.revision)) {
      throw new CreatorError("EDIT_CONFLICT", "This mod changed since you opened it.", {
        mod: structuredClone(entry.mod),
        revision: String(entry.revision),
      });
    }
  }

  function saved(
    entry: { mod: CreatorMod; revision: number },
    sent: CreatorSubmission | null = null,
  ): SavedMod {
    return {
      mod: structuredClone(entry.mod),
      revision: String(entry.revision),
      submission: sent ? { ...sent } : null,
    };
  }

  function publicPictures(order: readonly string[]): string[] {
    return order.map((entry) => pending.get(entry) ?? entry);
  }

  async function changeReport(
    reportId: string,
    change: (report: CreatorReport) => Partial<CreatorReport>,
  ): Promise<CreatorReport> {
    await needSession();
    const report = await findReport(reportId);
    Object.assign(report, change(report));
    return { ...report };
  }

  const anyReports = new Map<string, CreatorReport>();

  async function findAnyReport(reportId: string): Promise<CreatorReport> {
    await wait();
    if (!options.admin) throw new CreatorError("NOT_AN_ADMIN", "Only an admin can do that.");
    const known = anyReports.get(reportId);
    if (known) return known;
    const seed = seedReports.find((report) => report.id === reportId);
    if (!seed) throw new CreatorError("NOT_FOUND", "Bug report not found.");
    const made = {
      ...toCreatorReport(seed, seed.modId ?? "Redline"),
      adminReply: seed.adminReply ?? null,
      adminReplyAt: seed.adminReplyAt ?? null,
    };
    anyReports.set(reportId, made);
    return made;
  }

  async function changeAnyReport(
    reportId: string,
    change: Partial<CreatorReport>,
  ): Promise<CreatorReport> {
    return { ...Object.assign(await findAnyReport(reportId), change) };
  }

  return {
    async status() {
      await wait();
      await loadMods();
      return {
        enabled: !options.off,
        creator:
          maker === null
            ? null
            : {
                id: "mock-creator",
                displayName: maker,
                trusted,
                hasTwoFactor: twoFactor,
                termsAccepted: !options.termsMissing,
                canSetDonationLink: options.canSetDonationLink ?? null,
              },
        unlocked: session,
      };
    },
    async open() {
      await wait();
      needOpenable();
      return openNow();
    },
    async lock() {
      lockNow();
    },
    onLocked(listener) {
      lockedListeners.add(listener);
      return () => lockedListeners.delete(listener);
    },

    async listMods() {
      await needSession();
      return [...(await loadMods()).mods.values()].map(({ mod }) => ({
        id: mod.id,
        kind: mod.kind,
        category: mod.category,
        title: mod.title,
        isOwner: mod.isOwner,
        published: mod.published,
        hidden: mod.hidden,
        packOnly: false,
        latestVersion: mod.versions[mod.versions.length - 1]?.version ?? null,
        openReportCount: openReports(mod.id),
        waitingReviews: submissions.filter(
          (item) => item.listingId === mod.id && STILL_WAITING.has(item.state),
        ).length,
        coverUrl: mod.screenshots[0] ?? null,
        updatedAt: mod.updatedAt,
      }));
    },
    async openMod(modId) {
      await needSession();
      const entry = await findMod(modId);
      return {
        mod: { ...structuredClone(entry.mod), openReportCount: openReports(modId) },
        revision: String(entry.revision),
        waitingEdit: waitingEdit(modId),
      };
    },
    async saveMod(modId, changes) {
      await needSession();
      const entry = await findMod(modId);
      checkSave(entry, changes.revision);
      const { direct, review } = changes;
      if (direct?.labels) {
        const kept = entry.mod.labels.filter((label) => label.label === "featured");
        entry.mod.labels = [...kept, ...direct.labels.map((label) => ({ label, expiresAt: null }))];
      }
      if (direct?.sourceUrl !== undefined) entry.mod.sourceUrl = direct.sourceUrl;
      entry.revision += 1;
      if (!review) return saved(entry);
      const sent = submission(
        "listing_edit",
        modId,
        review.title ?? entry.mod.title,
        null,
        trusted ? "approved" : "queued",
      );
      submissions = [sent, ...submissions];
      if (trusted) {
        const video: CreatorVideo | null | undefined =
          review.video &&
          ({ videoId: review.video.videoId, title: null, channel: null, hidden: false } as const);
        const mod = entry.mod;
        entry.mod = {
          ...mod,
          title: review.title ?? mod.title,
          description: review.description ?? mod.description,
          category: review.category ?? mod.category,
          donationLink: review.donationLink === undefined ? mod.donationLink : review.donationLink,
          license: review.license === undefined ? mod.license : review.license,
          video: video === undefined ? mod.video : video,
          screenshots: review.screenshotsOrder
            ? publicPictures(review.screenshotsOrder)
            : mod.screenshots,
        };
      }
      return saved(entry, sent);
    },
    async saveVersion(modId, version, changes) {
      await needSession();
      const entry = await findMod(modId);
      checkSave(entry, changes.revision);
      const target = entry.mod.versions.find((item) => item.version === version);
      if (!target) throw new CreatorError("NOT_FOUND", "That version is not there any more.");
      if (changes.notes !== undefined) target.notes = changes.notes;
      if (changes.notWorkingOn) target.notWorkingOn = [...changes.notWorkingOn];
      if (changes.notWorkingFrom !== undefined) target.notWorkingFrom = changes.notWorkingFrom;
      if (changes.gameBuild !== undefined) target.gameBuild = changes.gameBuild;
      entry.revision += 1;
      return saved(entry);
    },
    async savePictures(modId, revision, order) {
      await needSession();
      const entry = await findMod(modId);
      checkSave(entry, revision);
      if (!trusted) throw new CreatorError("FORBIDDEN", "Only Trusted creators can do that.");
      entry.mod.screenshots = publicPictures(order);
      entry.revision += 1;
      return saved(entry);
    },
    async addPictures(room) {
      await needSession();
      const { mods: all } = await loadMods();
      const samples = [...all.values()].flatMap(({ mod }) => mod.screenshots);
      if (room < 1) {
        return { pictures: [], problem: { code: "BAD_INPUT", message: "The page is full." } };
      }
      sequence += 1;
      const key = `pics/mock/${sequence}.webp`;
      const sample = samples[sequence % Math.max(1, samples.length)] ?? "";
      pending.set(key, sample);
      return {
        pictures: [{ key, name: `picture-${sequence}.png`, previewDataUrl: sample }],
        problem: null,
      };
    },

    async pickModFile(kind) {
      await wait();
      sequence += 1;
      file = {
        handle: `mock-file-${sequence}`,
        name: kind === "mod" ? "my-mod.wotwmod" : "my-overlay.zip",
        sizeBytes: FILE_BYTES,
        sent: 0,
        done: false,
        wish: null,
      };
      return { handle: file.handle, name: file.name, sizeBytes: file.sizeBytes };
    },
    async uploadModFile(handle) {
      await needSession();
      const current = file;
      if (!current || current.handle !== handle) {
        throw new CreatorError("BAD_INPUT", "Pick the file again.");
      }
      current.wish = null;
      while (current.sent < current.sizeBytes) {
        await wait(delay);
        if (current.wish === "pause") {
          return { outcome: "paused", manifestId: null, manifestVersion: null };
        }
        if (current.wish === "cancel" || file !== current) {
          current.sent = 0;
          return { outcome: "cancelled", manifestId: null, manifestVersion: null };
        }
        current.sent = Math.min(current.sizeBytes, current.sent + current.sizeBytes / 16);
        for (const listener of progressListeners) {
          listener({ handle, sentBytes: current.sent, totalBytes: current.sizeBytes });
        }
      }
      current.done = true;
      return { outcome: "done", manifestId: null, manifestVersion: null };
    },
    onUploadProgress(listener) {
      progressListeners.add(listener);
      return () => progressListeners.delete(listener);
    },
    async controlUpload(handle, wish) {
      if (file?.handle === handle) file.wish = wish;
    },
    async forgetModFile() {
      if (file) file.wish = "cancel";
      file = null;
    },
    async sendVersion(modId, newVersion) {
      await needSession();
      const { mod } = await findMod(modId);
      if (!file?.done || file.handle !== newVersion.handle) {
        throw new CreatorError("BAD_INPUT", "Send the file first.");
      }
      if (mod.versions.some((item) => item.version === newVersion.version)) {
        throw new CreatorError("VERSION_EXISTS", `Version ${newVersion.version} exists already.`);
      }
      if (trusted && !newVersion.code) {
        throw new CreatorError("TOTP_REQUIRED", "Type a fresh code from your app.");
      }
      if (trusted && newVersion.code !== MOCK_CODE) {
        throw new CreatorError("INVALID_CODE", "That code is not right. Try the next one.");
      }
      file = null;
      const sent = submission("new_version", modId, mod.title, newVersion.version, "waiting");
      submissions = [sent, ...submissions];
      setTimeout(() => {
        if (sent.state !== "waiting") return;
        if (options.failCheck) {
          sent.checksStatus = "failed";
          sent.checksReasons = ["The file holds a program that players would have to run: setup.exe."];
          sent.state = "rejected";
        } else {
          sent.checksStatus = "passed";
          sent.state = trusted ? "hold" : "queued";
          sent.holdUntil = trusted ? new Date(Date.now() + HOLD_MS).toISOString() : null;
        }
      }, delay * 12);
      return { ...sent };
    },

    async listSubmissions() {
      await needSession();
      await loadMods();
      return submissions.map((item) => ({ ...item }));
    },
    async cancelSubmission(submissionId) {
      await needSession();
      const found = submissions.find((item) => item.id === submissionId);
      if (!found || !STILL_WAITING.has(found.state) || found.state === "pulled") {
        throw new CreatorError("INVALID_STATE", "That can't be taken back any more.");
      }
      found.state = "cancelled";
    },
    async listBuilds() {
      await needSession();
      await loadMods();
      return builds.map((build) => ({ ...build }));
    },

    async listReports(modId) {
      await needSession();
      return [...(await loadMods()).reports.values()]
        .filter((report) => report.modId === modId)
        .map((report) => ({ ...report }));
    },
    async openReport(reportId) {
      await needSession();
      return { ...(await findReport(reportId)) };
    },
    replyReport: (reportId, reply) =>
      changeReport(reportId, (report) => {
        if (report.creatorReply) {
          throw new CreatorError("ALREADY_REPLIED", "You answered this report already.");
        }
        return { creatorReply: reply.trim(), hasCreatorReply: true };
      }),
    setReportStatus: (reportId, change) =>
      changeReport(reportId, () => ({
        status: change.status,
        knownKind: change.status === "known" ? (change.knownKind ?? "accepted") : null,
        fixedInVersion: change.status === "fixed" ? (change.fixedInVersion ?? null) : null,
      })),
    setReportResolution: (reportId, resolution, reason) =>
      changeReport(reportId, () => ({ resolution, resolutionReason: reason?.trim() || null })),
    // A report is a game bug or a suggestion, never both, as on the server.
    setReportGameBug: (reportId, isGameBug) =>
      changeReport(reportId, () => (isGameBug ? { isGameBug, isSuggestion: false } : { isGameBug })),
    setReportSuggestion: (reportId, isSuggestion) =>
      changeReport(reportId, () =>
        isSuggestion ? { isSuggestion, isGameBug: false } : { isSuggestion },
      ),

    admin: {
      openReport: async (reportId) => ({ ...(await findAnyReport(reportId)) }),
      replyReport: (reportId, reply) =>
        changeAnyReport(reportId, { adminReply: reply.trim(), adminReplyAt: "2026-12-20T12:00:00Z" }),
      setReportStatus: (reportId, change) =>
        changeAnyReport(reportId, {
          status: change.status,
          knownKind: change.status === "known" ? (change.knownKind ?? "accepted") : null,
          fixedInVersion: change.status === "fixed" ? (change.fixedInVersion ?? null) : null,
        }),
      setReportResolution: (reportId, resolution, reason) =>
        changeAnyReport(reportId, { resolution, resolutionReason: reason?.trim() || null }),
      setReportGameBug: (reportId, isGameBug) =>
        changeAnyReport(reportId, isGameBug ? { isGameBug, isSuggestion: false } : { isGameBug }),
      setReportSuggestion: (reportId, isSuggestion) =>
        changeAnyReport(
          reportId,
          isSuggestion ? { isSuggestion, isGameBug: false } : { isSuggestion },
        ),
    },

    async openPortal() {},
  };
}
