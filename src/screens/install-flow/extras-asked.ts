const KEY = "redline.extrasAsked";

/** The listings the player was already asked about: "runs better with OpenRH" is asked once. */
export function loadExtrasAsked(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(KEY) ?? "[]");
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveExtrasAsked(asked: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify([...asked]));
  } catch {
    // Without storage the question comes again after a restart.
  }
}

/** The same set when the listing is in it already, so nothing renders again. */
export function extrasAsked(asked: ReadonlySet<string>, listingId: string): ReadonlySet<string> {
  return asked.has(listingId) ? asked : new Set(asked).add(listingId);
}
