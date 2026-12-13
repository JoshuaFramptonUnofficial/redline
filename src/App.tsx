import { useEffect, useState } from "react";
import { bridge } from "@/bridge";
import type { CatalogueStatus } from "@/bridge";
import "./App.css";

function Wordmark() {
  return (
    <div className="wordmark">
      <span className="wordmark-text">REDLINE</span>
      <span className="wordmark-line" aria-hidden="true" />
    </div>
  );
}

export default function App() {
  const [status, setStatus] = useState<CatalogueStatus | null>(null);
  const [attempt, setAttempt] = useState(0);

  // One load per mount; "Retry" bumps `attempt` to ask again.
  useEffect(() => {
    let ignore = false;
    void bridge.catalogue().then((result) => {
      if (!ignore) setStatus(result);
    });
    return () => {
      ignore = true;
    };
  }, [attempt]);

  if (status === null) {
    return (
      <main className="app">
        <Wordmark />
        <p className="status-line">Checking</p>
      </main>
    );
  }

  if (status.state === "failed") {
    return (
      <main className="app">
        <Wordmark />
        <p className="status-line">{status.reason}</p>
        <button
          className="retry"
          onClick={() => {
            setStatus(null);
            setAttempt((n) => n + 1);
          }}
        >
          Retry
        </button>
      </main>
    );
  }

  const line = `Catalogue ${status.catalogue.number} · ${status.catalogue.listings.length} listings · ${
    status.state === "verified" ? "checked" : "stand-in"
  }`;
  return (
    <main className="app">
      <Wordmark />
      <p className="status-line">{line}</p>
    </main>
  );
}
