import { useCallback, useRef, useState } from "react";

/**
 * Asks before something unsaved is lost. `guard` does the thing at once when nothing is unsaved,
 * and otherwise keeps it until the creator answers.
 */
export function useLeaveGuard(unsaved: boolean, onLeave: () => void) {
  const [asked, setAsked] = useState<(() => void) | null>(null);
  const latest = useRef({ unsaved, onLeave });
  latest.current = { unsaved, onLeave };

  const guard = useCallback((action: () => void) => {
    if (latest.current.unsaved) {
      setAsked(() => action);
      return;
    }
    latest.current.onLeave();
    action();
  }, []);

  return {
    guard,
    open: asked !== null,
    stay: () => setAsked(null),
    leave: () => {
      setAsked(null);
      latest.current.onLeave();
      asked?.();
    },
  };
}
