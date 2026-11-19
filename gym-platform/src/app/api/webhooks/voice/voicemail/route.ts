import { NextResponse, type NextRequest } from "next/server";
import { webhookGymCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { onVoicemail } from "@/lib/integrations/twilio/voice";
import { twimlSayAndHangUp } from "@/lib/integrations/twilio/twiml";
import { log } from "@/lib/log";
import { AppError } from "@/lib/result";

/** Twilio <Record action> callback: the caller left a voicemail after a missed call. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await webhookGymCtx(req.nextUrl.searchParams.get("gym"), check.params.To);
  if (!ctx) return new NextResponse("Unknown gym, or this number belongs to another gym: check ?gym= in the Twilio webhook URL", { status: 404 });
  try {
    return new NextResponse(await onVoicemail(ctx, check.params), { headers: { "Content-Type": "text/xml" } });
  } catch (e) {
    // The caller is still on the line: say goodbye either way.
    if (!(e instanceof AppError)) throw e;
    log.warn("voicemail.rejected", { why: e.message });
    return new NextResponse(twimlSayAndHangUp("Thanks for calling. Goodbye."), { headers: { "Content-Type": "text/xml" } });
  }
}
