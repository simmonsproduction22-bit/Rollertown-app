/**
 * Missed calls: record every call the phone webhook sees (and missed calls
 * staff log by hand), text the caller back once, and track the call-back.
 *
 * Text-back rules, in order (the first that applies wins):
 * - caller ID hidden → nothing to text
 * - text-back off in the gym's settings → not texted
 * - caller opted out (replied STOP) → skipped
 * - this number was already texted back in the last 12 hours → skipped
 * - sending switched off on the server (OUTREACH_SEND_ENABLED) → recorded as not sent
 * - otherwise the text goes out, into the caller's conversation in the inbox
 */
import { z } from "zod";
import type { CallEvent, CallOutcome, Lead } from "@/lib/data/types";
import { fillSimple, formatPhone, isQuietHours, leadDisplayName, normalizePhone, samePhone } from "@/lib/domain/contact-rules";
import { missedCallSettings, quietHours } from "@/lib/domain/settings";
import { env } from "@/lib/env";
import { sendSms } from "@/lib/messaging/sms";
import { gymSmsFrom, smsStatusCallback } from "./sms-from";
import { AppError } from "@/lib/result";
import { SPAM_REASON, addLeadActivity, createLead, findLostLead, findOpenLead, isOpenLead, reopenLostLead, moveLead, recordLeadContact, startAutomations, textBlockedReason, threadFor } from "./comms";
import { audit, mustGet, type Ctx } from "./context";
import { alertStaff } from "./staff-alerts";

export const TEXT_BACK_COOLDOWN_HOURS = 12;

export interface RecordCallInput {
  provider: "twilio" | "manual";
  callSid?: string | null;
  from: string | null;
  to?: string | null;
  outcome: "missed" | "answered";
  dialStatus?: string | null;
  /** Manual entry: the caller's name if staff know it. */
  name?: { first: string; last?: string | null } | null;
  notes?: string | null;
}

export async function recordCall(ctx: Ctx, input: RecordCallInput): Promise<CallEvent> {
  const sid = input.callSid?.trim() || null;
  if (sid) {
    // Providers retry webhooks; a call is recorded (and texted back) once.
    const dup = await ctx.store.first("call_events", { where: { gym_id: ctx.gym.id, provider_call_sid: sid } });
    if (dup) return dup;
  }
  const from = normalizePhone(input.from);
  const now = ctx.now().toISOString();
  const [members] = await Promise.all([ctx.store.list("members", { where: { gym_id: ctx.gym.id } })]);
  const member = from ? members.find((m) => samePhone(m.phone, from)) ?? null : null;
  let lead: Lead | null = !member && from ? await findOpenLead(ctx, { phone: from }) : null;
  const knownSpam = !member && !lead && from ? (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id, phone: from } })).some((l) => l.stage === "lost" && l.lost_reason === SPAM_REASON) : false;

  const base = {
    gym_id: ctx.gym.id, provider: input.provider, provider_call_sid: sid, from_phone: from, to_phone: normalizePhone(input.to) ?? input.to ?? null,
    outcome: input.outcome, dial_status: input.dialStatus ?? null, member_id: member?.id ?? null, notes: input.notes?.trim().slice(0, 1000) || null, created_at: now,
  };
  if (input.outcome === "answered") {
    return ctx.store.insert("call_events", { ...base, lead_id: lead?.id ?? null, thread_id: null, text_back_status: "none", text_back_note: null, followup_status: "not_needed", callback_attempts: 0, last_outcome: null, handled_by: null, handled_by_label: null, handled_at: null });
  }

  if (knownSpam) {
    return ctx.store.insert("call_events", { ...base, lead_id: null, thread_id: null, text_back_status: "skipped", text_back_note: "This number was marked as spam.", followup_status: "not_needed", callback_attempts: 0, last_outcome: "spam", handled_by: null, handled_by_label: null, handled_at: null });
  }
  // Someone we'd marked lost is calling again: bring their lead back rather than start a new one.
  if (!member && !lead && from) {
    const lost = await findLostLead(ctx, from);
    if (lost) lead = await reopenLostLead(ctx, lost, "they called again");
  }
  // A missed call from someone we don't know is a lead (no welcome sequence: the text-back is the first touch).
  let createdLead = false;
  if (!member && !lead && from) {
    lead = await createLead(ctx, { firstName: input.name?.first || "Unknown", lastName: input.name?.last || undefined, phone: from, source: "missed_call" }, { trigger: null });
    createdLead = true;
  }
  if (lead) {
    await addLeadActivity(ctx, lead.id, "missed_call", { body: `Missed call${input.dialStatus ? ` (${input.dialStatus.replace(/-/g, " ")})` : ""}.${base.notes ? ` ${base.notes}` : ""}` });
    if (!createdLead) await ctx.store.update("leads", lead.id, { next_follow_up_at: now });
  }
  const thread = member ? await threadFor(ctx, { memberId: member.id }) : lead ? await threadFor(ctx, { leadId: lead.id }) : null;
  const tb = await textBack(ctx, { from, threadId: thread?.id ?? null, firstName: member?.first_name ?? (lead && lead.first_name !== "Unknown" ? lead.first_name : null) });
  const call = await ctx.store.insert("call_events", { ...base, lead_id: lead?.id ?? null, thread_id: thread?.id ?? null, text_back_status: tb.status, text_back_note: tb.note, followup_status: "open", callback_attempts: 0, last_outcome: null, handled_by: null, handled_by_label: null, handled_at: null });
  if (createdLead && lead) await startAutomations(ctx, "missed_call", { leadId: lead.id });
  // A call staff logged by hand doesn't need an alert; one from the phone system does.
  if (input.provider === "twilio") {
    const who = member ? `${member.first_name} ${member.last_name}`.trim() + " (member)" : lead ? leadDisplayName(lead) : "Hidden caller ID";
    await alertStaff(ctx, "missed_call", { who, detail: from ? `${formatPhone(from)}${tb.status === "sent" ? ", texted back" : ""}` : "no number to call back", path: lead ? `/app/leads/${lead.id}` : "/app/messages?tab=calls", refId: call.id, assignedTo: lead?.assigned_user_id });
  }
  return call;
}

