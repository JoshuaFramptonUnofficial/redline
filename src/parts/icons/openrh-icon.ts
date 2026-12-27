import { createLucideIcon } from "lucide-react";

/** OpenRH: the sun on the horizon (Red Horizon) between code brackets. Drawn on Lucide's grid. */
export const OpenRhIcon = createLucideIcon("openrh", [
  ["path", { d: "M6 7l-4 5 4 5", key: "left" }],
  ["path", { d: "M18 7l4 5-4 5", key: "right" }],
  ["path", { d: "M8.5 14.5h7", key: "horizon" }],
  ["path", { d: "M9.5 14.5v-1a2.5 2.5 0 0 1 5 0v1", key: "sun" }],
]);
