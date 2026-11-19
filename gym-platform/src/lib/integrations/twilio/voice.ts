import "server-only";
import type { Ctx } from "@/lib/services/context";
import { normalizePhone } from "@/lib/domain/contact-rules";
import { missedCallSettings } from "@/lib/domain/settings";
import { env } from "@/lib/env";
import { recordCall } from "@/lib/services/calls";
import { isAnsweredDialStatus, twimlEmpty, twimlForward, twimlSayAndHangUp } from "./twiml";

const sorry = (ctx: Ctx) => {
  const s = missedCallSettings(ctx.gym.settings);
  return `Thanks for calling ${ctx.gym.name}. Sorry we can't pick up right now.${s.text_back_enabled ? " We'll text you at this number in a moment." : " Please try again soon."}`;
};

/**
 * Incoming call to the gym's Twilio number. With a forwarding number set, ring
 * it and decide afterwards (afterDial). Without one, every call is missed.
 */
export async function onIncomingCall(ctx: Ctx, p: Record<string, string>): Promise<string> {
  const s = missedCallSettings(ctx.gym.settings);
  const forward = normalizePhone(s.forward_to);
  if (forward) {
    const action = `${env.appUrl.replace(/\/$/, "")}/api/webhooks/voice/after-dial?gym=${encodeURIComponent(ctx.gym.slug)}`;
    return twimlForward(forward, s.ring_seconds, action);
  }
  await recordCall(ctx, { provider: "twilio", callSid: p.CallSid, from: p.From ?? null, to: p.To ?? null, outcome: "missed", dialStatus: "not-forwarded" });
  return twimlSayAndHangUp(sorry(ctx));
}

/** Twilio's <Dial action>: DialCallStatus is completed/answered when someone picked up; busy, no-answer, failed or canceled otherwise. */
export async function onDialFinished(ctx: Ctx, p: Record<string, string>): Promise<string> {
  const answered = isAnsweredDialStatus(p.DialCallStatus);
  await recordCall(ctx, { provider: "twilio", callSid: p.CallSid, from: p.From ?? null, to: p.To ?? null, outcome: answered ? "answered" : "missed", dialStatus: p.DialCallStatus ?? null });
  return answered ? twimlEmpty() : twimlSayAndHangUp(sorry(ctx));
}
