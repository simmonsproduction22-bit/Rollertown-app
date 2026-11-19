import { NextResponse, type NextRequest } from "next/server";
import { authorize } from "@/lib/auth/session";
import { ctxFor } from "@/lib/ctx";
import { recoveryCsv } from "@/lib/services/recovery";
import { fail } from "@/lib/result";

/** CSV of payments staff recorded against billing issues (?from=YYYY-MM-DD&to=YYYY-MM-DD). Owners and managers only. */
export async function GET(req: NextRequest) {
  let ctx;
  try {
    ctx = await ctxFor(await authorize("reports.view"));
  } catch (e) {
    return NextResponse.json(fail(e), { status: 403 });
  }
  try {
    const q = req.nextUrl.searchParams;
    const r = await recoveryCsv(ctx, { from: q.get("from") ?? "", to: q.get("to") ?? "" });
    return new NextResponse(r.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${r.fileName}"`, "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json(fail(e), { status: 400 });
  }
}
