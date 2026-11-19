import "server-only";
import type { Ctx } from "@/lib/services/context";
import { normalizePhone } from "@/lib/domain/contact-rules";
import { missedCallSettings } from "@/lib/domain/settings";
import { env } from "@/lib/env";
import { recordCall, saveVoicemail } from "@/lib/services/calls";
import { isAnsweredDialStatus, twimlEmpty, twimlForward, twimlSayAndHangUp, twimlVoicemail } from "./twiml";

const base = () => env.appUrl.replace(/\/$/, "");
const sorry = (ctx: Ctx) => {
  const s = missedCallSettings(ctx.gym.settings);
  if (s.voicemail_enabled) return `Thanks for calling ${ctx.gym.name}. Sorry we can't pick up right now. Please leave a message after the tone, and press pound or hang up when you're done.`;
  return `Thanks for calling ${ctx.gym.name}. Sorry we can't pick up right now.${s.text_back_enabled ? " We'll text you at this number in a moment." : " Please try again soon."}`;
};
/** What a missed caller hears: a voicemail prompt when that's on, otherwise a message and goodbye. */
const missedTwiml = (ctx: Ctx) => missedCallSettings(ctx.gym.settings).voicemail_enabled
  ? twimlVoicemail(sorry(ctx), `${base()}/api/webhooks/voice/voicemail?gym=${encodeURIComponent(ctx.gym.slug)}`)
  : twimlSayAndHangUp(sorry(ctx));

/**
 * Incoming call to the gym's Twilio number. With a forwarding number set, ring
 * it and decide afterwards (afterDial). Without one, every call is missed.
 */
export async function onIncomingCall(ctx: Ctx, p: Record<string, string>): Promise<string> {
  const s = missedCallSettings(ctx.gym.settings);
  const forward = normalizePhone(s.forward_to);
  if (forward) {
    const action = `${base()}/api/webhooks/voice/after-dial?gym=${encodeURIComponent(ctx.gym.slug)}`;
    return twimlForward(forward, s.ring_seconds, action);
  }
  await recordCall(ctx, { provider: "twilio", callSid: p.CallSid, from: p.From ?? null, to: p.To ?? null, outcome: "missed", dialStatus: "not-forwarded" });
  return missedTwiml(ctx);
}

/** Twilio's <Dial action>: DialCallStatus is completed/answered when someone picked up; busy, no-answer, failed or canceled otherwise. */
export async function onDialFinished(ctx: Ctx, p: Record<string, string>): Promise<string> {
  const answered = isAnsweredDialStatus(p.DialCallStatus);
  await recordCall(ctx, { provider: "twilio", callSid: p.CallSid, from: p.From ?? null, to: p.To ?? null, outcome: answered ? "answered" : "missed", dialStatus: p.DialCallStatus ?? null });
  return answered ? twimlEmpty() : missedTwiml(ctx);
}

/** Twilio's <Record action>: the caller left a message. */
export async function onVoicemail(ctx: Ctx, p: Record<string, string>): Promise<string> {
  await saveVoicemail(ctx, { callSid: p.CallSid ?? "", url: p.RecordingUrl ?? "", seconds: Number(p.RecordingDuration || 0) });
  return twimlSayAndHangUp("Thanks, we got your message. Goodbye.");
}
