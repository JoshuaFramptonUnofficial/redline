import { APPROVED_IMAGE_ORIGIN, isApprovedImageUrl } from "./catalogue-logic";

// Served directly by Vite's dev server under `'self'` in `npm run dev` / `npm run tauri dev`.
// Using plain dev paths (instead of static imports or `import.meta.glob`) guarantees release
// builds never bundle the dev JPEGs (docs/PLAN-04-BROWSE-AND-MOD-PAGE.md, D1).
const DEV_PICTURES: Record<string, string> = import.meta.env.DEV
  ? {
      [`${APPROVED_IMAGE_ORIGIN}/pics/legacy05.module3-active-26369083/1.webp`]:
        "/src/screens/browse/dev-pictures/05-revive-11.jpg",
      [`${APPROVED_IMAGE_ORIGIN}/pics/legacy05.module3-active-26369083/2.webp`]:
        "/src/screens/browse/dev-pictures/05-revive-12.jpg",
      [`${APPROVED_IMAGE_ORIGIN}/pics/legacy05.module3-active-26369083/3.webp`]:
        "/src/screens/browse/dev-pictures/05-revive-13.jpg",
      [`${APPROVED_IMAGE_ORIGIN}/pics/legacy05.module3-active-26369083/4.webp`]:
        "/src/screens/browse/dev-pictures/05-revive-14.jpg",
    }
  : {};

/**
 * Resolves a catalogue screenshot URL to a local dev picture when running in DEV,
 * otherwise allows only HTTPS URLs from the approved catalogue host.
 */
export function resolvePictureUrl(url: string | undefined): string {
  if (!url) return "";
  if (import.meta.env.DEV && url in DEV_PICTURES) {
    return DEV_PICTURES[url];
  }
  if (!isApprovedImageUrl(url)) return "";
  if (
    import.meta.env.DEV &&
    typeof window !== "undefined" &&
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1")
  ) {
    const prefix = `${APPROVED_IMAGE_ORIGIN}/`;
    if (url.startsWith(prefix)) {
      return `/dev-files/${url.slice(prefix.length)}`;
    }
  }
  return url;
}

/** Resolves an array of screenshot URLs, dropping any unapproved or empty entries. */
export function resolvePictureUrls(urls: readonly string[]): string[] {
  return urls
    .map((url) => resolvePictureUrl(url))
    .filter((resolved) => resolved.length > 0);
}
