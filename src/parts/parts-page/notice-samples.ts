import type { StatusLevel } from "@/catalogue/types";

// Sample notices for the parts page: one short enough to stand still in the pill, and two
// long enough to show how it scrolls (docs/DESIGN-LANGUAGE.md 4.2). Generic on purpose.
export const NOTICE_SAMPLES: Record<StatusLevel, string> = {
  info: "The mods list refreshes every hour.",
  warning: "Downloads are slower than usual while the file store is checked.",
  critical:
    "Mods are not switching on in the game. Do not install anything until this message is gone.",
};
