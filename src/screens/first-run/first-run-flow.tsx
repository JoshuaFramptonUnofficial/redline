import { useState } from "react";
import type {
  FolderPickResult,
  LauncherIntent,
  LauncherTheme,
  LinuxLayout,
  SetupSnapshot,
  WinePrefixPickResult,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { SetupFrame } from "@/parts/frame";
import { DonePage } from "./done-page";
import { GameFolderPage } from "./game-folder-page";
import { PreferencesPage } from "./preferences-page";
import { TermsPage } from "./terms-page";

export interface FirstRunFlowProps {
  snapshot: SetupSnapshot;
  mode?: "first-run" | "change-folder";
  listings?: readonly CatalogueListing[];
  initialTheme?: LauncherTheme;
  onAcceptTerms: (crashReports: boolean) => Promise<SetupSnapshot>;
  onPickFolder: () => Promise<FolderPickResult>;
  onConfirmFolder: (manualBuild: number | null) => Promise<SetupSnapshot>;
  onSetTheme?: (theme: LauncherTheme) => Promise<SetupSnapshot>;
  onSetIntent?: (intent: LauncherIntent | null) => Promise<SetupSnapshot>;
  onComplete: (snapshot: SetupSnapshot, openModId?: string) => void;
  onCancelChange?: () => void;
  /** Linux only: looking for the game and its Wine prefix. */
  linux?: {
    detect: (apply: boolean) => Promise<LinuxLayout>;
    pickPrefix: () => Promise<WinePrefixPickResult>;
  };
}

type Step = "terms" | "folder" | "preferences" | "done";

function initialStepFor(
  snapshot: SetupSnapshot,
  mode: "first-run" | "change-folder",
): Step {
  if (mode === "change-folder") return "folder";
  if (snapshot.termsAcceptedVersion < snapshot.termsVersion) return "terms";
  if (snapshot.game.status !== "ready") return "folder";
  return "done";
}

export function FirstRunFlow({
  snapshot,
  mode = "first-run",
  listings = [],
  initialTheme,
  onAcceptTerms,
  onPickFolder,
  onConfirmFolder,
  onSetTheme,
  onSetIntent,
  onComplete,
  onCancelChange,
  linux,
}: FirstRunFlowProps) {
  const [current, setCurrent] = useState<SetupSnapshot>(snapshot);
  const [theme, setTheme] = useState<LauncherTheme>(
    initialTheme ?? snapshot.theme ?? "dark",
  );
  const [step, setStep] = useState<Step>(() => initialStepFor(snapshot, mode));
  const [termsBusy, setTermsBusy] = useState(false);
  const [termsError, setTermsError] = useState<string | null>(null);

  async function handleAcceptTerms(crashReports: boolean) {
    setTermsBusy(true);
    setTermsError(null);
    try {
      const updated = await onAcceptTerms(crashReports);
      setCurrent(updated);
      if (updated.theme === "dark" || updated.theme === "light") {
        setTheme(updated.theme);
      }
      if (updated.game.status === "ready") {
        setStep("preferences");
      } else {
        setStep("folder");
      }
    } catch (err) {
      setTermsError(err instanceof Error ? err.message : String(err));
    } finally {
      setTermsBusy(false);
    }
  }

  async function handleConfirmFolder(manualBuild: number | null) {
    const updated = await onConfirmFolder(manualBuild);
    setCurrent(updated);
    if (updated.game.status !== "ready") {
      throw new Error("This folder doesn't hold the game.");
    }
    if (mode === "change-folder") {
      onComplete(updated);
    } else {
      setStep("preferences");
    }
  }

  async function handleChangeTheme(nextTheme: LauncherTheme) {
    setTheme(nextTheme);
    document.documentElement.dataset.theme = nextTheme;
    if (onSetTheme) {
      const updated = await onSetTheme(nextTheme);
      setCurrent(updated);
      if (updated.theme === "dark" || updated.theme === "light") {
        setTheme(updated.theme);
      }
    }
  }

  async function handleSaveIntent(intent: LauncherIntent | null) {
    if (onSetIntent) {
      const updated = await onSetIntent(intent);
      setCurrent(updated);
    } else {
      setCurrent((prev) => ({ ...prev, intent }));
    }
    setStep("done");
  }

  return (
    <SetupFrame>
      {step === "terms" ? (
        <TermsPage
          termsVersion={current.termsVersion}
          initialCrashReports={current.crashReports}
          busy={termsBusy}
          error={termsError}
          onAgree={(crashReports) => void handleAcceptTerms(crashReports)}
        />
      ) : step === "folder" ? (
        <GameFolderPage
          initialGame={current.game}
          knownBuilds={current.knownBuilds}
          onPickFolder={onPickFolder}
          onConfirm={handleConfirmFolder}
          onBack={mode === "change-folder" ? onCancelChange : undefined}
          linux={linux}
        />
      ) : step === "preferences" ? (
        <PreferencesPage
          initialIntent={current.intent ?? null}
          theme={theme}
          onChangeTheme={handleChangeTheme}
          onContinue={handleSaveIntent}
        />
      ) : current.game.status === "ready" ? (
        <DonePage
          game={current.game}
          knownBuilds={current.knownBuilds}
          crashReports={current.crashReports}
          listings={listings}
          onFinish={() => onComplete(current)}
          onOpenMod={(modId) => onComplete(current, modId)}
        />
      ) : null}
    </SetupFrame>
  );
}
