import { describe, expect, it } from "vitest";
import {
  HUMAN_CHECK_FRAME_HEIGHT,
  HUMAN_CHECK_FRAME_HEIGHT_CLICK,
  HUMAN_CHECK_FRAME_SANDBOX,
  HUMAN_CHECK_LINE,
  HUMAN_CHECK_LOAD_TIMEOUT_MS,
  HUMAN_CHECK_ORIGIN,
  HUMAN_CHECK_SOLVE_TIMEOUT_MS,
  HUMAN_CHECK_TEST_MODE_TOKEN,
  HUMAN_CHECK_TOKEN_MAX,
  HUMAN_CHECK_URL,
  humanCheckFailureText,
  humanCheckFrameHeight,
  humanCheckGate,
  humanCheckReducer,
  humanCheckRefusedNotice,
  humanCheckTimeoutMs,
  initialHumanCheckState,
  isTrustedHumanCheckMessage,
  isUsableToken,
  parseHumanCheckMessage,
  verifiedToken,
  type HumanCheckEvent,
  type HumanCheckState,
} from "./human-check-logic";

const SOURCE = "redline-human-check";

function msg(data: Record<string, unknown>): HumanCheckEvent {
  const message = parseHumanCheckMessage({ source: SOURCE, ...data });
  if (!message) throw new Error("not a message");
  return { kind: "message", message };
}

/** Plays events one after the other and gives every state on the way. */
function play(start: HumanCheckState, events: HumanCheckEvent[]): HumanCheckState[] {
  const states: HumanCheckState[] = [];
  let state = start;
  for (const event of events) {
    state = humanCheckReducer(state, event);
    states.push(state);
  }
  return states;
}

describe("reading a message of the check page", () => {
  it("takes the five types of the page and nothing else", () => {
    expect(parseHumanCheckMessage({ source: SOURCE, type: "ready" })).toEqual({ type: "ready" });
    expect(parseHumanCheckMessage({ source: SOURCE, type: "expired" })).toEqual({ type: "expired" });
    expect(parseHumanCheckMessage({ source: SOURCE, type: "interactive" })).toEqual({
      type: "interactive",
    });
    expect(parseHumanCheckMessage({ source: SOURCE, type: "token", token: "abc.DEF-123_x" })).toEqual({
      type: "token",
      token: "abc.DEF-123_x",
    });
    expect(parseHumanCheckMessage({ source: SOURCE, type: "error", code: "110200" })).toEqual({
      type: "error",
      code: "110200",
    });
    expect(parseHumanCheckMessage({ source: SOURCE, type: "launch-missiles" })).toBeNull();
  });

  it("ignores other sources and other shapes", () => {
    for (const data of [
      null,
      undefined,
      "ready",
      42,
      [],
      { type: "token", token: "abc" },
      { source: "someone-else", type: "token", token: "abc" },
      { source: SOURCE },
      { source: SOURCE, type: 5 },
    ]) {
      expect(parseHumanCheckMessage(data), JSON.stringify(data)).toBeNull();
    }
  });

  it("turns a token that cannot be real into an error, never a token", () => {
    for (const token of [undefined, null, 7, "", "has a space", "line\nbreak", "é", "x".repeat(HUMAN_CHECK_TOKEN_MAX + 1)]) {
      expect(parseHumanCheckMessage({ source: SOURCE, type: "token", token })).toEqual({
        type: "error",
        code: "bad_token",
      });
    }
    expect(isUsableToken("x".repeat(HUMAN_CHECK_TOKEN_MAX))).toBe(true);
  });

  it("keeps an error code short and plain, and calls an odd one unknown", () => {
    expect(parseHumanCheckMessage({ source: SOURCE, type: "error" })).toEqual({
      type: "error",
      code: "unknown",
    });
    expect(
      parseHumanCheckMessage({ source: SOURCE, type: "error", code: "<script>alert(1)</script>" }),
    ).toEqual({ type: "error", code: "unknown" });
  });
});

describe("trusting a message", () => {
  const frame = { name: "the check's window" };
  it("needs the frame's own window and the check's own origin", () => {
    expect(isTrustedHumanCheckMessage({ origin: HUMAN_CHECK_ORIGIN, source: frame }, frame)).toBe(true);
    // Right window, wrong origin (the frame was sent somewhere else).
    for (const origin of [
      "https://evil.example",
      "https://wotwmods.download.evil.example",
      "http://wotwmods.download",
      "https://www.wotwmods.download",
      "https://wotwmods.download:8443",
      "null",
      "",
    ]) {
      expect(isTrustedHumanCheckMessage({ origin, source: frame }, frame), origin).toBe(false);
    }
    // Right origin, wrong window (another frame, or the launcher itself, claims to be the page).
    expect(isTrustedHumanCheckMessage({ origin: HUMAN_CHECK_ORIGIN, source: {} }, frame)).toBe(false);
    expect(isTrustedHumanCheckMessage({ origin: HUMAN_CHECK_ORIGIN, source: null }, frame)).toBe(false);
  });

  it("trusts nothing while there is no frame", () => {
    expect(isTrustedHumanCheckMessage({ origin: HUMAN_CHECK_ORIGIN, source: null }, null)).toBe(false);
    expect(isTrustedHumanCheckMessage({ origin: HUMAN_CHECK_ORIGIN, source: undefined }, undefined)).toBe(false);
  });
});

