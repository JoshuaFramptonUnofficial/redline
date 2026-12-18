// The rules of the "quick check" (Cloudflare Turnstile), kept apart from the picture so they
// can be tested without a screen. The check is a page of our own, https://wotwmods.download/verify/,
// shown in a small frame; it tells the launcher what is happening with postMessage and the
// launcher only ever answers with one request: "give me a fresh token". Nothing here loads
// anything. A token works once and lives about five minutes, so a form asks for a fresh one
// after every send attempt.

/** The only origin the launcher frames for the check, and the only one it believes. */
export const HUMAN_CHECK_ORIGIN = "https://wotwmods.download";
/** The one frame address the launcher uses for the check. */
export const HUMAN_CHECK_URL = `${HUMAN_CHECK_ORIGIN}/verify/`;

/** The `source` the check page puts on every message, and the one the launcher puts on its own. */
export const HUMAN_CHECK_SOURCE = "redline-human-check";
export const LAUNCHER_MESSAGE_SOURCE = "redline-launcher";

/** The longest token Redline accepts (Rust refuses a longer one as well). */
export const HUMAN_CHECK_TOKEN_MAX = 2048;

/** The frame is this big; it grows when the widget needs a click so the click is never hidden. */
export const HUMAN_CHECK_FRAME_WIDTH = 300;
export const HUMAN_CHECK_FRAME_HEIGHT = 65;
export const HUMAN_CHECK_FRAME_HEIGHT_CLICK = 80;

/**
 * Frame attributes. The page needs its scripts and its own origin (so that the launcher can tell
 * who sent a message); it gets no top navigation, no popups and no downloads.
 */
export const HUMAN_CHECK_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms";
export const HUMAN_CHECK_FRAME_REFERRER_POLICY = "strict-origin-when-cross-origin";

/** How long a frame may stay silent before the check is called failed. */
export const HUMAN_CHECK_LOAD_TIMEOUT_MS = 20_000;
/** How long the widget may work (it needs no click) before the check is called failed. */
export const HUMAN_CHECK_SOLVE_TIMEOUT_MS = 60_000;

/** The stand-in's token in test mode (a plain browser with no real window): never a real one. */
export const HUMAN_CHECK_TEST_MODE_TOKEN = "test-mode";

export type HumanCheckState =
  /** The frame is loading, or a fresh token was asked for. */
  | { kind: "loading" }
  /** The page is up and the widget is working by itself. */
  | { kind: "ready" }
  /** The widget needs a click: the frame must stay visible. */
  | { kind: "needsClick" }
  | { kind: "verified"; token: string }
  /** The token ran out; the page is fetching a new one. */
  | { kind: "expired" }
  /** The frame never loaded, the page said "error", or the PC is offline. */
  | { kind: "failed"; code: string };

/** What the check page can say (its `type`), after it has been checked. */
export type HumanCheckMessage =
  | { type: "ready" | "expired" | "interactive" }
  | { type: "token"; token: string }
  | { type: "error"; code: string };

export type HumanCheckEvent =
  | { kind: "message"; message: HumanCheckMessage }
  /** A form used the token and asked for a new one. */
  | { kind: "reset" }
  /** The player pressed Retry (a new frame is loading). */
  | { kind: "retry" }
  /** A new frame was put on screen. */
  | { kind: "frameAttached" }
  | { kind: "timeout" }
  | { kind: "offline" };

export const HUMAN_CHECK_LOADING: HumanCheckState = { kind: "loading" };

/** The state a form starts in: the stand-in is always passed, an offline PC has already failed. */
export function initialHumanCheckState(standIn: boolean, online: boolean): HumanCheckState {
  if (standIn) return { kind: "verified", token: HUMAN_CHECK_TEST_MODE_TOKEN };
  return online ? HUMAN_CHECK_LOADING : { kind: "failed", code: "offline" };
}

/** A token is plain visible ASCII (Turnstile's are letters, digits, `_`, `-` and `.`), 1 to 2048 long. */
export function isUsableToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= HUMAN_CHECK_TOKEN_MAX &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

function cleanCode(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : "unknown";
}

/**
 * Reads what a window sent. Anything that is not a message of the check page (another `source`,
 * another shape, an unknown `type`) gives null and is ignored. A token that cannot be a real one
 * is an error, never a token.
 */
export function parseHumanCheckMessage(data: unknown): HumanCheckMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.source !== HUMAN_CHECK_SOURCE) return null;
  switch (record.type) {
    case "ready":
    case "expired":
    case "interactive":
      return { type: record.type };
    case "token":
      return isUsableToken(record.token)
        ? { type: "token", token: record.token }
        : { type: "error", code: "bad_token" };
    case "error":
      return { type: "error", code: cleanCode(record.code) };
    default:
      return null;
  }
}

/**
 * True only for a message from the check's own frame: the sender is that frame's window and
 * the page is on the check's origin. Both are needed; either alone can be forged.
 */
export function isTrustedHumanCheckMessage(
  event: { origin: string; source: unknown },
  frameWindow: unknown,
): boolean {
  return (
    event.origin === HUMAN_CHECK_ORIGIN &&
    frameWindow !== null &&
    frameWindow !== undefined &&
    event.source === frameWindow
  );
}

