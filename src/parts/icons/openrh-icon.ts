import { createLucideIcon } from "lucide-react";

/** OpenRH: the sun on the horizon (Red Horizon) between code brackets. Drawn on Lucide's grid. */
export const OpenRhIcon = createLucideIcon("openrh", [
  ["path", { d: "M5 7 1 12l4 5", key: "left" }],
  ["path", { d: "m19 7 4 5-4 5", key: "right" }],
  ["path", { d: "M8 15.5h8", key: "horizon" }],
  ["path", { d: "M8 15.5V12a4 4 0 0 1 8 0v3.5", key: "sun" }],
]);
