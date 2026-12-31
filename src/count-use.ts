/**
 * Anonymous counts of which parts of Redline are used. Rust sends a feature's name at most once a
 * day, with nothing that tells one PC from another, and nothing at all when "Usage counts" is off
 * in Settings. The server knows the same names (`metrics-features.ts`).
 */
export type Feature =
  | "play"
  | "play_kept"
  | "versions_plus"
  | "version_kept"
  | "version_added"
  | "has_kept_version"
  | "install"
  | "update"
  | "remove"
  | "with_openrh"
  | "without_openrh"
  | "loadout"
  | "check_files"
  | "auto_update_on"
  | "openrh_page"
  | "openrh_setting"
  | "has_openrh"
  | "browse_page"
  | "my_mods_page"
  | "reports_page"
  | "settings"
  | "search"
  | "copy_link"
  | "report"
  | "signed_in";

let send: (feature: Feature) => void = () => {};

/** The shell says once where counts go; without it (tests) they go nowhere. */
export function sendCountsTo(target: (feature: Feature) => void): void {
  send = target;
}

export function countUse(feature: Feature): void {
  send(feature);
}
