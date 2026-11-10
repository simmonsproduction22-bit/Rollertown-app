"use client";
import { useState } from "react";

/** Copies the text of the element with the given id. */
export function CopyButton({ targetId, label = "Copy" }: { targetId: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="min-h-11 rounded-lg border border-line px-4 text-sm"
      onClick={async () => {
        const el = document.getElementById(targetId) as HTMLTextAreaElement | null;
        if (!el) return;
        try { await navigator.clipboard.writeText(el.value ?? el.textContent ?? ""); } catch { el.select(); document.execCommand("copy"); }
        setDone(true);
        setTimeout(() => setDone(false), 2000);
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}