export const TWILIO_RECORDING_URL = /^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/AC[0-9a-f]{32}\/Recordings\/RE[0-9a-f]{32}$/i;
export const voicemailLength = (s: number | null) => `${Math.floor((s ?? 0) / 60)}:${String((s ?? 0) % 60).padStart(2, "0")}`;

/**
 * A missed caller left a voicemail (Twilio <Record action>). Only a Twilio
 * recording URL is kept, since the app later fetches it with its Twilio
 * credentials. Retries are ignored.
 */
export async function saveVoicemail(ctx: Ctx, a: { callSid: string; url: string; seconds: number }): Promise<CallEvent> {
  const url = a.url.trim().replace(/\.(mp3|wav)$/i, "");
  if (!TWILIO_RECORDING_URL.test(url)) throw new AppError("Not a Twilio recording link.", 400, "BAD_RECORDING");
  const call = a.callSid ? await ctx.store.first("call_events", { where: { gym_id: ctx.gym.id, provider_call_sid: a.callSid } }) : null;
  if (!call) throw new AppError("No call found for this voicemail.", 404, "NOT_FOUND");
  if (call.voicemail_url) return call;
  const seconds = Number.isFinite(a.seconds) && a.seconds > 0 ? Math.round(a.seconds) : 0;
  // Twilio doesn't document what it sends for silence; a 0-second message isn't worth listing.
  if (seconds === 0) throw new AppError("Empty voicemail.", 400, "EMPTY_RECORDING");
  const updated = await ctx.store.update("call_events", call.id, { voicemail_url: url, voicemail_seconds: seconds });
  if (call.lead_id) await addLeadActivity(ctx, call.lead_id, "missed_call", { body: `Left a voicemail (${voicemailLength(seconds)}).` });
  return updated;
}

async function textBack(ctx: Ctx, a: { from: string | null; threadId: string | null; firstName: string | null }): Promise<{ status: CallEvent["text_back_status"]; note: string | null }> {
  const settings = missedCallSettings(ctx.gym.settings);
  if (!a.from || !a.threadId) return { status: "none", note: "Caller ID hidden: no number to text." };
  if (!settings.text_back_enabled) return { status: "none", note: "Text-back is off." };
  const thread = await mustGet(ctx, "message_threads", a.threadId);
  const blocked = await textBlockedReason(ctx, thread);
  if (blocked) return { status: "skipped", note: blocked };
  const since = new Date(ctx.now().getTime() - TEXT_BACK_COOLDOWN_HOURS * 3_600_000).toISOString();
  const recent = (await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, from_phone: a.from } }))
    .some((c) => c.created_at >= since && (c.text_back_status === "sent" || c.text_back_status === "not_sent"));
  if (recent) return { status: "skipped", note: `Already texted this number in the last ${TEXT_BACK_COOLDOWN_HOURS} hours.` };

  // During quiet hours the gym is closed: an after-hours message, if the gym wrote one.
  const afterHours = settings.text_back_after_hours && isQuietHours(ctx.now(), ctx.gym.timezone, quietHours(ctx.gym.settings));
  const body = fillSimple(afterHours ? settings.text_back_after_hours! : settings.text_back, { gym_name: ctx.gym.name, first_name: a.firstName ?? "there" });
  const now = ctx.now().toISOString();
  const record = (status: string, providerId: string | null) => ctx.store.insert("messages", { gym_id: ctx.gym.id, thread_id: thread.id, direction: "outbound", channel: "sms", body, status, provider_id: providerId, sent_by_user: null, automation_id: null, created_at: now });
  if (!env.outreachSendEnabled) {
    await record("not_sent", null);
    await ctx.store.update("message_threads", thread.id, { last_message_at: now });
    return { status: "not_sent", note: "Sending is turned off on this server (OUTREACH_SEND_ENABLED)." };
  }
  const r = await sendSms(thread.contact_phone!, body, await gymSmsFrom(ctx.store, ctx.gym.id), smsStatusCallback(ctx));
  await record(r.status === "failed" ? "failed" : "sent", r.providerId || null);
  await ctx.store.update("message_threads", thread.id, { last_message_at: now });
  return r.status === "failed" ? { status: "failed", note: r.error ?? "The text failed to send." } : { status: "sent", note: null };
}