describe("the state of the check", () => {
  it("starts loading, or failed offline, or passed in test mode", () => {
    expect(initialHumanCheckState(false, true)).toEqual({ kind: "loading" });
    expect(initialHumanCheckState(false, false)).toEqual({ kind: "failed", code: "offline" });
    expect(initialHumanCheckState(true, false)).toEqual({
      kind: "verified",
      token: HUMAN_CHECK_TEST_MODE_TOKEN,
    });
  });

  it("goes from loading to ready to verified", () => {
    const states = play({ kind: "loading" }, [msg({ type: "ready" }), msg({ type: "token", token: "tok1" })]);
    expect(states).toEqual([{ kind: "ready" }, { kind: "verified", token: "tok1" }]);
    expect(verifiedToken(states[1])).toBe("tok1");
    expect(verifiedToken(states[0])).toBeNull();
  });

  it("asks for a click and keeps asking until the token comes", () => {
    const states = play({ kind: "loading" }, [
      msg({ type: "ready" }),
      msg({ type: "interactive" }),
      msg({ type: "interactive" }),
      msg({ type: "token", token: "tok2" }),
    ]);
    expect(states.map((state) => state.kind)).toEqual(["ready", "needsClick", "needsClick", "verified"]);
    expect(humanCheckFrameHeight(states[1])).toBe(HUMAN_CHECK_FRAME_HEIGHT_CLICK);
    expect(humanCheckFrameHeight(states[3])).toBe(HUMAN_CHECK_FRAME_HEIGHT);
    expect(humanCheckFrameHeight({ kind: "loading" })).toBe(HUMAN_CHECK_FRAME_HEIGHT);
  });

  it("takes an expiry, then the page's new token", () => {
    const states = play({ kind: "verified", token: "old" }, [
      msg({ type: "expired" }),
      msg({ type: "ready" }),
      msg({ type: "token", token: "new" }),
    ]);
    expect(states).toEqual([{ kind: "expired" }, { kind: "ready" }, { kind: "verified", token: "new" }]);
  });

  it("fails on an error, and a late token still rescues it", () => {
    const failed = humanCheckReducer({ kind: "ready" }, msg({ type: "error", code: "300030" }));
    expect(failed).toEqual({ kind: "failed", code: "300030" });
    expect(humanCheckReducer(failed, msg({ type: "expired" }))).toBe(failed);
    expect(humanCheckReducer(failed, msg({ type: "token", token: "late" }))).toEqual({
      kind: "verified",
      token: "late",
    });
  });

  it("keeps a good token when an error comes after it", () => {
    const verified: HumanCheckState = { kind: "verified", token: "tok" };
    expect(humanCheckReducer(verified, msg({ type: "error", code: "x" }))).toBe(verified);
    expect(humanCheckReducer(verified, msg({ type: "ready" }))).toBe(verified);
    expect(humanCheckReducer(verified, msg({ type: "interactive" }))).toBe(verified);
  });

  it("resets after a send: a verified check starts again, a failed one stays failed", () => {
    const reset: HumanCheckEvent = { kind: "reset" };
    expect(humanCheckReducer({ kind: "verified", token: "used" }, reset)).toEqual({ kind: "loading" });
    expect(humanCheckReducer({ kind: "expired" }, reset)).toEqual({ kind: "loading" });
    const failed: HumanCheckState = { kind: "failed", code: "offline" };
    expect(humanCheckReducer(failed, reset)).toBe(failed);
    const waiting: HumanCheckState = { kind: "needsClick" };
    expect(humanCheckReducer(waiting, reset)).toBe(waiting);
    // The used token is gone: nothing can send it twice.
    expect(verifiedToken(humanCheckReducer({ kind: "verified", token: "used" }, reset))).toBeNull();
  });

  it("times out only while it is loading or working, never while it waits for a click", () => {
    const timeout: HumanCheckEvent = { kind: "timeout" };
    expect(humanCheckReducer({ kind: "loading" }, timeout)).toEqual({ kind: "failed", code: "timeout" });
    expect(humanCheckReducer({ kind: "ready" }, timeout)).toEqual({ kind: "failed", code: "timeout" });
    for (const state of [
      { kind: "needsClick" },
      { kind: "expired" },
      { kind: "verified", token: "t" },
    ] as HumanCheckState[]) {
      expect(humanCheckReducer(state, timeout)).toBe(state);
    }
    expect(humanCheckTimeoutMs({ kind: "loading" })).toBe(HUMAN_CHECK_LOAD_TIMEOUT_MS);
    expect(humanCheckTimeoutMs({ kind: "ready" })).toBe(HUMAN_CHECK_SOLVE_TIMEOUT_MS);
    expect(humanCheckTimeoutMs({ kind: "needsClick" })).toBeNull();
    expect(humanCheckTimeoutMs({ kind: "verified", token: "t" })).toBeNull();
    expect(humanCheckTimeoutMs({ kind: "failed", code: "timeout" })).toBeNull();
  });

  it("fails when the PC goes offline, but keeps a token already in hand", () => {
    expect(humanCheckReducer({ kind: "loading" }, { kind: "offline" })).toEqual({
      kind: "failed",
      code: "offline",
    });
    const verified: HumanCheckState = { kind: "verified", token: "t" };
    expect(humanCheckReducer(verified, { kind: "offline" })).toBe(verified);
  });

  it("loads again on Retry, and keeps a token and an offline wait when a new frame appears", () => {
    expect(humanCheckReducer({ kind: "failed", code: "timeout" }, { kind: "retry" })).toEqual({
      kind: "loading",
    });
    const verified: HumanCheckState = { kind: "verified", token: "t" };
    expect(humanCheckReducer(verified, { kind: "frameAttached" })).toBe(verified);
    const offline: HumanCheckState = { kind: "failed", code: "offline" };
    expect(humanCheckReducer(offline, { kind: "frameAttached" })).toBe(offline);
    expect(humanCheckReducer({ kind: "failed", code: "timeout" }, { kind: "frameAttached" })).toEqual({
      kind: "loading",
    });
    expect(humanCheckReducer({ kind: "expired" }, { kind: "frameAttached" })).toEqual({ kind: "loading" });
  });
});

