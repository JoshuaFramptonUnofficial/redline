import { useEffect, useState, type FormEvent } from "react";
import {
  Check,
  ChevronLeft,
  CloudOff,
  Send,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  QueuedSupportRequest,
  SendQueuedResult,
  SubmitSupportInput,
  SubmitSupportResult,
  SupportTopic,
} from "@/bridge/types";
import {
  HumanCheck,
  SectionTitle,
  VerifyAndSend,
  humanCheckGate,
  humanCheckRefusedNotice,
  useHumanCheck,
} from "@/parts/blocks";
import {
  Button,
  Field,
  IconButton,
  Select,
  TextArea,
  TextField,
} from "@/parts/controls";
import { formatRetryAfter, formatShortDate } from "@/screens/reports/reports-logic";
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
  type SupportFormErrors,
} from "./support-logic";

export interface SupportFormPageProps {
  queuedRequests: QueuedSupportRequest[];
  flushingOutbox: boolean;
  onBack: () => void;
  /** Tells the app whether the form holds typed text, so a link never discards it. */
  onDirtyChange?: (dirty: boolean) => void;
  onSubmit: (input: SubmitSupportInput) => Promise<SubmitSupportResult>;
  onFlushOutbox: () => Promise<void>;
  onCancelQueued: (queueId: string) => Promise<void>;
  /** Sends one queued request with a fresh quick-check token ("Verify and send"). */
  onSendQueued: (queueId: string, turnstileToken: string) => Promise<SendQueuedResult>;
  /** True where there is no real window (a plain browser): the quick check passes without a frame. */
  humanCheckStandIn?: boolean;
}

type SupportNotice = {
  title: string;
  detail: string;
};

type CompletedSupport = {
  outcome: "submitted" | "queued";
  id: string;
  topicLabel: string;
};

