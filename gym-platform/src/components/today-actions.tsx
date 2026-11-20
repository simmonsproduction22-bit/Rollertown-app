"use client";
import { useState } from "react";

export interface TodayAction { k: string; label: string; primary?: boolean; panel: React.ReactNode }

/** A row of buttons; tapping one opens its form under the row (tap again to close). */
export function ActionRow({ actions }: { actions: TodayAction[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const current = actions.find((a) => a.k === open);
  return (
    <div className="grid gap-2">
      <div className="flex gap-2">
        {actions.map((a) => (
          <button key={a.k} type="button" data-act={a.k} aria-expanded={open === a.k} onClick={() => setOpen(open === a.k ? null : a.k)}
            className={`min-h-11 flex-1 rounded-xl border px-2 text-sm font-bold ${a.primary ? "border-fg bg-fg text-bg" : "border-line text-fg"} ${open === a.k ? "ring-2 ring-brand ring-offset-2 ring-offset-surface" : ""}`}>
            {a.label}
          </button>
        ))}
      </div>
      {current && <div className="rounded-xl border border-line bg-raised/50 p-3 text-sm" data-panel={current.k}>{current.panel}</div>}
    </div>
  );
}
