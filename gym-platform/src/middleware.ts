import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

/**
 * Keeps people signed in. Pages can read the sign-in cookie but can't save a
 * renewed one, so without this step staff would be signed out about an hour
 * after signing in. This runs before every page, renews the session when it
 * is close to expiring, and saves the new cookie on the way out.
 * Demo mode (no database keys) has no session to renew.
 */
export async function middleware(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (process.env.DEMO_MODE === "true" || !url || !key) return NextResponse.next({ request });
  let response = NextResponse.next({ request });
  const supabase = createServerClient(url, key, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (list) => {
        list.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  await supabase.auth.getUser();
  return response;
}

export const config = {
  // Everything except static files, images, the service worker and server-to-server endpoints.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|sw.js|manifest|brand/|api/|.*\\.(?:png|jpg|jpeg|svg|webp|ico|css|js|map)$).*)"],
};
