import { NextResponse, type NextRequest } from "next/server";
import { publicCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { log } from "@/lib/log";
import { AppError } from "@/lib/result";
import { receiveSms } from "@/lib/services/comms";

/** Twilio inbound SMS → two-way inbox. ?gym=<slug>. Verifies X-Twilio-Signature when configured. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  const ctx = await publicCtx(req.nextUrl.searchParams.get("gym") ?? "demo-mma");
  try {
    await receiveSms(ctx, check.params.From ?? "", check.params.Body ?? "");
  } catch (e) {
    // A message we can't use (e.g. from a short code): accept it so it isn't resent. Anything else is a real error.
    if (!(e instanceof AppError)) throw e;
    log.warn("sms.inbound_rejected", { why: e.message });
  }
  return new NextResponse("<Response/>", { headers: { "Content-Type": "text/xml" } });
}
