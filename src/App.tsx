import { lazy, Suspense, useEffect, useState } from "react";
import { Home, LayoutGrid } from "lucide-react";
import { bridge } from "@/bridge";
import type { SetupSnapshot } from "@/bridge/types";
import { Frame, SetupFrame } from "@/parts/frame";
import type { PageEntry } from "@/parts/frame";
import type { FrameDemo } from "@/parts/parts-page";
import { NOTICE_SAMPLES } from "@/parts/parts-page/notice-samples";
import { FirstRunFlow } from "@/screens/first-run";
import { GameStatusPage } from "@/screens/game-status";

// The parts page shows every part in every state (docs/archive/PLAN-02-THE-PARTS.md, D8).
// It is a developer's page, so a release build carries neither it nor its pictures.
const PartsPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PartsPage })))
  : null;
const PushedPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PushedExample })))
  : null;

const PAGES: PageEntry[] = import.meta.env.DEV
  ? [
      { id: "game", name: "Game", icon: Home },
      { id: "parts", name: "Parts", icon: LayoutGrid },
    ]
  : [{ id: "game", name: "Game", icon: Home }];

const START_DEMO: FrameDemo = {
  notice: "none",
  offline: false,
  playReady: true,
  glass: true,
  pushed: false,
};

function needsFirstRun(snapshot: SetupSnapshot): boolean {
  return (
    snapshot.termsAcceptedVersion < snapshot.termsVersion ||
    snapshot.game.status !== "ready"
  );
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [changingFolder, setChangingFolder] = useState(false);
  const [activePage, setActivePage] = useState<string>("game");
  const [rechecking, setRechecking] = useState(false);
  const [demo, setDemo] = useState<FrameDemo>(START_DEMO);

  useEffect(() => {
    let cancelled = false;
    void bridge.setup.state().then((next) => {
      if (!cancelled) setSnapshot(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!snapshot) {
    return <SetupFrame />;
  }

  if (needsFirstRun(snapshot)) {
    return (
      <FirstRunFlow
        key={`first-run-${snapshot.termsAcceptedVersion}-${snapshot.game.status}`}
        snapshot={snapshot}
        mode="first-run"
        onAcceptTerms={(crashReports) => bridge.setup.acceptTerms(crashReports)}
        onPickFolder={() => bridge.setup.pickGameFolder()}
        onConfirmFolder={(manualBuild) => bridge.setup.confirmGameFolder(manualBuild)}
        onComplete={(updated) => {
          setSnapshot(updated);
          setChangingFolder(false);
          setActivePage("game");
        }}
      />
    );
  }

  if (changingFolder) {
    return (
      <FirstRunFlow
        key="change-folder"
        snapshot={snapshot}
        mode="change-folder"
        onAcceptTerms={(crashReports) => bridge.setup.acceptTerms(crashReports)}
        onPickFolder={() => bridge.setup.pickGameFolder()}
        onConfirmFolder={(manualBuild) => bridge.setup.confirmGameFolder(manualBuild)}
        onComplete={(updated) => {
          setSnapshot(updated);
          setChangingFolder(false);
        }}
        onCancelChange={() => setChangingFolder(false)}
      />
    );
  }

  // `needsFirstRun` guarantees `snapshot.game.status === "ready"` here.
  if (snapshot.game.status !== "ready") {
    return <SetupFrame />;
  }
  const readyGame = snapshot.game;

  const isParts = activePage === "parts" && PartsPage !== null;
  const notice =
    isParts && demo.notice !== "none"
      ? { level: demo.notice, message: NOTICE_SAMPLES[demo.notice] }
      : null;

  // Play on a copied or non-Steam game is dimmed until the exe-start test (F7).
  const playReady = isParts ? demo.playReady : readyGame.source === "steam";

  async function handleRecheck() {
    setRechecking(true);
    try {
      const updated = await bridge.setup.recheckGame();
      setSnapshot(updated);
    } finally {
      setRechecking(false);
    }
  }

  async function handleResetFirstRun() {
    if (!bridge.setup.resetFirstRun) return;
    const updated = await bridge.setup.resetFirstRun();
    setChangingFolder(false);
    setActivePage("game");
    setSnapshot(updated);
  }

  return (
    <Frame
      pages={PAGES}
      active={activePage}
      onNavigate={setActivePage}
      notice={notice}
      offline={isParts ? demo.offline : false}
      play={{ ready: playReady, onPlay: () => {} }}
      glass={demo.glass}
      pushed={
        isParts && demo.pushed && PushedPage ? (
          // Its own boundary: a page that is still loading must not blank the window.
          <Suspense fallback={null}>
            <PushedPage onBack={() => setDemo((current) => ({ ...current, pushed: false }))} />
          </Suspense>
        ) : undefined
      }
    >
      {isParts && PartsPage ? (
        <Suspense fallback={null}>
          <PartsPage demo={demo} onDemoChange={setDemo} />
        </Suspense>
      ) : (
        <GameStatusPage
          snapshot={snapshot}
          game={readyGame}
          rechecking={rechecking}
          onChangeFolder={() => setChangingFolder(true)}
          onRecheck={() => void handleRecheck()}
          onResetFirstRun={
            bridge.setup.resetFirstRun ? () => void handleResetFirstRun() : undefined
          }
        />
      )}
    </Frame>
  );
}
