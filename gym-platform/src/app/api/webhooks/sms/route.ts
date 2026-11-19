import { NextResponse, type NextRequest } from "next/server";
import { webhookGymCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { log } from "@/lib/log";
import { AppError } from "@/lib/result";
import { receiveSms } from "@/lib/services/comms";

/** Twilio inbound SMS → two-way inbox. ?gym=<slug>. Verifies X-Twilio-Signature when configured. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await webhookGymCtx(req.nextUrl.searchParams.get("gym"), check.params.To);
  if (!ctx) return new NextResponse("Unknown gym, or this number belongs to another gym: check ?gym= in the Twilio webhook URL", { status: 404 });
  try {
    const p = check.params;
    await receiveSms(ctx, p.From ?? "", p.Body ?? "", { messageSid: p.MessageSid || null, media: Number(p.NumMedia || 0) });
  } catch (e) {
    // A message we can't use (e.g. from a short code): accept it so it isn't resent. Anything else is a real error.
    if (!(e instanceof AppError)) throw e;
    log.warn("sms.inbound_rejected", { why: e.message });
  }
  return new NextResponse("<Response/>", { headers: { "Content-Type": "text/xml" } });
}
