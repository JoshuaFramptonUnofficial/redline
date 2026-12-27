import { useEffect, useRef, useState, type ReactNode } from "react";
import { Search } from "lucide-react";
import type {
  OpenRhBridge,
  OpenRhSetting,
  OpenRhSettingsFile,
  OpenRhStatus,
  OpenRhValue,
} from "@/bridge/openrh";
import { cn } from "@/lib/utils";
import { Button, Confirm, Switch, TextField } from "@/parts/controls";
import {
  allowsCombination,
  describeSetting,
  hasWords,
  isKeySetting,
  keyLabel,
  parseSettingText,
  pressedKeyName,
  searchSettings,
  settingText,
} from "./openrh-logic";

const WINDOW_NAME = "Separate terminal window";
const WINDOW_HELP = "The loader's black window, beside the game. Counts from the next start.";

/** `core`, `loader` and the overlay are one entry in the list: to a player they are OpenRH. */
const OWN_FILES = ["core", "openrh.overlay", "loader"];
const OWN = "openrh";

export interface SettingsTabProps {
  bridge: OpenRhBridge;
  status: OpenRhStatus;
  onConsoleWindow: (shown: boolean) => void;
  /** Saves one value. Answers whether it was saved. */
  onSet: (file: string, setting: OpenRhSetting, value: OpenRhValue) => Promise<boolean>;
  /** Puts a mod's settings back to normal. Answers whether it did. */
  onReset: (file: string) => Promise<boolean>;
}

/** The settings files of OpenRH and of each mod that has one, shown as rows. */
export function SettingsTab({ bridge, status, onConsoleWindow, onSet, onReset }: SettingsTabProps) {
  const [files, setFiles] = useState<OpenRhSettingsFile[] | null>(null);
  const [picked, setPicked] = useState(OWN);
  const [query, setQuery] = useState("");
  const [resetting, setResetting] = useState<string | null>(null);
  /** The mod whose settings were just put back to normal. */
  const [resetName, setResetName] = useState<string | null>(null);

  // Read again when the game closes: the loader writes these files while it runs.
  useEffect(() => {
    let stopped = false;
    bridge
      .settings()
      .then((next) => {
        if (!stopped) setFiles(next);
      })
      .catch(() => {
        if (!stopped) setFiles([]);
      });
    return () => {
      stopped = true;
    };
  }, [bridge, status.gameRunning, status.versionName]);

  if (files === null) return null;
  const modules = files.filter((file) => !OWN_FILES.includes(file.id));
  const nameOf = (id: string) =>
    OWN_FILES.includes(id)
      ? "OpenRH"
      : (status.lastRun?.modules.find((module) => module.id === id)?.name ?? id);
  const searching = query.trim() !== "";
  const entries = [{ id: OWN, name: "OpenRH" }].concat(
    modules.map((file) => ({ id: file.id, name: nameOf(file.id) })),
  );
  const current = entries.some((entry) => entry.id === picked) ? picked : OWN;
  const ordered = OWN_FILES.flatMap((id) => files.filter((file) => file.id === id)).concat(modules);
  const shown = searching
    ? searchSettings(ordered, query, nameOf)
    : ordered.filter((file) => (current === OWN ? OWN_FILES.includes(file.id) : file.id === current));

  const showsWindow = searching
    ? hasWords(`OpenRH ${WINDOW_NAME} ${WINDOW_HELP}`, query)
    : current === OWN;

  async function reset(file: string) {
    const name = nameOf(file);
    setResetting(null);
    if (!(await onReset(file))) return;
    setFiles((prev) => prev?.filter((candidate) => candidate.id !== file) ?? null);
    setResetName(name);
  }

  async function save(file: string, setting: OpenRhSetting, value: OpenRhValue) {
    if (!(await onSet(file, setting, value))) return false;
    setFiles(
      (prev) =>
        prev?.map((candidate) =>
          candidate.id !== file
            ? candidate
            : {
                ...candidate,
                settings: candidate.settings.map((entry) =>
                  entry.key === setting.key && entry.section === setting.section
                    ? { ...entry, value }
                    : entry,
                ),
              },
        ) ?? null,
    );
    return true;
  }

  return (
    <div className="flex items-start gap-6 pb-20">
      <nav aria-label="Settings of" className="sticky top-0 flex w-48 shrink-0 flex-col gap-1">
        <TextField
          value={query}
          onChange={setQuery}
          leadingIcon={Search}
          placeholder="Search"
          aria-label="Search the settings"
          className="mb-2"
          onKeyDown={(event) => {
            if (event.key === "Escape") setQuery("");
          }}
        />
        {entries.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-current={(!searching && entry.id === current) || undefined}
            onClick={() => {
              setPicked(entry.id);
              setQuery("");
              setResetName(null);
            }}
            className={cn(
              "cursor-pointer rounded-lg px-3 py-2 text-left text-body break-words transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-ring",
              !searching && entry.id === current
                ? "bg-raised text-text"
                : "text-second hover:bg-hover hover:text-text",
            )}
          >
            {entry.name}
          </button>
        ))}
      </nav>
      <div className="flex min-w-0 max-w-[720px] flex-1 flex-col gap-3">
        {status.gameRunning ? (
          <p className="text-small text-second">
            Close the game to change {showsWindow ? "the rest" : "these"}, or use OpenRH&apos;s overlay in the game.
          </p>
        ) : null}
        {resetName ? (
          <p role="status" className="text-small text-text">
            {resetName} is back to normal. Its settings show here again after you play once with
            OpenRH.
          </p>
        ) : null}
        {searching && shown.length === 0 && !showsWindow ? (
          <p className="text-body text-second">No setting found.</p>
        ) : null}
        <div className="flex flex-col divide-y divide-line rounded-2xl border border-line bg-raised/40 px-5 empty:hidden">
          {showsWindow ? (
            <SettingRow name={WINDOW_NAME} help={WINDOW_HELP}>
              <Switch
                checked={status.consoleWindow}
                onChange={onConsoleWindow}
                label={WINDOW_NAME}
              />
            </SettingRow>
          ) : null}
          {shown.flatMap((file) =>
            file.settings.map((setting) => (
              <SettingEditor
                key={`${file.id}/${setting.section}/${setting.key}`}
                file={file.id}
                setting={setting}
                of={searching ? nameOf(file.id) : null}
                disabled={status.gameRunning}
                onSave={(value) => save(file.id, setting, value)}
              />
            )),
          )}
        </div>
        {current !== OWN && !searching ? (
          <div className="flex justify-end">
            <Button
              variant="plain"
              disabled={status.gameRunning}
              onClick={() => setResetting(current)}
            >
              Reset to normal
            </Button>
          </div>
        ) : null}
      </div>
      <Confirm
        title={`Reset ${resetting ? nameOf(resetting) : ""}?`}
        open={resetting !== null}
        confirmLabel="Reset"
        cancelLabel="Cancel"
        onConfirm={() => {
          if (resetting) void reset(resetting);
        }}
        onCancel={() => setResetting(null)}
      >
        All of its settings go back to how the mod came.
      </Confirm>
    </div>
  );
}

