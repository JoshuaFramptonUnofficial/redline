import type { SupportTopic } from "@/bridge/types";

export const SUPPORT_DESCRIPTION_MIN = 10;
export const SUPPORT_DESCRIPTION_MAX = 5000;
export const SUPPORT_CONTACT_MAX = 200;

export const SUPPORT_MANUAL_REPLY_NOTE =
  "Replies are sent by hand. Redline sends no automated email.";

export interface SupportTopicOption {
  id: SupportTopic;
  label: string;
}

export const SUPPORT_TOPICS: SupportTopicOption[] = [
  { id: "install", label: "Install problem" },
  { id: "download", label: "Download problem" },
  { id: "vpn_block", label: "VPN block" },
  { id: "appeal", label: "Appeal" },
  { id: "other", label: "Other" },
];

export interface SupportFormDraft {
  topic: SupportTopic | null;
  description: string;
  contact: string;
}

export interface SupportFormErrors {
  topic?: string;
  description?: string;
  contact?: string;
}

export function isSupportTopic(value: string): value is SupportTopic {
  return (
    value === "install" ||
    value === "download" ||
    value === "vpn_block" ||
    value === "appeal" ||
    value === "other"
  );
}

export function supportTopicLabel(topic: SupportTopic): string {
  return SUPPORT_TOPICS.find((item) => item.id === topic)?.label ?? "Other";
}

export function validateSupportForm(draft: SupportFormDraft): SupportFormErrors {
  const errors: SupportFormErrors = {};

  if (!draft.topic || !isSupportTopic(draft.topic)) {
    errors.topic = "Choose a topic.";
  }

  const description = draft.description.trim();
  if (description.length < SUPPORT_DESCRIPTION_MIN) {
    errors.description = `Description must be at least ${SUPPORT_DESCRIPTION_MIN} characters.`;
  } else if (description.length > SUPPORT_DESCRIPTION_MAX) {
    errors.description = `Description must be ${SUPPORT_DESCRIPTION_MAX} characters or fewer.`;
  }

  const contact = draft.contact.trim();
  if (contact.length > SUPPORT_CONTACT_MAX) {
    errors.contact = `Contact must be ${SUPPORT_CONTACT_MAX} characters or fewer.`;
  }

  return errors;
}

export function hasSupportFormErrors(errors: SupportFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** True when the support form holds anything the player typed, so leaving would lose it. */
export function hasUnsavedSupportText(fields: { description: string; contact: string }): boolean {
  return fields.description.trim() !== "" || fields.contact.trim() !== "";
}
