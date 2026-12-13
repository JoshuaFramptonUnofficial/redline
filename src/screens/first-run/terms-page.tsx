import { useState } from "react";
import { Button, TickBox } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";
import {
  CRASH_REPORT_FIELDS,
  FULL_TERMS_ADDRESS,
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
    <section className="my-auto flex w-full max-w-[560px] flex-col gap-5">
      <header className="flex flex-col items-start gap-2">
        <Wordmark size="hero" />
        <p className="numeral text-small text-second">Terms v{termsVersion}</p>
      </header>

      <div className="flex flex-col gap-3 rounded-2xl border border-line bg-raised/40 p-5">
        {TERMS_SECTIONS.map((section) => (
          <div key={section.id} className="flex flex-col gap-0.5">
            <h2 className="headline text-label tracking-label text-second">
              {section.heading}
            </h2>
            <p className="text-body text-text">{section.body}</p>
          </div>
        ))}
        <p className="border-t border-line pt-3 text-small text-second">
          Full terms: {FULL_TERMS_ADDRESS}
        </p>
      </div>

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

      {error ? (
        <p role="alert" className="text-small text-text">
          {error}
        </p>
      ) : null}

      <div className="flex items-center justify-end">
        <Button
          variant="primary"
          disabled={!agreed || busy}
          onClick={() => onAgree(crashReports)}
        >
          Agree
        </Button>
      </div>
    </section>
  );
}
