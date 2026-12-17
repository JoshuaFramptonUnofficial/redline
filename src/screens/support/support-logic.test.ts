import { describe, expect, it } from "vitest";
import {
  SUPPORT_CONTACT_MAX,
  SUPPORT_DESCRIPTION_MAX,
  SUPPORT_MANUAL_REPLY_NOTE,
  SUPPORT_TOPICS,
  hasSupportFormErrors,
  hasUnsavedSupportText,
  isSupportTopic,
  supportTopicLabel,
  validateSupportForm,
} from "./support-logic";

describe("support topics & note", () => {
  it("lists all five F15 topics with readable labels", () => {
    expect(SUPPORT_TOPICS.map((t) => t.id)).toEqual([
      "install",
      "download",
      "vpn_block",
      "appeal",
      "other",
    ]);
    expect(supportTopicLabel("vpn_block")).toBe("VPN block");
    expect(supportTopicLabel("install")).toBe("Install problem");
    expect(supportTopicLabel("download")).toBe("Download problem");
    expect(supportTopicLabel("appeal")).toBe("Appeal");
    expect(supportTopicLabel("other")).toBe("Other");
  });

  it("validates support topic IDs", () => {
    expect(isSupportTopic("install")).toBe(true);
    expect(isSupportTopic("vpn_block")).toBe(true);
    expect(isSupportTopic("billing")).toBe(false);
  });

  it("states clearly that replies are sent by hand with no automated email", () => {
    expect(SUPPORT_MANUAL_REPLY_NOTE).toBe(
      "Replies are sent by hand. Redline sends no automated email.",
    );
  });
});

describe("validateSupportForm", () => {
  it("accepts a valid request with or without contact", () => {
    const withContact = validateSupportForm({
      topic: "download",
      description: "Download stops at 40 percent when fetching Project 05 Revive.",
      contact: "player#1234",
    });
    expect(hasSupportFormErrors(withContact)).toBe(false);

    const withoutContact = validateSupportForm({
      topic: "vpn_block",
      description: "My ISP address is blocked when downloading from the catalogue.",
      contact: "   ",
    });
    expect(hasSupportFormErrors(withoutContact)).toBe(false);
  });

  it("rejects missing topic and too-short description", () => {
    const errors = validateSupportForm({
      topic: null,
      description: "  short  ",
      contact: "",
    });
    expect(hasSupportFormErrors(errors)).toBe(true);
    expect(errors.topic).toBeDefined();
    expect(errors.description).toBeDefined();
    expect(errors.contact).toBeUndefined();
  });

  it("rejects overly long description and contact", () => {
    const errors = validateSupportForm({
      topic: "other",
      description: "a".repeat(SUPPORT_DESCRIPTION_MAX + 1),
      contact: "c".repeat(SUPPORT_CONTACT_MAX + 1),
    });
    expect(hasSupportFormErrors(errors)).toBe(true);
    expect(errors.topic).toBeUndefined();
    expect(errors.description).toBeDefined();
    expect(errors.contact).toBeDefined();
  });
});

describe("hasUnsavedSupportText", () => {
  it("is true only when something was typed", () => {
    expect(hasUnsavedSupportText({ description: "", contact: "" })).toBe(false);
    expect(hasUnsavedSupportText({ description: "  ", contact: "\n" })).toBe(false);
    expect(hasUnsavedSupportText({ description: "Help", contact: "" })).toBe(true);
    expect(hasUnsavedSupportText({ description: "", contact: "me@example.org" })).toBe(true);
  });
});
