import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { Button, TickBox } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";
import {
  CRASH_REPORT_FIELDS,
  LEGAL_NOTICE_LINKS,
  TERMS_SECTIONS,
} from "./terms-content";

export interface TermsPageProps {
  termsVersion: number;
  initialCrashReports: boolean;
  busy: boolean;
  error: string | null;
  onAgree: (crashReports: boolean) => void;
}

export function TermsPage({
  termsVersion,
  initialCrashReports,
  busy,
  error,
  onAgree,
}: TermsPageProps) {
  const [agreed, setAgreed] = useState(false);
  const [crashReports, setCrashReports] = useState(initialCrashReports);

  return (
    <section className="my-auto flex w-full max-w-[680px] flex-col gap-5">
      <header className="flex flex-col items-start gap-2">
        <Wordmark size="hero" />
        <p className="numeral text-small text-second">Terms v{termsVersion}</p>
      </header>

      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-raised/40 p-5">
        {TERMS_SECTIONS.map((section) => (
          <div key={section.id} className="flex flex-col gap-1">
            <h2 className="headline text-label tracking-label text-second">
              {section.heading}
            </h2>
            <p className="text-body text-text">{section.body}</p>
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line pt-3">
          {LEGAL_NOTICE_LINKS.map((link) => (
            <a
              key={link.href}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-small text-second underline-offset-4 transition-colors duration-(--time-state) hover:text-text hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <span>{link.label}</span>
              <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
            </a>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-3">
          <TickBox
            checked={agreed}
            onChange={setAgreed}
            label="I agree to the terms"
            disabled={busy}
          />

          <div className="flex flex-col gap-1">
            <TickBox
              checked={crashReports}
              onChange={setCrashReports}
              label="Send crash reports"
              disabled={busy}
            />
            <p className="pl-6 text-small text-second">
              Includes {CRASH_REPORT_FIELDS}.
            </p>
          </div>
        </div>

        <Button
          variant="primary"
          disabled={!agreed || busy}
          onClick={() => onAgree(crashReports)}
        >
          Agree
        </Button>
      </div>

      {error ? (
        <p role="alert" className="text-small text-text">
          {error}
        </p>
      ) : null}
    </section>
  );
}
