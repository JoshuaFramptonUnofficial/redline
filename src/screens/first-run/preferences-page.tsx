import { useState } from "react";
import { Download, Microscope, Moon, Sun, Wrench } from "lucide-react";
import type { LauncherIntent, LauncherTheme } from "@/bridge/types";
import { cn } from "@/lib/utils";
import { Button, Segmented } from "@/parts/controls";
import { Wordmark } from "@/parts/frame";

export interface PreferencesPageProps {
  initialIntent: LauncherIntent | null;
  theme: LauncherTheme;
  onChangeTheme: (theme: LauncherTheme) => Promise<void>;
  onContinue: (intent: LauncherIntent | null) => Promise<void>;
}

interface IntentOption {
  readonly id: LauncherIntent;
  readonly title: string;
  readonly detail: string;
  readonly icon: typeof Download;
}

const INTENT_OPTIONS: readonly IntentOption[] = [
  {
    id: "playing",
    title: "Downloading mods",
    detail: "Browse, install, and keep mods up to date.",
    icon: Download,
  },
  {
    id: "creating",
    title: "Creating mods",
    detail: "Test your own mods, packs, and overlays.",
    icon: Wrench,
  },
  {
    id: "research",
    title: "Research",
    detail: "Inspect game builds, bundles, and mod setups.",
    icon: Microscope,
  },
];

const THEME_OPTIONS = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
];

export function PreferencesPage({
  initialIntent,
  theme,
  onChangeTheme,
  onContinue,
}: PreferencesPageProps) {
  const [selectedIntent, setSelectedIntent] = useState<LauncherIntent | null>(initialIntent);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleThemeChange(next: string) {
    if (next !== "dark" && next !== "light") return;
    setError(null);
    try {
      await onChangeTheme(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleContinue() {
    setSaving(true);
    setError(null);
    try {
      await onContinue(selectedIntent);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="my-auto flex w-full max-w-[560px] flex-col gap-6">
      <header className="flex flex-col items-start gap-3">
        <Wordmark size="hero" />
        <h1 className="headline text-section leading-none text-text">YOUR SETUP</h1>
      </header>

      <div className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-2">
          <h2 className="headline text-label tracking-label text-second">
            What will you use Redline for?
          </h2>
          <span className="text-small text-second">Optional</span>
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          {INTENT_OPTIONS.map((option) => {
            const Icon = option.icon;
            const selected = selectedIntent === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={selected}
                disabled={saving}
                onClick={() =>
                  setSelectedIntent((current) => (current === option.id ? null : option.id))
                }
                className={cn(
                  "flex flex-col items-start gap-2 rounded-2xl border p-4 text-left transition-colors duration-(--time-state)",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  "disabled:pointer-events-none disabled:opacity-50",
                  selected
                    ? "border-accent bg-accent/10 text-text"
                    : "border-line bg-raised/40 text-text hover:bg-raised/70",
                )}
              >
                <Icon
                  className={cn("size-4 shrink-0", selected ? "text-accent" : "text-second")}
                  aria-hidden="true"
                />
                <div className="flex flex-col gap-1">
                  <span className="text-body font-medium leading-snug text-text">
                    {option.title}
                  </span>
                  <span className="text-small leading-snug text-second">{option.detail}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-raised/40 px-5 py-4">
        <div className="flex items-center gap-3">
          {theme === "light" ? (
            <Sun className="size-4 shrink-0 text-second" aria-hidden="true" />
          ) : (
            <Moon className="size-4 shrink-0 text-second" aria-hidden="true" />
          )}
          <div className="flex flex-col">
            <span className="text-body font-medium text-text">Appearance</span>
            <span className="text-small text-second">Switch anytime in Settings.</span>
          </div>
        </div>
        <Segmented
          label="Appearance"
          options={THEME_OPTIONS}
          value={theme}
          onChange={(id) => void handleThemeChange(id)}
        />
      </div>

      {error ? (
        <p role="alert" className="text-small text-text">
          {error}
        </p>
      ) : null}

      <div className="flex items-center justify-end">
        <Button variant="primary" disabled={saving} onClick={() => void handleContinue()}>
          Continue
        </Button>
      </div>
    </section>
  );
}