function SettingRow({
  name,
  help,
  children,
}: {
  name: string;
  help: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-body text-text">{name}</span>
        {help ? <span className="text-small break-words text-second">{help}</span> : null}
      </div>
      {children}
    </div>
  );
}

function SettingEditor({
  file,
  setting,
  of,
  disabled,
  onSave,
}: {
  file: string;
  setting: OpenRhSetting;
  /** The mod it belongs to, shown among search results. */
  of: string | null;
  disabled: boolean;
  onSave: (value: OpenRhValue) => Promise<boolean>;
}) {
  const { name, help } = describeSetting(file, setting);
  const { value } = setting;
  return (
    <SettingRow name={name} help={of ? [of, help].filter(Boolean).join(" · ") : help}>
      {value.type === "text" && isKeySetting(setting) ? (
        <KeyField
          name={name}
          value={value.value}
          combination={allowsCombination(file)}
          disabled={disabled}
          onSave={(key) => void onSave({ type: "text", value: key })}
        />
      ) : value.type === "bool" ? (
        <Switch
          checked={value.value}
          disabled={disabled}
          onChange={(next) => void onSave({ type: "bool", value: next })}
          label={name}
        />
      ) : (
        <SettingField
          key={settingText(value)}
          name={name}
          value={value}
          disabled={disabled}
          onSave={onSave}
        />
      )}
    </SettingRow>
  );
}

/** Shows a key; after a click the next key pressed takes its place. Escape keeps the old one. */
function KeyField({
  name,
  value,
  combination,
  disabled,
  onSave,
}: {
  name: string;
  value: string;
  combination: boolean;
  disabled: boolean;
  onSave: (key: string) => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const [refused, setRefused] = useState(false);
  const saveRef = useRef(onSave);
  useEffect(() => {
    saveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    if (!waiting) return;
    function press(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (event.code === "Escape") {
        setWaiting(false);
        return;
      }
      const key = pressedKeyName(event, combination);
      if (key === null) {
        // Ctrl, Shift or Alt alone is the start of a combination, not a wrong key.
        setRefused(!/^(Shift|Control|Alt)/.test(event.code));
        return;
      }
      setWaiting(false);
      // The same key again is saved too: for the overlay it means the player has chosen.
      saveRef.current(key);
    }
    // Before anything else in the window gets the key.
    window.addEventListener("keydown", press, true);
    return () => window.removeEventListener("keydown", press, true);
  }, [waiting, combination]);

  const shown = !waiting ? keyLabel(value) : refused ? "Another key" : "Press a key";
  return (
    <Button
      variant="plain"
      disabled={disabled}
      aria-label={`${name}: ${shown}`}
      onClick={() => {
        setRefused(false);
        setWaiting(true);
      }}
      onBlur={() => setWaiting(false)}
      className="w-36 shrink-0"
    >
      {shown}
    </Button>
  );
}

/** Saves when the player leaves the field or presses Enter; what is not a value goes back. */
function SettingField({
  name,
  value,
  disabled,
  onSave,
}: {
  name: string;
  value: OpenRhValue;
  disabled: boolean;
  onSave: (value: OpenRhValue) => Promise<boolean>;
}) {
  const saved = settingText(value);
  const [draft, setDraft] = useState(saved);

  async function commit() {
    if (draft === saved) return;
    const next = parseSettingText(value, draft);
    if (!next || !(await onSave(next))) setDraft(saved);
  }

  return (
    <TextField
      value={draft}
      onChange={setDraft}
      disabled={disabled}
      aria-label={name}
      inputMode={value.type === "text" ? "text" : "decimal"}
      onBlur={() => void commit()}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      className="w-36 shrink-0"
    />
  );
}