// --- Call-backs ---------------------------------------------------------------
/** Matches the lost reason in the pipeline. */
export { SPAM_REASON } from "./comms";
export const CALL_OUTCOME_LABEL: Record<CallOutcome, string> = {
  reached: "Reached them", no_answer: "No answer", voicemail: "Left a voicemail", texted: "Texted them", not_needed: "No call-back needed", spam: "Spam / wrong number",
};

const callbackSchema = z.object({
  callId: z.string().uuid(),
  outcome: z.enum(["reached", "no_answer", "voicemail", "texted", "not_needed", "spam"]),
  notes: z.string().trim().max(1000).optional(),
});

/** Staff called (or texted) the person back. Reached or not-needed closes it; anything else keeps it on the list. */
export async function logCallback(ctx: Ctx, input: z.input<typeof callbackSchema>): Promise<CallEvent> {
  const a = callbackSchema.parse(input);
  const call = await mustGet(ctx, "call_events", a.callId);
  if (call.outcome !== "missed") throw new AppError("Only missed calls need a call-back.", 400, "NOT_MISSED");
  const followup = a.outcome === "reached" ? "done" : a.outcome === "not_needed" || a.outcome === "spam" ? "not_needed" : "attempted";
  const notes = a.notes ? [call.notes, a.notes].filter(Boolean).join("\n") : call.notes;
  const updated = await ctx.store.update("call_events", call.id, {
    followup_status: followup, last_outcome: a.outcome, callback_attempts: call.callback_attempts + (a.outcome === "not_needed" || a.outcome === "spam" ? 0 : 1),
    handled_by: ctx.actor.userId, handled_by_label: ctx.actor.label, handled_at: ctx.now().toISOString(), notes,
  });
  if (call.lead_id && a.outcome === "spam") {
    // A lead that only exists because of this call is closed as spam, so it leaves the to-do list and pipeline.
    // Calls from that number afterwards are recorded but not texted back or alerted.
    const lead = await ctx.store.get("leads", call.lead_id);
    if (lead && isOpenLead(lead) && lead.source === "missed_call") await moveLead(ctx, { leadId: lead.id, stage: "lost", lostReason: SPAM_REASON });
  } else if (call.lead_id && a.outcome !== "not_needed") {
    const lead = await ctx.store.get("leads", call.lead_id);
    if (lead) await recordLeadContact(ctx, lead.id, a.outcome === "texted" ? "text" : "call", { outcome: a.outcome, body: a.notes ?? null, nextFollowUpAt: followup === "done" ? null : undefined });
  }
  await audit(ctx, "call.callback", "call_events", call.id, { outcome: a.outcome });
  return updated;
}

export const manualCallSchema = z.object({
  phone: z.string().trim().min(7, "Enter the caller's number"),
  firstName: z.string().trim().max(60).optional(),
  lastName: z.string().trim().max(60).optional(),
  notes: z.string().trim().max(1000).optional(),
});

/** Front desk saw a missed call on the desk phone (no phone integration needed). */
export async function logMissedCall(ctx: Ctx, input: z.input<typeof manualCallSchema>): Promise<CallEvent> {
  const a = manualCallSchema.parse(input);
  const from = normalizePhone(a.phone);
  if (!from) throw new AppError("Enter the caller's full number, e.g. (555) 123-4567.", 400, "BAD_PHONE");
  return recordCall(ctx, { provider: "manual", from, outcome: "missed", name: a.firstName ? { first: a.firstName, last: a.lastName ?? null } : null, notes: a.notes ?? null });
}

/** Missed calls still waiting for a call-back, oldest first (longest wait at the top). */
export async function openMissedCalls(ctx: Ctx): Promise<CallEvent[]> {
  return (await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, outcome: "missed" }, order: { column: "created_at", ascending: true } }))
    .filter((c) => c.followup_status === "open" || c.followup_status === "attempted");
}
