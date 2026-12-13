import { describe, expect, it } from "vitest";
import { cn } from "./utils";

// A class merge that quietly dropped a text size would make a part render at the wrong size
// with nothing failing anywhere, so the rule is checked here.
describe("cn", () => {
  it("keeps a text size of the look file beside a text colour", () => {
    expect(cn("text-label text-on-red")).toBe("text-label text-on-red");
    expect(cn("text-small", "text-second")).toBe("text-small text-second");
    expect(cn("headline text-section text-text")).toBe("headline text-section text-text");
  });

  it("lets a later class replace an earlier one of the same kind", () => {
    expect(cn("bg-card bg-raised")).toBe("bg-raised");
    expect(cn("text-small text-body")).toBe("text-body");
    expect(cn("p-4 p-6")).toBe("p-6");
  });

  it("keeps the look file's variables and utilities as they are", () => {
    expect(cn("glass h-(--bar-height) duration-(--time-state)")).toBe(
      "glass h-(--bar-height) duration-(--time-state)",
    );
  });
});
