import { useCallback, useEffect, useReducer, useRef, useState, type RefCallback } from "react";
import {
  HUMAN_CHECK_ORIGIN,
  LAUNCHER_MESSAGE_SOURCE,
  humanCheckReducer,
  humanCheckTimeoutMs,
  initialHumanCheckState,
  isTrustedHumanCheckMessage,
  parseHumanCheckMessage,
  verifiedToken,
  type HumanCheckState,
} from "./human-check-logic";

/** What a form holds to read the check and to ask for a fresh token. */
export interface HumanCheckHandle {
  state: HumanCheckState;
  /** The token the check holds now, or null. */
  token: string | null;
  /** True where there is no real window (a plain browser): no frame is loaded and the check passes. */
  standIn: boolean;
  /** Changes when the frame is to be loaded afresh. */
  frameKey: number;
  /** Goes on the frame element. */
  frameRef: RefCallback<HTMLIFrameElement>;
  /** Call after every send attempt, win or lose: a token works once. Asks the page for a new one. */
  resetToken: () => void;
  /** Loads the frame again (the Retry button). */
  retry: () => void;
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/**
 * Listens to the check's frame and keeps its state. Only messages that come from the frame's
 * own window on the check's own origin are believed.
 *
 * `standIn` skips everything: no listener, no timer, and the state is "verified" with a test
 * token, so screens work in tests and in a plain browser.
 */
export function useHumanCheck({ standIn = false }: { standIn?: boolean } = {}): HumanCheckHandle {
  const [state, dispatch] = useReducer(
    humanCheckReducer,
    undefined,
    () => initialHumanCheckState(standIn, isOnline()),
  );
  const [frameKey, setFrameKey] = useState(0);
  const frame = useRef<HTMLIFrameElement | null>(null);

  const frameRef = useCallback<RefCallback<HTMLIFrameElement>>((element) => {
    frame.current = element;
    if (element) dispatch({ kind: "frameAttached" });
  }, []);

  useEffect(() => {
    if (standIn) return;
    function onMessage(event: MessageEvent) {
      if (!isTrustedHumanCheckMessage(event, frame.current?.contentWindow)) return;
      const message = parseHumanCheckMessage(event.data);
      if (message) dispatch({ kind: "message", message });
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [standIn]);

  useEffect(() => {
    if (standIn) return;
    const wait = humanCheckTimeoutMs(state);
    if (wait === null) return;
    const timer = window.setTimeout(() => dispatch({ kind: "timeout" }), wait);
    return () => window.clearTimeout(timer);
  }, [standIn, state]);

  const retry = useCallback(() => {
    if (!isOnline()) {
      dispatch({ kind: "offline" });
      return;
    }
    setFrameKey((key) => key + 1);
    dispatch({ kind: "retry" });
  }, []);

  const latest = useRef(state);
  useEffect(() => {
    latest.current = state;
  }, [state]);

  useEffect(() => {
    if (standIn) return;
    const goneOffline = () => dispatch({ kind: "offline" });
    // Back online: a check that failed for lack of a connection tries again by itself. One that
    // is working, or already holds a token, is left alone.
    const cameBack = () => {
      const now = latest.current;
      if (now.kind === "failed" && now.code === "offline") {
        setFrameKey((key) => key + 1);
        dispatch({ kind: "retry" });
      }
    };
    window.addEventListener("offline", goneOffline);
    window.addEventListener("online", cameBack);
    return () => {
      window.removeEventListener("offline", goneOffline);
      window.removeEventListener("online", cameBack);
    };
  }, [standIn]);

  const resetToken = useCallback(() => {
    if (standIn) return;
    dispatch({ kind: "reset" });
    frame.current?.contentWindow?.postMessage(
      { source: LAUNCHER_MESSAGE_SOURCE, type: "reset" },
      HUMAN_CHECK_ORIGIN,
    );
  }, [standIn]);

  return { state, token: verifiedToken(state), standIn, frameKey, frameRef, resetToken, retry };
}
