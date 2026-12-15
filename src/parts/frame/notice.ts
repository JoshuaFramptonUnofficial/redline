import type { StatusLevel } from "@/catalogue/types";

export interface Notice {
  level: StatusLevel;
  message: string;
  until?: string | null;
}

const SEVERITY: Record<StatusLevel, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

/**
 * Picks the most severe active notice for the title bar pill (PLAN-02 D14).
 * Ignores blank messages and notices whose `until` time has passed.
 * Keeps the first notice when several share the highest level.
 */
export function mostSevereNotice<T extends Notice>(
  notices: readonly T[],
  now: Date = new Date(),
): T | null {
  const nowMs = now.getTime();
  let chosen: T | null = null;

  for (const notice of notices) {
    if (notice.message.trim().length === 0) continue;
    if (isExpired(notice.until, nowMs)) continue;
    if (chosen === null || SEVERITY[notice.level] > SEVERITY[chosen.level]) {
      chosen = notice;
    }
  }

  return chosen;
}

function isExpired(until: string | null | undefined, nowMs: number): boolean {
  if (!until) return false;
  const endMs = Date.parse(until);
  if (Number.isNaN(endMs)) return false;
  return endMs <= nowMs;
}

/** One entry in the title bar's list: a signed catalogue notice or a local launcher one. */
export interface FrameNotice extends Notice {
  /** Stable key; a dismissed id stays hidden for the session. */
  id: string;
  /** Local launcher notices can carry one action, such as Clean cache or Restart to update. */
  action?: { label: string; onClick: () => void };
  /** True lets the player hide the notice for this session (info notices only by default). */
  dismissible?: boolean;
}

/**
 * Every active notice, most severe first and in the given order within a level. Drops blank
 * messages, expired notices and the ids the player dismissed.
 */
export function activeNotices<T extends FrameNotice>(
  notices: readonly T[],
  dismissed: ReadonlySet<string> = new Set(),
  now: Date = new Date(),
): T[] {
  const nowMs = now.getTime();
  return notices
    .filter(
      (notice) =>
        notice.message.trim().length > 0 &&
        !isExpired(notice.until, nowMs) &&
        !dismissed.has(notice.id),
    )
    .map((notice, index) => ({ notice, index }))
    .sort(
      (a, b) =>
        SEVERITY[b.notice.level] - SEVERITY[a.notice.level] || a.index - b.index,
    )
    .map(({ notice }) => notice);
}
