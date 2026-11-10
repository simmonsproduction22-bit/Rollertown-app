import { NextResponse, type NextRequest } from "next/server";
import { authorize } from "@/lib/auth/session";
import { ctxFor } from "@/lib/ctx";
import { migrationLetter } from "@/lib/services/card-migrations";
import { fail } from "@/lib/result";

/** Download the card transfer request letter (?id=<migration id>). Owners and managers only. */
export async function GET(req: NextRequest) {
  try {
    const ctx = await ctxFor(await authorize("import.run"));
    const r = await migrationLetter(ctx, req.nextUrl.searchParams.get("id") ?? "");
    return new NextResponse(r.text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `attachment; filename="${r.fileName}"`, "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json(fail(e), { status: 403 });
  }
}
