import { ImageResponse } from "next/og";
import { getSession } from "@/lib/auth/session";
import { brandVars, gymInitials } from "@/lib/domain/brand";
import { loadGym } from "@/lib/services/context";

export const dynamic = "force-dynamic";
const SIZES = [180, 192, 512];

/** Home-screen icon for the member app: the gym's initials on its accent color. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const size = SIZES.includes(Number(url.searchParams.get("size"))) ? Number(url.searchParams.get("size")) : 192;
  const pad = url.searchParams.get("pad") === "1";
  const s = await getSession();
  const gym = s ? await loadGym(s.store, s.gymId) : null;
  const vars = brandVars(gym?.brand_color);
  const bg = vars["--brand"] ? `rgb(${vars["--brand"].split(" ").join(",")})` : "#e11d48";
  const fg = vars["--brand-fg"] ? `rgb(${vars["--brand-fg"].split(" ").join(",")})` : "#ffffff";
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: bg, color: fg, fontSize: size * (pad ? 0.34 : 0.44), fontWeight: 900, letterSpacing: -size * 0.01 }}>
      {gymInitials(gym?.name ?? "Gym")}
    </div>,
    { width: size, height: size, headers: { "cache-control": "private, max-age=300" } },
  );
}
