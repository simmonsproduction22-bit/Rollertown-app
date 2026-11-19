import { NextResponse, type NextRequest } from "next/server";
import { publicCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { onDialFinished } from "@/lib/integrations/twilio/voice";

/** Twilio <Dial action> callback: records the call as answered or missed and texts back missed callers. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await publicCtx(req.nextUrl.searchParams.get("gym") ?? "demo-mma");
  return new NextResponse(await onDialFinished(ctx, check.params), { headers: { "Content-Type": "text/xml" } });
}
