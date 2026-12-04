/**
 * A gym's own look: its accent color as CSS variables, plus initials to show
 * when it has no logo. Pages spread `brandProps(color)` on a wrapper so
 * `bg-brand`, `border-brand` and `text-brand-ink` pick up the gym's color.
 *
 * An accent that works as a button fill often can't be read as text (brass on
 * white, navy on black), so two extra shades are worked out: the accent
 * lightened until it reads on the dark theme, and darkened until it reads on
 * the light theme (WCAG AA, 4.5:1). globals.css picks between them.
 */

type Rgb = readonly [number, number, number];

const DARK_SURFACE: Rgb = [30, 30, 36];     // --raised, dark theme (the lightest dark background)
const LIGHT_SURFACE: Rgb = [244, 244, 245]; // --raised, light theme (the darkest light background)
const AA = 4.5;

function parseHex(hex: string | null | undefined): Rgb | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? "");
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance([r, g, b]: Rgb): number {
  const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two colors, 1 to 21. */
export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Moves a color toward white or black, a step at a time, until it reads on `surface`. */
function readableOn(color: Rgb, surface: Rgb, toward: 0 | 255): Rgb {
  for (let t = 0; t <= 1.0001; t += 0.04) {
    const c = color.map((v) => Math.round(v + (toward - v) * t)) as unknown as Rgb;
    if (contrast(c, surface) >= AA) return c;
  }
  return [toward, toward, toward];
}

const css = (c: Rgb) => c.join(" ");

/** "#d9a441" → the CSS variables for that accent. Bad input → {} (keeps the default accent). */
export function brandVars(hex: string | null | undefined): Record<string, string> {
  const c = parseHex(hex);
  if (!c) return {};
  // Text on a filled accent button: whichever of near-black and white reads better.
  const fg: Rgb = contrast(c, [17, 17, 17]) >= contrast(c, [255, 255, 255]) ? [17, 17, 17] : [255, 255, 255];
  return {
    "--brand": css(c), "--brand-fg": css(fg),
    "--brand-ink-on-dark": css(readableOn(c, DARK_SURFACE, 255)),
    "--brand-ink-on-light": css(readableOn(c, LIGHT_SURFACE, 0)),
  };
}

/** Props for the element that wraps a gym-branded page. No-op for a missing or bad color. */
export function brandProps(hex: string | null | undefined): { style?: Record<string, string>; "data-brand"?: "" } {
  const vars = brandVars(hex);
  return Object.keys(vars).length ? { style: vars, "data-brand": "" } : {};
}

export const gymInitials = (name: string): string =>
  name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "G";
