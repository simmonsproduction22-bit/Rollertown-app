import { NextResponse, type NextRequest } from "next/server";
import { publicCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { onIncomingCall } from "@/lib/integrations/twilio/voice";

/** Twilio "A call comes in" webhook for the gym's number. ?gym=<slug>. See docs/MISSED_CALLS_SETUP.md. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await publicCtx(req.nextUrl.searchParams.get("gym") ?? "demo-mma");
  return new NextResponse(await onIncomingCall(ctx, check.params), { headers: { "Content-Type": "text/xml" } });
}
