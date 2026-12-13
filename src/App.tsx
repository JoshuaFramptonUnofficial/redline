import { lazy, Suspense, useState } from "react";
import { LayoutGrid } from "lucide-react";
import { Frame } from "@/parts/frame";
import type { PageEntry } from "@/parts/frame";
import type { FrameDemo } from "@/parts/parts-page";
import { NOTICE_SAMPLES } from "@/parts/parts-page/notice-samples";

// The parts page shows every part in every state (docs/PLAN-02-THE-PARTS.md, D8). It is a
// developer's page, so a release build carries neither it nor its pictures.
const PartsPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PartsPage })))
  : null;
const PushedPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PushedExample })))
  : null;

// Until the real screens exist (Plan 3 on), the parts page is the only one.
const PAGES: PageEntry[] = import.meta.env.DEV
  ? [{ id: "parts", name: "Parts", icon: LayoutGrid }]
  : [];

const START: FrameDemo = {
  notice: "none",
  offline: false,
  playReady: true,
  glass: true,
  pushed: false,
};

export default function App() {
  const [demo, setDemo] = useState<FrameDemo>(START);
  const notice =
    demo.notice === "none" ? null : { level: demo.notice, message: NOTICE_SAMPLES[demo.notice] };

  return (
    <Frame
      pages={PAGES}
      active="parts"
      onNavigate={() => {}}
      notice={notice}
      offline={demo.offline}
      play={{ ready: demo.playReady, onPlay: () => {} }}
      glass={demo.glass}
      pushed={
        demo.pushed && PushedPage ? (
          // Its own boundary: a page that is still loading must not blank the window.
          <Suspense fallback={null}>
            <PushedPage onBack={() => setDemo((current) => ({ ...current, pushed: false }))} />
          </Suspense>
        ) : undefined
      }
    >
      {PartsPage ? (
        <Suspense fallback={null}>
          <PartsPage demo={demo} onDemoChange={setDemo} />
        </Suspense>
      ) : null}
    </Frame>
  );
}
