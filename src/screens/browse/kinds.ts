import type { ListingKind } from "@/catalogue/types";
import type { ChipOption } from "@/parts/controls";

/** Every kind the game knows, plus Tool (DESIGN-LANGUAGE.md §5.3). */
export const MOD_KINDS: ChipOption[] = [
  { id: "creature", label: "Creature" },
  { id: "tripod_skin", label: "Tripod skin" },
  { id: "probe", label: "Probe" },
  { id: "vehicle", label: "Vehicle" },
  { id: "map", label: "Map" },
  { id: "item", label: "Item" },
  { id: "script", label: "Script" },
  { id: "weapon", label: "Weapon" },
  { id: "sound_pack", label: "Sound pack" },
  { id: "civilian_skin", label: "Civilian skin" },
  { id: "character_skin", label: "Character skin" },
  { id: "alien_skin", label: "Alien skin" },
  { id: "alien", label: "Alien" },
  { id: "translation", label: "Translation" },
  { id: "ui_theme", label: "UI theme" },
  { id: "rules_preset", label: "Rules preset" },
  { id: "tool", label: "Tool" },
  { id: "overlay", label: "Overlay" },
];

const KIND_LABELS = new Map<string, string>(
  MOD_KINDS.map((option) => [option.id, option.label]),
);

/** The id in MOD_KINDS for a category: some mods are listed as "ui-theme", others as "ui_theme". */
export function kindId(category: string): string {
  return category.trim().toLowerCase().replace(/-/g, "_");
}

/** Human label for a listing's category/kind, with a title-cased fallback for future categories. */
export function kindLabel(category: string, kind: ListingKind): string {
  if (kind === "tool") return "Tool";
  if (kind === "overlay") return "Overlay";

  const known = KIND_LABELS.get(kindId(category));
  if (known) return known;

  const trimmed = category.trim();
  if (!trimmed) {
    return kind === "pack" ? "Pack" : "Mod";
  }

  return trimmed
    .split(/[_-\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}
