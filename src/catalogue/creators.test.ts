import { describe, expect, it } from "vitest";
import { creatorLine, creatorNames } from "./creators";

describe("creators of a listing", () => {
  it("names one, two and more", () => {
    expect(creatorLine({ creator: "A", coOwners: [] })).toBe("A");
    expect(creatorLine({ creator: "A", coOwners: ["B"] })).toBe("A & B");
    expect(creatorLine({ creator: "A", coOwners: ["B", "C"] })).toBe("A, B & C");
  });

  it("names nobody twice", () => {
    expect(creatorNames({ creator: "A", coOwners: ["A", "B"] })).toEqual(["A", "B"]);
  });
});
