import { NextResponse, type NextRequest } from "next/server";
import { authorize } from "@/lib/auth/session";
import { ctxFor } from "@/lib/ctx";
import { env } from "@/lib/env";
import { log } from "@/lib/log";
import { fail } from "@/lib/result";
import { TWILIO_RECORDING_URL } from "@/lib/services/calls";

/**
 * Plays a caller's voicemail to desk staff. The recording stays in Twilio; the
 * server fetches it with its own Twilio credentials, which never reach the
 * browser, and only from api.twilio.com under this deployment's account.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  let url: string;
  try {
    const ctx = await ctxFor(await authorize("leads.manage"));
    const call = await ctx.store.get("call_events", (await params).id);
    if (!call || call.gym_id !== ctx.gym.id || !call.voicemail_url) return NextResponse.json({ success: false, error: "Not found" }, { status: 404 });
    url = call.voicemail_url;
  } catch (e) {
    return NextResponse.json(fail(e), { status: 403 });
  }
  if (!env.twilioSid || !env.twilioToken) return new NextResponse("Playing voicemail needs the server's Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN).", { status: 501 });
  if (!TWILIO_RECORDING_URL.test(url) || !url.includes(`/Accounts/${env.twilioSid}/`)) return new NextResponse("This recording isn't on this server's Twilio account.", { status: 404 });
  // An API key if one is set (Twilio's recommendation for media), else the account's auth token.
  const user = env.twilioApiKeySid && env.twilioApiKeySecret ? `${env.twilioApiKeySid}:${env.twilioApiKeySecret}` : `${env.twilioSid}:${env.twilioToken}`;
  const res = await fetch(`${url}.mp3`, { headers: { Authorization: `Basic ${Buffer.from(user).toString("base64")}` } });
  if (!res.ok || !res.body) {
    log.warn("voicemail.fetch_failed", { status: res.status });
    return new NextResponse("Couldn't get the recording from Twilio.", { status: 502 });
  }
  return new NextResponse(res.body, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "private, no-store" } });
}
