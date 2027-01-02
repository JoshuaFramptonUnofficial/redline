import { ExceptionByHand } from "./exception-by-hand";

/** True for a sentence that says Defender found something or took the file away. */
export function isDefenderBlock(reason: string | null | undefined): boolean {
  return /Windows Defender (flagged|blocked)/.test(reason ?? "");
}

/** What to do after Windows Defender stopped a download. Closed until the player opens it. */
export function DefenderHelp({ folders }: { folders: readonly string[] }) {
  return (
    <details className="mt-1 text-small text-second">
      <summary className="cursor-pointer select-none font-medium text-text">What can I do?</summary>
      <ol className="mt-2 flex list-decimal flex-col gap-2.5 pl-5">
        <li>
          Update Windows Defender, then press Retry: open Windows Security, Virus &amp; threat
          protection, Protection updates. That often clears a false alarm.
        </li>
        <li>
          Still stopped? Only go on if you trust the creator: Windows no longer checks anything in
          a folder you add.
          {folders.length > 0 ? (
            <div className="mt-2">
              <ExceptionByHand folders={folders} />
            </div>
          ) : null}
        </li>
        <li>
          Redline&rsquo;s own scan doesn&rsquo;t follow exceptions. Open Redline&rsquo;s Settings,
          turn off &ldquo;Scan downloads with Windows Defender&rdquo;, press Retry, and turn it back
          on afterwards. If Retry asks, choose &ldquo;Install without scan&rdquo;.
        </li>
      </ol>
    </details>
  );
}
