import { NextResponse, type NextRequest } from "next/server";
import { webhookGymCtx } from "@/lib/ctx";
import { verifyTwilioRequest } from "@/lib/integrations/twilio/webhook";
import { smsDeliveryUpdate } from "@/lib/services/sms-status";

/** Twilio StatusCallback for texts the app sent: delivered, undelivered or failed. */
export async function POST(req: NextRequest) {
  const check = await verifyTwilioRequest(req);
  if (!check.ok) return new NextResponse(check.reason, { status: check.status });
  // For a sent text, From is the gym's number.
  const ctx = await webhookGymCtx(req.nextUrl.searchParams.get("gym"), check.params.From);
  if (!ctx) return new NextResponse("Unknown gym", { status: 404 });
  const p = check.params;
  await smsDeliveryUpdate(ctx, { sid: p.MessageSid ?? p.SmsSid ?? "", status: p.MessageStatus ?? p.SmsStatus ?? "", errorCode: p.ErrorCode || null });
  return new NextResponse(null, { status: 204 });
}
