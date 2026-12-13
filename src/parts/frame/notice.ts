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