export function SupportFormPage({
  queuedRequests,
  flushingOutbox,
  onBack,
  onDirtyChange,
  onSubmit,
  onFlushOutbox,
  onCancelQueued,
  onSendQueued,
  humanCheckStandIn = false,
}: SupportFormPageProps) {
  const humanCheck = useHumanCheck({ standIn: humanCheckStandIn });
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [topic, setTopic] = useState<SupportTopic | null>(null);
  const [description, setDescription] = useState("");
  const [contact, setContact] = useState("");
  const [errors, setErrors] = useState<SupportFormErrors>({});

  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<SupportNotice | null>(null);
  const [completed, setCompleted] = useState<CompletedSupport | null>(null);

  // A sent request leaves nothing to lose.
  const dirty = completed === null && hasUnsavedSupportText({ description, contact });
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;

      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
        if (
          target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
        ) {
          return;
        }
      }

      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }

      event.preventDefault();
      onBack();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onBack]);

  function handleResetForAnother() {
    setTopic(null);
    setDescription("");
    setContact("");
    setErrors({});
    setNotice(null);
    setCompleted(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;

    const validationErrors = validateSupportForm({
      topic,
      description,
      contact,
    });

    if (hasSupportFormErrors(validationErrors)) {
      setErrors(validationErrors);
      const messages = Object.values(validationErrors).filter(
        (msg): msg is string => typeof msg === "string" && msg.length > 0,
      );
      setNotice({
        title: "Check the required fields",
        detail: messages.join(" "),
      });
      const firstId = validationErrors.description
        ? "support-description"
        : validationErrors.contact
          ? "support-contact"
          : null;
      if (firstId && typeof document !== "undefined") {
        const el = document.getElementById(firstId);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          el.focus();
        }
      }
      return;
    }

    if (!topic) return;

    // The quick check: no token yet means wait (an amber notice, the button stays pressable). A
    // check that could not load sends without one, so a request can still be saved for later when
    // the server cannot be reached; a server that does want the check says so below.
    const gate = humanCheckGate(humanCheck.state, true);
    if (gate.action === "blocked") {
      setNotice({ title: gate.title, detail: gate.detail });
      return;
    }

    setErrors({});
    setNotice(null);
    setSubmitting(true);

    const trimmedContact = contact.trim();

    try {
      const result = await onSubmit({
        topic,
        description: description.trim(),
        contact: trimmedContact.length > 0 ? trimmedContact : null,
        turnstileToken: gate.token,
      });

      if (result.outcome === "submitted") {
        setCompleted({
          outcome: "submitted",
          id: result.id,
          topicLabel: supportTopicLabel(topic),
        });
        return;
      }

      if (result.outcome === "queued") {
        setCompleted({
          outcome: "queued",
          id: result.queueId,
          topicLabel: supportTopicLabel(topic),
        });
        return;
      }

      if (result.outcome === "turnstileRequired") {
        setNotice(humanCheckRefusedNotice(humanCheck.state, "message"));
        return;
      }

      if (result.outcome === "rateLimited") {
        setNotice({
          title: "Too many requests",
          detail: `${result.message} ${formatRetryAfter(result.retryAfterSecs)}`,
        });
        return;
      }

      setNotice({
        title: "Could not send request",
        detail: result.requestId
          ? `${result.message} (Reference: ${result.requestId})`
          : result.message || "Could not send your request. Your message is still here.",
      });
    } catch (err) {
      const detail =
        typeof err === "string" && err.trim().length > 0
          ? err
          : err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Something went wrong while sending. Your message is still here.";
      setNotice({
        title: "Could not send request",
        detail,
      });
    } finally {
      // A token works once: whatever happened, ask the check for a fresh one.
      humanCheck.resetToken();
      setSubmitting(false);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 pt-3 pb-16">
      <header className="rounded-2xl border border-line bg-card p-5">
        <div className="flex items-center gap-3">
          <IconButton icon={ChevronLeft} label="Back" onClick={onBack} />
          <div className="flex flex-col gap-1">
            <h1 className="headline text-section leading-none text-text">
              Support
            </h1>
            <p className="text-small text-second">
              Send a message to the Redline admin team.
            </p>
          </div>
        </div>
      </header>

      {completed ? (
        <section className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6">
          <div className="flex items-start gap-3">
            {completed.outcome === "queued" ? (
              <CloudOff
                className="mt-0.5 size-5 shrink-0 text-second"
                aria-hidden="true"
              />
            ) : (
              <Check
                className="mt-0.5 size-5 shrink-0 text-text"
                aria-hidden="true"
              />
            )}
            <div className="flex flex-col gap-1.5">
              <h2 className="headline text-section leading-none text-text">
                {completed.outcome === "submitted"
                  ? "Request received"
                  : "Request queued"}
              </h2>
              <p className="text-body text-text">
                {completed.outcome === "submitted"
                  ? `Your ${completed.topicLabel.toLowerCase()} request was sent.`
                  : `You are offline. Your ${completed.topicLabel.toLowerCase()} request is saved and will send when Redline reconnects.`}
              </p>
              <p className="numeral text-small text-second">
                Reference: {completed.id}
              </p>
              <p className="text-small text-second">
                {SUPPORT_MANUAL_REPLY_NOTE}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            <Button variant="plain" onClick={handleResetForAnother}>
              Send another
            </Button>
            <Button variant="plain" onClick={onBack}>
              Back
            </Button>
          </div>
        </section>
      ) : (
        <form
          onSubmit={handleSubmit}
          noValidate
          className="flex flex-col gap-6 rounded-2xl border border-line bg-card p-6"
        >
          <Field label="Topic" required error={errors.topic}>
            <Select
              label="Topic"
              options={SUPPORT_TOPICS}
              value={topic}
              onChange={(next) => {
                if (isSupportTopic(next)) {
                  setTopic(next);
                  if (errors.topic) {
                    setErrors((prev) => ({ ...prev, topic: undefined }));
                  }
                }
              }}
              placeholder="Choose a topic"
              required
            />
          </Field>

          <Field
            label="Description"
            required
            htmlFor="support-description"
            error={errors.description}
          >
            <TextArea
              id="support-description"
              value={description}
              onChange={(next) => {
                setDescription(next);
                if (errors.description) {
                  setErrors((prev) => ({ ...prev, description: undefined }));
                }
              }}
              placeholder="Describe the problem or question"
              rows={5}
              maxLength={SUPPORT_DESCRIPTION_MAX}
            />
          </Field>

          <div className="flex flex-col gap-2">
            <Field
              label="Contact"
              htmlFor="support-contact"
              error={errors.contact}
            >
              <TextField
                id="support-contact"
                value={contact}
                onChange={(next) => {
                  setContact(next);
                  if (errors.contact) {
                    setErrors((prev) => ({ ...prev, contact: undefined }));
                  }
                }}
                placeholder="Discord handle or email"
                maxLength={SUPPORT_CONTACT_MAX}
              />
            </Field>
            <p className="text-small text-second">
              {SUPPORT_MANUAL_REPLY_NOTE}
            </p>
          </div>

          <HumanCheck check={humanCheck} />

          {notice && (
            <div
              role="alert"
              className="flex items-start gap-2.5 rounded-xl border border-line bg-raised p-4"
            >
              <TriangleAlert
                className="mt-0.5 size-4 shrink-0 text-amber"
                aria-hidden="true"
              />
              <div className="flex flex-col gap-1">
                <p className="text-body font-medium text-text">
                  {notice.title}
                </p>
                <p className="text-small whitespace-pre-wrap break-words text-second">
                  {notice.detail}
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
            <Button
              type="button"
              variant="plain"
              onClick={onBack}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? "Sending" : "Send request"}
            </Button>
          </div>
        </form>
      )}

      {queuedRequests.length > 0 && (
        <section className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <SectionTitle>Waiting to send</SectionTitle>
            <Button
              variant="plain"
              icon={Send}
              onClick={() => void onFlushOutbox()}
              disabled={flushingOutbox}
            >
              {flushingOutbox ? "Sending" : "Send now"}
            </Button>
          </div>

          <div className="flex flex-col gap-3">
            {queuedRequests.map((item) => (
              <div
                key={item.queueId}
                className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-small text-second">
                      <span className="font-medium text-text">
                        {supportTopicLabel(item.topic)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="numeral">
                        {formatShortDate(item.createdAt)}
                      </span>
                      {item.contact && item.contact.trim().length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="whitespace-pre-wrap break-words">
                            {item.contact}
                          </span>
                        </>
                      )}
                    </div>
                    <p className="mt-1.5 line-clamp-3 text-body whitespace-pre-wrap break-words text-text">
                      {item.description}
                    </p>
                  </div>

                  <span className="shrink-0 rounded-full border border-line bg-card px-2.5 py-0.5 text-small text-second">
                    {item.needsVerification ? "Needs verification" : "Queued"}
                  </span>
                </div>

                {(item.lastError || item.needsVerification) && (
                  <div className="flex items-start gap-2 rounded-lg border border-line bg-card px-3 py-2 text-small text-text">
                    <TriangleAlert
                      className="mt-0.5 size-4 shrink-0 text-amber"
                      aria-hidden="true"
                    />
                    <span className="whitespace-pre-wrap break-words">
                      {item.lastError ||
                        "Verification is required before this request can send."}
                    </span>
                  </div>
                )}

                {verifyingId === item.queueId && (
                  <VerifyAndSend
                    standIn={humanCheckStandIn}
                    noun="request"
                    onSend={(token) => onSendQueued(item.queueId, token)}
                    onClose={() => setVerifyingId(null)}
                  />
                )}

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    variant="plain"
                    icon={X}
                    onClick={() => void onCancelQueued(item.queueId)}
                  >
                    Cancel
                  </Button>
                  {item.needsVerification && verifyingId !== item.queueId && (
                    <Button
                      variant="plain"
                      icon={ShieldCheck}
                      onClick={() => setVerifyingId(item.queueId)}
                    >
                      Verify and send
                    </Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
