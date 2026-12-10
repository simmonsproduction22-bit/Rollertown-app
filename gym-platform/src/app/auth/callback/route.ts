import { NextResponse, type NextRequest } from "next/server";
import { safeNext } from "@/lib/auth/safe-next";
import { homeFor } from "@/lib/auth/roles";
import { getSession } from "@/lib/auth/session";
import { supabaseForUser } from "@/lib/supabase/server";

/** Exchanges the sign-in link's code for a session cookie, then sends each person to their own home (or `next`, same-site only). */
export async function GET(req: NextRequest) {
  const code = req.nextUrl.searchParams.get("code");
  const to = (path: string) => NextResponse.redirect(new URL(path, req.url));
  if (!code) return to("/login?err=link");
  const { error } = await (await supabaseForUser()).auth.exchangeCodeForSession(code);
  // Most common cause: the link was opened in a different browser or app than the one that asked for it, or it expired.
  if (error) return to("/login?err=link");
  const next = req.nextUrl.searchParams.get("next");
  if (next) return to(safeNext(next));
  const session = await getSession();
  return to(session ? homeFor(session.role) : "/login?err=norole");
}
