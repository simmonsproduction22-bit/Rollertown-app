import { ImageResponse } from "next/og";
import { getSession } from "@/lib/auth/session";
import { brandVars, gymInitials } from "@/lib/domain/brand";
import { loadGym } from "@/lib/services/context";

export const dynamic = "force-dynamic";
const SIZES = [180, 192, 512];

/** Home-screen icon for the member app: the gym's initials in white on black, underlined in its accent color. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const size = SIZES.includes(Number(url.searchParams.get("size"))) ? Number(url.searchParams.get("size")) : 192;
  const pad = url.searchParams.get("pad") === "1";
  const s = await getSession();
  const gym = s ? await loadGym(s.store, s.gymId) : null;
  const vars = brandVars(gym?.brand_color);
  const accent = vars["--brand"] ? `rgb(${vars["--brand"].split(" ").join(",")})` : "#d72f24";
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", background: "#000", color: "#fff", fontSize: size * (pad ? 0.32 : 0.42), fontWeight: 900, letterSpacing: -size * 0.01 }}>
      <div style={{ display: "flex", lineHeight: 1 }}>{gymInitials(gym?.name ?? "Gym")}</div>
      <div style={{ display: "flex", width: size * (pad ? 0.3 : 0.4), height: size * 0.045, marginTop: size * 0.05, background: accent }} />
    </div>,
    { width: size, height: size, headers: { "cache-control": "private, max-age=300" } },
  );
}
