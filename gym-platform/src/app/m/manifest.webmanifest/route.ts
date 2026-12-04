import { getSession } from "@/lib/auth/session";
import { loadGym } from "@/lib/services/context";

export const dynamic = "force-dynamic";

/** Install details for the member app, named and colored for the member's own gym. */
export async function GET() {
  const s = await getSession();
  const gym = s ? await loadGym(s.store, s.gymId) : null;
  const name = gym?.name ?? "My Gym";
  return Response.json({
    name, short_name: name.slice(0, 12), description: `Book classes, check in and pay at ${name}.`,
    id: "/m", start_url: "/m", scope: "/", display: "standalone", orientation: "portrait",
    background_color: "#0a0a0c", theme_color: "#0a0a0c",
    icons: [192, 512].flatMap((size) => [
      { src: `/m/icon?size=${size}`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" },
      { src: `/m/icon?size=${size}&pad=1`, sizes: `${size}x${size}`, type: "image/png", purpose: "maskable" },
    ]),
  }, { headers: { "content-type": "application/manifest+json", "cache-control": "private, max-age=300" } });
}
