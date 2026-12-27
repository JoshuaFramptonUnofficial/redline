import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppWindow, ArrowDown, CircleX, Copy, Search, TriangleAlert } from "lucide-react";
import type { OpenRhBridge, OpenRhStatus } from "@/bridge/openrh";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { IconButton, Segmented, Select, TextField } from "@/parts/controls";
import {
  appendLogLines,
  filterLogLines,
  formatRunId,
  logText,
  type LogFilter,
  type LogLine,
} from "./openrh-logic";

const LATEST = "latest";
const FAST_MS = 800;
const SLOW_MS = 3000;

const FILTERS = [
  { id: "all", label: "All" },
  { id: "warning", label: "Warnings" },
  { id: "error", label: "Errors" },
];

export interface TerminalTabProps {
  bridge: OpenRhBridge;
  status: OpenRhStatus;
  onConsoleWindow: (shown: boolean) => void;
  /** A new run began while the log was open: the game was started. */
  onNewRun: () => void;
}

interface Shown {
  lines: LogLine[];
  /** Null until the first answer; false when there is no log at all. */
  exists: boolean | null;
  cut: boolean;
}

const NOTHING: Shown = { lines: [], exists: null, cut: false };

/** The loader's log, followed while the game runs. It shows; it takes no commands. */
export function TerminalTab({ bridge, status, onConsoleWindow, onNewRun }: TerminalTabProps) {
  const [run, setRun] = useState(LATEST);
  const [shown, setShown] = useState<Shown>(NOTHING);
  const [filter, setFilter] = useState<LogFilter>("all");
  const [query, setQuery] = useState("");
  const [atEnd, setAtEnd] = useState(true);
  const [copied, setCopied] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const newRunRef = useRef(onNewRun);
  useEffect(() => {
    newRunRef.current = onNewRun;
  }, [onNewRun]);

  // Asks again and again with the place it got to. One question at a time, none while hidden.
  const interval = run === LATEST && status.gameRunning ? FAST_MS : SLOW_MS;
  const placeRef = useRef<{ run: string; offset: number; head: string | null }>({
    run: LATEST,
    offset: 0,
    head: null,
  });
  useEffect(() => {
    let stopped = false;
    let timer = 0;
    if (placeRef.current.run !== run) placeRef.current = { run, offset: 0, head: null };

    async function ask() {
      const place = placeRef.current;
      try {
        const chunk = await bridge.readLog(run, place.offset, place.head);
        if (stopped) return;
        if (!chunk) {
          placeRef.current = { run, offset: 0, head: null };
          setShown({ lines: [], exists: false, cut: false });
        } else {
          if (chunk.fresh && place.head !== null) newRunRef.current();
          placeRef.current = { run, offset: chunk.offset, head: chunk.head };
          if (chunk.fresh) {
            setShown({ lines: appendLogLines([], chunk.lines), exists: true, cut: chunk.cut });
          } else if (chunk.lines.length > 0) {
            setShown((prev) => ({ ...prev, lines: appendLogLines(prev.lines, chunk.lines) }));
          }
        }
      } catch {
        // The folder may be away for a moment; the next question tries again.
      }
    }

    async function loop() {
      if (document.visibilityState !== "hidden" || placeRef.current.head === null) await ask();
      if (!stopped) timer = window.setTimeout(() => void loop(), interval);
    }
    void loop();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [bridge, run, interval]);

  const visible = useMemo(
    () => filterLogLines(shown.lines, filter, query),
    [shown.lines, filter, query],
  );

  // Stays at the end while the player is there; leaves them alone when they scrolled up.
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box && atEnd) box.scrollTop = box.scrollHeight;
  }, [visible, atEnd]);
  // The box changes height too: with the window, or when a notice appears above it.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !atEnd) return;
    const observer = new ResizeObserver(() => {
      box.scrollTop = box.scrollHeight;
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [atEnd]);

  const runs = [
    { id: LATEST, label: status.gameRunning ? "Now" : "Last run" },
    ...status.runs.map((entry) => ({ id: entry.id, label: formatRunId(entry.id) })),
  ];

  const empty =
    shown.exists === false
      ? "Nothing yet. Start the game with OpenRH on and its log shows up here."
      : shown.exists && visible.length === 0
        ? shown.lines.length === 0
          ? "The log is empty."
          : "No lines like that."
        : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="relative min-h-0 flex-1">
        <div
          ref={boxRef}
          role="log"
          aria-label="OpenRH terminal"
          tabIndex={0}
          onScroll={(event) => {
            const box = event.currentTarget;
            setAtEnd(box.scrollHeight - box.scrollTop - box.clientHeight < 24);
          }}
          className="h-full overflow-y-auto rounded-2xl border border-line bg-window py-3 font-mono text-small leading-5 select-text focus-visible:outline-2 focus-visible:outline-ring"
        >
          {shown.cut ? (
            <p className="px-4 pb-1 text-second">The beginning is only in the log file.</p>
          ) : null}
          {empty ? <p className="px-4 text-second">{empty}</p> : null}
          {visible.map((line) => (
            <TerminalLine key={line.key} line={line} />
          ))}
        </div>
        {!atEnd ? (
          <div className="absolute right-4 bottom-3 rounded-full border border-line bg-raised">
            <IconButton icon={ArrowDown} label="To the end" onClick={() => setAtEnd(true)} />
          </div>
        ) : null}
      </div>

      {/* The bar sits beside the Play button, which floats over the page's bottom right. */}
      <div className="flex h-14 shrink-0 items-center gap-2 pr-28">
        <Segmented
          label="Lines to show"
          options={FILTERS}
          value={filter}
          onChange={(id) => setFilter(id as LogFilter)}
        />
        <TextField
          value={query}
          onChange={setQuery}
          leadingIcon={Search}
          placeholder="Search the log"
          aria-label="Search the log"
          className="min-w-0 max-w-80 flex-1"
        />
        <div className="w-36 shrink-0">
          <Select label="Run" options={runs} value={run} onChange={setRun} />
        </div>
        <IconButton
          icon={Copy}
          label={copied ? "Copied" : "Copy these lines"}
          disabled={visible.length === 0}
          onClick={() => {
            void copyTextToClipboard(logText(visible)).then((ok) => {
              if (!ok) return;
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        />
        <IconButton
          icon={AppWindow}
          active={status.consoleWindow}
          disabled={status.gameRunning}
          label={
            status.consoleWindow
              ? "The separate black window opens too. Click to hide it."
              : "The separate black window stays hidden. Click to show it."
          }
          onClick={() => onConsoleWindow(!status.consoleWindow)}
        />
      </div>
    </div>
  );
}

function TerminalLine({ line }: { line: LogLine }) {
  return (
    <div
      className={cn(
        "grid grid-cols-[64px_16px_minmax(0,1fr)] gap-x-2 px-4 [content-visibility:auto] [contain-intrinsic-height:auto_20px]",
        line.level === "error" && "bg-hover",
      )}
    >
      <span className="text-second">{line.time}</span>
      <span className="flex h-5 items-center">
        {line.time === "" ? null : line.level === "warning" ? (
          <TriangleAlert className="size-3.5 text-amber" aria-label="Warning" />
        ) : line.level === "error" ? (
          <CircleX className="size-3.5 text-text" aria-label="Error" />
        ) : null}
      </span>
      <span className="min-w-0 break-words whitespace-pre-wrap text-text">
        {line.source ? <span className="text-second">{line.source} </span> : null}
        {line.text}
      </span>
    </div>
  );
}
