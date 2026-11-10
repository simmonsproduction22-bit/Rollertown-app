import { NextResponse, type NextRequest } from "next/server";
import { authorize } from "@/lib/auth/session";
import { ctxFor } from "@/lib/ctx";
import { payoutCsv } from "@/lib/services/payouts";
import { fail } from "@/lib/result";

/** CSV of one paid period (?period=<id>) or of all outstanding balances (?outstanding=1). Owners and managers only. */
export async function GET(req: NextRequest) {
  try {
    const ctx = await ctxFor(await authorize("payouts.manage"));
    const period = req.nextUrl.searchParams.get("period");
    const r = await payoutCsv(ctx, period ? { periodId: period } : { outstanding: true });
    return new NextResponse(r.csv, { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${r.fileName}"`, "Cache-Control": "no-store" } });
  } catch (e) {
    return NextResponse.json(fail(e), { status: 403 });
  }
}
