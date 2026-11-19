import { NextResponse, type NextRequest } from "next/server";
import { webhookGymCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { onIncomingCall } from "@/lib/integrations/twilio/voice";

/** Twilio "A call comes in" webhook for the gym's number. ?gym=<slug>. See docs/MISSED_CALLS_SETUP.md. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await webhookGymCtx(req.nextUrl.searchParams.get("gym"), check.params.To);
  if (!ctx) return new NextResponse("Unknown gym, or this number belongs to another gym: check ?gym= in the Twilio webhook URL", { status: 404 });
  return new NextResponse(await onIncomingCall(ctx, check.params), { headers: { "Content-Type": "text/xml" } });
}
