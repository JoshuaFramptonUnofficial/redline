import { type FormEvent, useEffect, useRef, useState } from "react";
import { ExternalLink, LogIn } from "lucide-react";
import { bridge } from "@/bridge";
import { type UnlockedSession, toCreatorError } from "@/bridge/creator";
import { NoticeBar } from "@/parts/blocks";
import { Button, Dialog, Field, TextField } from "@/parts/controls";
import { type UnlockView, unlockView, viewAfterError } from "./creator-access";
import type { CreatorAccess } from "./use-creator";

const REFUSED = "Sign in with the Discord account that owns your mods, then try again.";

export function openPortal(): void {
  void bridge.creator.openPortal().catch(() => {});
}

/** The one dialog that opens creator tools. It asks the server first, so its view is never old. */
export function UnlockDialog({ access }: { access: CreatorAccess }) {
  return (
    <Dialog
      title="Unlock creator tools"
      open={access.dialogOpen}
      onClose={() => access.finishUnlock(null)}
    >
      {access.dialogOpen ? <UnlockSteps access={access} /> : null}
    </Dialog>
  );
}

function UnlockSteps({ access }: { access: CreatorAccess }) {
  const { refresh, finishUnlock } = access;
  const [view, setView] = useState<UnlockView>(() => unlockView(access.status));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const attempt = async (task: () => Promise<UnlockedSession | void>) => {
    setBusy(true);
    setError(null);
    try {
      const session = await task();
      if (session) finishUnlock(session);
      return true;
    } catch (cause) {
      const failed = toCreatorError(cause);
      const next = viewAfterError(failed);
      if (next) setView(next);
      if (next === null || next === "code" || next === "discord") setError(failed.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const checkAgain = async () => {
    setBusy(true);
    setError(null);
    const status = await refresh();
    if (status) setView(unlockView(status));
    else setError("Can't reach the Redline server right now.");
    setBusy(false);
  };

  return (
    <UnlockStepsView
      view={view}
      busy={busy}
      error={error}
      onCode={(code) => attempt(() => bridge.creator.unlockWithCode(code))}
      onStartDiscord={() => attempt(() => bridge.creator.startDiscordUnlock())}
      onDiscordCode={(code) => attempt(() => bridge.creator.finishDiscordUnlock(code))}
      onCheckAgain={() => void checkAgain()}
    />
  );
}

export interface UnlockViewProps {
  view: UnlockView;
  busy: boolean;
  error: string | null;
  onCode: (code: string) => Promise<boolean>;
  onStartDiscord: () => Promise<boolean>;
  onDiscordCode: (code: string) => Promise<boolean>;
  onCheckAgain: () => void;
}

export function UnlockStepsView(props: UnlockViewProps) {
  switch (props.view) {
    case "code":
      return <CodeStep {...props} />;
    case "discord":
      return <DiscordStep {...props} />;
    case "terms":
      return (
        <ElsewhereStep {...props} text="Accept the creator terms in the Creator Portal first." />
      );
    case "off":
      return (
        <ElsewhereStep
          {...props}
          text="Creator tools in Redline are switched off right now. The Creator Portal still works."
        />
      );
    case "refused":
      return <NoticeBar>{REFUSED}</NoticeBar>;
  }
}

/** What opening them means, on the two views that open them. */
function LocksAgain() {
  return (
    <p className="text-body text-second">
      They lock again after 30 quiet minutes, or when you close Redline.
    </p>
  );
}

function ErrorText({ children }: { children: string }) {
  return (
    <p role="alert" className="text-small text-amber">
      {children}
    </p>
  );
}

function CodeStep({ busy, error, onCode }: UnlockViewProps) {
  const [code, setCode] = useState("");
  const input = useRef<HTMLInputElement>(null);

  // After a wrong code the next one is typed over it.
  useEffect(() => {
    if (!busy) input.current?.select();
  }, [busy, error]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onCode(code);
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <LocksAgain />
      <Field label="Code from your authenticator app" required htmlFor="creator-code" error={error}>
        <TextField
          ref={input}
          id="creator-code"
          value={code}
          onChange={setCode}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123 456"
          maxLength={9}
          autoFocus
          disabled={busy}
          className="numeral max-w-40"
        />
      </Field>
      <div className="flex justify-end">
        <Button
          type="submit"
          variant="primary"
          disabled={busy || code.replace(/\s/g, "").length !== 6}
        >
          {busy ? "Unlocking…" : "Unlock"}
        </Button>
      </div>
    </form>
  );
}

function DiscordStep({ busy, error, onStartDiscord, onDiscordCode }: UnlockViewProps) {
  const [waiting, setWaiting] = useState(false);
  const [code, setCode] = useState("");
  const finish = useRef(onDiscordCode);
  finish.current = onDiscordCode;

  useEffect(() => bridge.creator.onUnlockCode((sent) => void finish.current(sent)), []);
  // Closing the dialog gives the trip to Discord up: its code does nothing afterwards.
  useEffect(() => () => void bridge.creator.cancelDiscordUnlock().catch(() => {}), []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void onDiscordCode(code);
  };

  return (
    <div className="flex flex-col gap-4">
      <LocksAgain />
      <p className="text-body text-text">
        Your browser opens to check that it is you. With two-factor codes you skip this step: set
        them up in the Creator Portal.
      </p>
      <div>
        <Button
          variant={waiting ? "plain" : "primary"}
          icon={LogIn}
          disabled={busy}
          onClick={() => void onStartDiscord().then(setWaiting)}
        >
          Sign in with Discord again
        </Button>
      </div>
      {waiting ? (
        <form onSubmit={submit} className="flex flex-col gap-3 border-t border-line pt-4">
          <p role="status" className="text-small text-second">
            Waiting for your browser. If nothing happens, paste the code it shows.
          </p>
          <Field label="Code from your browser" htmlFor="creator-discord-code">
            <TextField
              id="creator-discord-code"
              value={code}
              onChange={setCode}
              placeholder="Paste the code"
              disabled={busy}
            />
          </Field>
          <div className="flex justify-end">
            <Button type="submit" variant="primary" disabled={busy || code.trim().length < 8}>
              {busy ? "Unlocking…" : "Unlock"}
            </Button>
          </div>
        </form>
      ) : null}
      {error ? <ErrorText>{error}</ErrorText> : null}
    </div>
  );
}

function ElsewhereStep({
  text,
  busy,
  error,
  onCheckAgain,
}: UnlockViewProps & { text: string }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-body text-text">{text}</p>
      {error ? <ErrorText>{error}</ErrorText> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="plain" disabled={busy} onClick={onCheckAgain}>
          Check again
        </Button>
        <Button variant="primary" icon={ExternalLink} onClick={openPortal}>
          Open Creator Portal
        </Button>
      </div>
    </div>
  );
}
