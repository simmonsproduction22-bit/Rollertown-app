/**
 * A gym's own look: its accent color as CSS variables, plus initials to show
 * when it has no logo. Pages wrap their content in `style={brandVars(color)}`
 * so `text-brand` / `bg-brand` pick up the gym's color instead of the default.
 */

/** "#e11d48" → { "--brand": "225 29 72", "--brand-fg": readable text color }. Bad input → {} (keeps the default). */
export function brandVars(hex: string | null | undefined): Record<string, string> {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return {};
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return { "--brand": `${r} ${g} ${b}`, "--brand-fg": lum > 0.6 ? "17 17 17" : "255 255 255" };
}

export const gymInitials = (name: string): string =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "G";
