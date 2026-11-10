"use client";
import { useEffect, useState, type ReactNode } from "react";

const KEY = "dashboard.view";
type Mode = "simple" | "full";

/** Simple / Full switch for the owner dashboard. Simple is the default; the choice is remembered in this browser. */
export function DashboardView({ simple, full }: { simple: ReactNode; full: ReactNode }) {
  const [mode, setMode] = useState<Mode>("simple");
  useEffect(() => {
    try {
      if (window.localStorage.getItem(KEY) === "full") setMode("full");
    } catch {
      /* storage blocked: stay on Simple */
    }
  }, []);
  const pick = (m: Mode) => {
    setMode(m);
    try {
      window.localStorage.setItem(KEY, m);
    } catch {
      /* ignore */
    }
  };
  return (
    <>
      <div role="group" aria-label="Dashboard view" className="mb-4 inline-flex rounded-lg border border-line p-1">
        {(["simple", "full"] as const).map((m) => (
          <button key={m} type="button" onClick={() => pick(m)} aria-pressed={mode === m}
            className={`min-h-9 rounded-md px-4 text-sm font-semibold ${mode === m ? "bg-brand text-brand-fg" : "text-muted hover:text-fg"}`}>
            {m === "simple" ? "Simple" : "Full"}
          </button>
        ))}
      </div>
      {mode === "simple" ? simple : full}
    </>
  );
}
