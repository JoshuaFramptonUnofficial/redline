import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The kit's own `cn` merges classes so that a later one replaces an earlier one of the same
// kind. It does not know the look file's text sizes (text-body, text-section and the rest),
// so it took them for text colours and dropped one whenever a text colour stood beside it.
const merge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["page-title", "section", "name", "body", "small", "label"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return merge(clsx(inputs));
}
