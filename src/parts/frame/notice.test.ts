import { describe, expect, it } from "vitest";
import type { StatusMessage } from "@/catalogue/types";
import { mostSevereNotice } from "./notice";

const NOW = new Date("2026-12-13T12:00:00Z");

describe("mostSevereNotice", () => {
  it("returns null when there are no notices", () => {
    expect(mostSevereNotice([], NOW)).toBeNull();
  });

  it("ranks critical above warning above info", () => {
    const info: StatusMessage = { level: "info", message: "Info notice", until: null };
    const warning: StatusMessage = { level: "warning", message: "Warning notice", until: null };
    const critical: StatusMessage = { level: "critical", message: "Critical notice", until: null };

    expect(mostSevereNotice([info, warning, critical], NOW)).toBe(critical);
    expect(mostSevereNotice([info, warning], NOW)).toBe(warning);
    expect(mostSevereNotice([info], NOW)).toBe(info);
  });

  it("keeps the first notice when levels tie", () => {
    const first = { level: "warning" as const, message: "First warning" };
    const second = { level: "warning" as const, message: "Second warning" };

    expect(mostSevereNotice([first, second], NOW)).toBe(first);
  });

  it("skips expired notices and keeps active or open-ended ones", () => {
    const expired: StatusMessage = {
      level: "critical",
      message: "Past outage",
      until: "2026-12-13T11:59:59Z",
    };
    const atBoundary: StatusMessage = {
      level: "critical",
      message: "Ends right now",
      until: "2026-12-13T12:00:00Z",
    };
    const future: StatusMessage = {
      level: "warning",
      message: "Scheduled maintenance",
      until: "2026-12-13T14:00:00Z",
    };

    expect(mostSevereNotice([expired, atBoundary, future], NOW)).toBe(future);
    expect(mostSevereNotice([expired, atBoundary], NOW)).toBeNull();
  });

  it("keeps a notice whose `until` cannot be parsed rather than hiding it", () => {
    const malformed = { level: "critical" as const, message: "Keep visible", until: "not-a-date" };
    expect(mostSevereNotice([malformed], NOW)).toBe(malformed);
  });

  it("ignores blank messages", () => {
    const blank = { level: "critical" as const, message: "   " };
    const active = { level: "info" as const, message: "Server online" };

    expect(mostSevereNotice([blank, active], NOW)).toBe(active);
    expect(mostSevereNotice([blank], NOW)).toBeNull();
  });
});
