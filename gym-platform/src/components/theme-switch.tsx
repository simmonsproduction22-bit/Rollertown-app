"use client";
import { useEffect, useState } from "react";

const THEMES = ["dark", "light", "system"] as const;
type Theme = (typeof THEMES)[number];
const LABEL: Record<Theme, string> = { dark: "Dark", light: "Light", system: "Match device" };

/** One button that steps through Dark → Light → Match device. Saved per device in a cookie. */
export function ThemeSwitch({ className = "" }: { className?: string }) {
  const [theme, setTheme] = useState<Theme>("dark");
  useEffect(() => {
    const t = document.documentElement.getAttribute("data-theme") as Theme | null;
    if (t && THEMES.includes(t)) setTheme(t);
  }, []);
  const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  return (
    <button
      type="button" data-theme-switch
      aria-label={`Theme: ${LABEL[theme]}. Switch to ${LABEL[next]}.`}
      onClick={() => {
        document.documentElement.setAttribute("data-theme", next);
        document.cookie = `gp_theme=${next}; path=/; max-age=31536000; samesite=lax`;
        setTheme(next);
      }}
      className={`min-h-9 rounded-lg border border-line px-2.5 text-xs font-semibold text-muted hover:text-fg ${className}`}
    >
      {LABEL[theme]}
    </button>
  );
}
