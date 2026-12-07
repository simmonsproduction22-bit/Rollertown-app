import { describe, expect, it } from "vitest";
import { brandProps, brandVars, contrast, gymInitials } from "@/lib/domain/brand";

const rgb = (s: string) => s.split(" ").map(Number) as unknown as readonly [number, number, number];

describe("gym branding", () => {
  it("turns an accent into CSS variables with a readable button text color", () => {
    const brass = brandVars("#d9a441");
    expect(brass["--brand"]).toBe("217 164 65");
    expect(brass["--brand-fg"]).toBe("17 17 17"); // dark text on brass
    expect(brandVars("#1f3a8a")["--brand-fg"]).toBe("255 255 255"); // white text on navy
  });

  it("gives every accent a text shade that passes AA on both themes", () => {
    for (const hex of ["#d9a441", "#1f3a8a", "#e11d48", "#000000", "#ffffff", "#0f766e", "#facc15"]) {
      const v = brandVars(hex);
      expect(contrast(rgb(v["--brand-ink-on-dark"]), [30, 30, 36]), `${hex} on dark`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb(v["--brand-ink-on-light"]), [244, 244, 245]), `${hex} on light`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(rgb(v["--brand"]), rgb(v["--brand-fg"])), `${hex} button text`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("leaves an accent that already reads alone", () => {
    expect(brandVars("#d9a441")["--brand-ink-on-dark"]).toBe("217 164 65");
  });

  it("ignores bad colors and builds initials", () => {
    expect(brandVars("red")).toEqual({});
    expect(brandProps(null)).toEqual({});
    expect(brandProps("#d9a441")["data-brand"]).toBe("");
    expect(gymInitials("Fortis MMA")).toBe("FM");
    expect(gymInitials("")).toBe("G");
  });
});