/** What a message does to the state. The same object comes back when nothing changes. */
function applyMessage(state: HumanCheckState, message: HumanCheckMessage): HumanCheckState {
  switch (message.type) {
    case "token":
      return { kind: "verified", token: message.token };
    case "ready":
      return state.kind === "loading" || state.kind === "expired" || state.kind === "failed"
        ? { kind: "ready" }
        : state;
    case "interactive":
      return state.kind === "verified" || state.kind === "needsClick" ? state : { kind: "needsClick" };
    case "expired":
      // A failure is not made better by news of an expiry.
      return state.kind === "failed" || state.kind === "expired" ? state : { kind: "expired" };
    case "error":
      // A token already in hand is still good for its few minutes.
      return state.kind === "verified" ? state : { kind: "failed", code: message.code };
  }
}

export function humanCheckReducer(state: HumanCheckState, event: HumanCheckEvent): HumanCheckState {
  switch (event.kind) {
    case "message":
      return applyMessage(state, event.message);
    case "reset":
      // A failed check stays failed (Retry is its way out); one that waits for a click keeps waiting.
      return state.kind === "failed" || state.kind === "needsClick" || state.kind === "loading"
        ? state
        : HUMAN_CHECK_LOADING;
    case "retry":
      return state.kind === "loading" ? state : HUMAN_CHECK_LOADING;
    case "frameAttached":
      // A new frame has nothing to say yet; a token already in hand is kept, and an offline PC
      // stays failed until it is back.
      return state.kind === "verified" ||
        state.kind === "loading" ||
        (state.kind === "failed" && state.code === "offline")
        ? state
        : HUMAN_CHECK_LOADING;
    case "timeout":
      return state.kind === "loading" || state.kind === "ready"
        ? { kind: "failed", code: "timeout" }
        : state;
    case "offline":
      return state.kind === "verified" || (state.kind === "failed" && state.code === "offline")
        ? state
        : { kind: "failed", code: "offline" };
  }
}

/** The token a form may send now, or null. */
export function verifiedToken(state: HumanCheckState): string | null {
  return state.kind === "verified" ? state.token : null;
}

/** How long to wait in this state before calling it failed; null when waiting is fine. */
export function humanCheckTimeoutMs(state: HumanCheckState): number | null {
  if (state.kind === "loading") return HUMAN_CHECK_LOAD_TIMEOUT_MS;
  if (state.kind === "ready") return HUMAN_CHECK_SOLVE_TIMEOUT_MS;
  return null;
}

/** The frame's height: taller while the widget wants a click. */
export function humanCheckFrameHeight(state: HumanCheckState): number {
  return state.kind === "needsClick" ? HUMAN_CHECK_FRAME_HEIGHT_CLICK : HUMAN_CHECK_FRAME_HEIGHT;
}

/** The line under the frame. It carries the Turnstile disclosure and nothing else. */
export const HUMAN_CHECK_LINE =
  "Redline checks you are a person, not a bot. This uses Cloudflare Turnstile.";

/** The plain message shown with Retry when the check failed. */
export function humanCheckFailureText(state: HumanCheckState): string {
  if (state.kind !== "failed") return "";
  if (state.code === "offline") {
    return "You are offline, so the check cannot load. You can still send: Redline saves it and sends it when you are back online.";
  }
  return "The check could not load. This can happen offline or when something blocks it. Press Retry. If the server cannot be reached, you can still send and Redline will save it.";
}

/** What a form does when the player presses send. */
export type HumanCheckGate =
  | { action: "send"; token: string | null }
  | { action: "blocked"; title: string; detail: string };

export const HUMAN_CHECK_BLOCKED_TITLE = "Finish the quick check first";

/**
 * Whether a form may send, and with which token.
 *
 * - A verified check sends with its token.
 * - A check that has failed (offline, blocked, never loaded) sends with none when
 *   `allowWithoutToken` is set: a new report or request then still reaches the server if the
 *   server asks for nothing, or is saved to send later if the server cannot be reached. A server
 *   that does ask for the check answers "turnstileRequired" and the form says so.
 * - Anything else waits for the check, with an amber notice and no greyed button.
 */
export function humanCheckGate(state: HumanCheckState, allowWithoutToken: boolean): HumanCheckGate {
  if (state.kind === "verified") return { action: "send", token: state.token };
  if (state.kind === "failed") {
    if (allowWithoutToken) return { action: "send", token: null };
    return {
      action: "blocked",
      title: HUMAN_CHECK_BLOCKED_TITLE,
      detail: "The check could not load. Press Retry in the box above, then try again.",
    };
  }
  if (state.kind === "needsClick") {
    return {
      action: "blocked",
      title: HUMAN_CHECK_BLOCKED_TITLE,
      detail: "Click the box in the quick check, then send again.",
    };
  }
  return {
    action: "blocked",
    title: HUMAN_CHECK_BLOCKED_TITLE,
    detail: "The quick check is still running. It usually takes a few seconds. Send again when it is done.",
  };
}

/** The notice after the server answered "turnstileRequired" (the check did not pass). */
export function humanCheckRefusedNotice(
  state: HumanCheckState,
  draftWord: "draft" | "message",
): { title: string; detail: string } {
  const still = `Your ${draftWord} is still here.`;
  if (state.kind === "failed") {
    return {
      title: "The quick check did not pass",
      detail: `The server wants the quick check and it could not load. Press Retry in the box, then send again. ${still}`,
    };
  }
  return {
    title: "The quick check did not pass",
    detail: `Wait for the quick check to finish again, then send again. ${still}`,
  };
}