describe("whether a form may send", () => {
  it("sends with the token once the check has passed", () => {
    expect(humanCheckGate({ kind: "verified", token: "tok" }, true)).toEqual({ action: "send", token: "tok" });
    expect(humanCheckGate({ kind: "verified", token: "tok" }, false)).toEqual({ action: "send", token: "tok" });
  });

  it("says to finish the quick check while it is loading, working, waiting for a click or expired", () => {
    for (const state of [
      { kind: "loading" },
      { kind: "ready" },
      { kind: "needsClick" },
      { kind: "expired" },
    ] as HumanCheckState[]) {
      for (const allow of [true, false]) {
        const gate = humanCheckGate(state, allow);
        expect(gate.action, state.kind).toBe("blocked");
        if (gate.action === "blocked") {
          expect(gate.title).toBe("Finish the quick check first");
          expect(gate.detail.length).toBeGreaterThan(10);
        }
      }
    }
  });

  it("lets a new report or request go without a token when the check failed, so it can be saved offline", () => {
    expect(humanCheckGate({ kind: "failed", code: "offline" }, true)).toEqual({ action: "send", token: null });
    expect(humanCheckGate({ kind: "failed", code: "timeout" }, true)).toEqual({ action: "send", token: null });
  });

  it("never sends a queued item without a token", () => {
    const gate = humanCheckGate({ kind: "failed", code: "offline" }, false);
    expect(gate.action).toBe("blocked");
  });

  it("words the refusal by whether the check could load", () => {
    expect(humanCheckRefusedNotice({ kind: "loading" }, "draft").detail).toContain("Your draft is still here.");
    expect(humanCheckRefusedNotice({ kind: "failed", code: "offline" }, "message").detail).toContain("Retry");
    expect(humanCheckRefusedNotice({ kind: "failed", code: "offline" }, "message").detail).toContain(
      "Your message is still here.",
    );
  });
});

describe("the words and the frame", () => {
  it("carries the Turnstile disclosure as one plain line", () => {
    expect(HUMAN_CHECK_LINE).toBe(
      "Redline checks you are a person, not a bot. This uses Cloudflare Turnstile.",
    );
  });

  it("says why the check failed in plain words, and that an offline send is saved", () => {
    expect(humanCheckFailureText({ kind: "loading" })).toBe("");
    expect(humanCheckFailureText({ kind: "failed", code: "offline" })).toMatch(/offline/i);
    expect(humanCheckFailureText({ kind: "failed", code: "offline" })).toMatch(/saves it/);
    expect(humanCheckFailureText({ kind: "failed", code: "timeout" })).toMatch(/Retry/);
  });

  it("frames one fixed address, and the sandbox gives no navigation, popups or downloads", () => {
    expect(HUMAN_CHECK_URL).toBe("https://wotwmods.download/verify/");
    expect(HUMAN_CHECK_FRAME_SANDBOX).not.toMatch(/top-navigation|popups|downloads/);
  });
});
