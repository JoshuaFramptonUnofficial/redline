// Pure helpers for report image lightbox navigation and safe clip playback rules,
// kept apart from the UI components so they can be unit-tested directly.

import type { PublicReportAttachment } from "@/bridge/types";

export const UNSANITIZED_CLIP_NOTICE = "Video preview unavailable — save to view.";

/** True only when a clip attachment has been server-reencoded and marked safe for inline playback. */
export function isPlayableSanitizedClip(
  attachment: Pick<PublicReportAttachment, "kind" | "sanitized">,
): boolean {
  return attachment.kind === "clip" && attachment.sanitized === true;
}

/**
 * True only when a clip attachment is sanitized AND advertises a poster thumbnail route.
 * Unsanitized legacy clips never auto-load posters or video bytes.
 */
export function shouldAutoLoadClipPoster(
  attachment: Pick<PublicReportAttachment, "kind" | "sanitized" | "posterUrl">,
): boolean {
  return (
    isPlayableSanitizedClip(attachment) &&
    typeof attachment.posterUrl === "string" &&
    attachment.posterUrl.trim().length > 0
  );
}

/** Keyboard navigation target for the image lightbox, or null for unhandled keys. */
export function lightboxStepIndex(
  key: string,
  current: number,
  total: number,
): number | null {
  if (total <= 1) return null;
  if (key === "ArrowLeft") return (current - 1 + total) % total;
  if (key === "ArrowRight") return (current + 1) % total;
  if (key === "Home") return 0;
  if (key === "End") return total - 1;
  return null;
}

/** Formats the 1-based counter shown in the report image lightbox (for example, `1 / 4`). */
export function formatLightboxCounter(index: number, total: number): string {
  if (total <= 0) return "0 / 0";
  const clamped = Math.max(0, Math.min(index, total - 1));
  return `${clamped + 1} / ${total}`;
}
