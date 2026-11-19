"use server";
import { redirect } from "next/navigation";
import { authorize } from "@/lib/auth/session";
import { ctxFor, runAction, runFormAction, withParam, type FormState } from "@/lib/ctx";
import type { CallOutcome, LeadStage } from "@/lib/data/types";
import { normalizePhone } from "@/lib/domain/contact-rules";
import { missedCallSettings, settingsSchema } from "@/lib/domain/settings";
import { AppError, fail } from "@/lib/result";
import { logCallback, logMissedCall } from "@/lib/services/calls";
import { addStarterAutomations, deleteAutomation, saveAutomation } from "@/lib/services/automations";
import { sendThreadMessage, threadFor } from "@/lib/services/comms";
import { audit } from "@/lib/services/context";
import { assignLead, bookLeadTrial, changeStage, mergeLeads, logLeadContact, setFollowUp, updateLeadDetails } from "@/lib/services/leads";

const s = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const back = (f: FormData, fallback: string) => s(f, "back") || fallback;
const STAGES: LeadStage[] = ["new", "contacted", "trial_booked", "trial_done", "joined", "lost"];

// ---------------------------------------------------------------- missed calls
export async function logMissedCallAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=calls"), async (ctx) => {
    const c = await logMissedCall(ctx, { phone: s(f, "phone"), firstName: s(f, "firstName") || undefined, lastName: s(f, "lastName") || undefined, notes: s(f, "notes") || undefined });
    const tb = c.text_back_status === "sent" ? " Texted them back." : c.text_back_status === "not_sent" ? " Text-back recorded but NOT sent: sending is turned off on this server." : c.text_back_note ? ` Not texted: ${c.text_back_note}` : "";
    return `Missed call logged.${tb}`;
  });
}

export async function callbackAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=calls"), async (ctx) => {
    const c = await logCallback(ctx, { callId: s(f, "callId"), outcome: s(f, "outcome") as CallOutcome, notes: s(f, "notes") || undefined });
    return c.followup_status === "attempted" ? "Saved. It stays on the call-back list." : "Saved. Done with this call.";
  });
}

const PLACEHOLDERS = ["gym_name", "first_name"];
export async function missedCallSettingsAction(_prev: FormState, f: FormData): Promise<FormState> {
  return runFormAction("settings.manage", back(f, "/app/messages?tab=calls"), async (ctx) => {
    const text = s(f, "text_back");
    const after = s(f, "text_back_after_hours") || null;
    for (const [what, t] of [["text-back", text], ["after-hours message", after]] as const) {
      if (!t) continue;
      const unknown = [...t.matchAll(/\{\s*([a-z_]+)\s*\}/gi)].map((m) => m[1]).filter((v) => !PLACEHOLDERS.includes(v.toLowerCase()));
      if (unknown.length) throw new AppError(`Unknown placeholder in the ${what}: {${unknown.join("}, {")}}. Use {gym_name} or {first_name}.`, 400, "BAD_TEMPLATE");
      if (!/stop/i.test(t)) throw new AppError(`Include how to opt out in the ${what}, e.g. "Reply STOP to opt out."`, 400, "NO_OPT_OUT");
    }
    const fwdRaw = s(f, "forward_to");
    const forward = fwdRaw ? normalizePhone(fwdRaw) : null;
    if (fwdRaw && !forward) throw new AppError("Enter the forwarding number in full, e.g. (555) 123-4567.", 400, "BAD_PHONE");
    const qs = Number(s(f, "quiet_start")), qe = Number(s(f, "quiet_end"));
    const next = settingsSchema.parse({
      ...ctx.gym.settings,
      missed_calls: { ...missedCallSettings(ctx.gym.settings), text_back_enabled: f.get("text_back_enabled") === "on", voicemail_enabled: f.get("voicemail_enabled") === "on", text_back: text, text_back_after_hours: after, forward_to: forward, ring_seconds: Number(s(f, "ring_seconds") || 20) },
      quiet_hours: { start: qs, end: qe },
    });
    await ctx.store.update("gyms", ctx.gym.id, { settings: next });
    await audit(ctx, "missed_calls.settings", "gyms", ctx.gym.id, { text_back_enabled: next.missed_calls!.text_back_enabled, voicemail_enabled: next.missed_calls!.voicemail_enabled, forward_to: forward, quiet_hours: next.quiet_hours });
    return "Missed-call settings saved.";
  });
}

// ---------------------------------------------------------------- leads
export async function leadStageAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const stage = s(f, "stage") as LeadStage;
    if (!STAGES.includes(stage)) throw new AppError("Pick a stage.", 400, "BAD_STAGE");
    const lostReason = s(f, "lost_reason") === "Other" ? s(f, "lost_other") || "Other" : s(f, "lost_reason");
    await changeStage(ctx, { leadId: s(f, "leadId"), stage, lostReason });
    return stage === "joined" ? "Marked joined. A member profile was created." : "Stage updated.";
  });
}

export async function leadDetailsAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    await updateLeadDetails(ctx, { leadId: s(f, "leadId"), firstName: s(f, "firstName"), lastName: s(f, "lastName"), email: s(f, "email"), phone: s(f, "phone"), interest: s(f, "interest"), notes: s(f, "notes") });
    return "Lead saved.";
  });
}

export async function leadContactAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const kind = s(f, "kind") as "call" | "text" | "email" | "note";
    await logLeadContact(ctx, { leadId: s(f, "leadId"), kind, outcome: (s(f, "outcome") || "") as "", body: s(f, "body"), followUpOn: s(f, "followUpOn") });
    return kind === "note" ? "Note added." : "Contact logged.";
  });
}

export async function leadTrialAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const r = await bookLeadTrial(ctx, { leadId: s(f, "leadId"), sessionId: s(f, "sessionId") });
    return r.waitlisted ? "That class is full: they're on the waitlist. Moved to Trial booked." : "Trial booked. They'll sign the waiver when they arrive.";
  });
}

export async function leadMergeAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const l = await mergeLeads(ctx, { keepId: s(f, "leadId"), dropId: s(f, "dropId") });
    return `Merged into ${l.first_name === "Unknown" ? "this lead" : l.first_name}. The duplicate is closed and its history is shown here.`;
  });
}

export async function leadAssignAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const l = await assignLead(ctx, { leadId: s(f, "leadId"), userId: s(f, "userId") });
    return l.assigned_label ? `Assigned to ${l.assigned_label}.` : "Unassigned.";
  });
}

export async function leadFollowUpAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    await setFollowUp(ctx, { leadId: s(f, "leadId"), followUpOn: s(f, "followUpOn") });
    return s(f, "followUpOn") ? "Follow-up date set." : "Follow-up date cleared.";
  });
}

/** Text a lead from their page. Goes into the same conversation as the inbox. */
export async function leadTextAction(f: FormData) {
  await runAction("leads.manage", back(f, "/app/messages?tab=leads"), async (ctx) => {
    const thread = await threadFor(ctx, { leadId: s(f, "leadId") });
    await sendThreadMessage(ctx, { threadId: thread.id, body: s(f, "body") });
    return "Text sent.";
  });
}

// ---------------------------------------------------------------- automations
/**
 * Steps come in as step_<n>_delay / _unit / _channel / _template; empty templates are skipped.
 * Used with useActionState: an error comes back to the editor (keeping what was typed), success redirects.
 */
export async function saveAutomationAction(_prev: { error?: string }, f: FormData): Promise<{ error?: string }> {
  let msg: string;
  try {
    const sess = await authorize("settings.manage");
    const ctx = await ctxFor(sess);
    const steps = [];
    for (let i = 0; i < 6; i++) {
      const template = s(f, `step_${i}_template`);
      if (!template) continue;
      const n = Number(s(f, `step_${i}_delay`) || 0);
      if (!Number.isFinite(n) || n < 0) throw new AppError(`Step ${steps.length + 1}: the wait must be 0 or more.`, 400, "BAD_DELAY");
      const hours = Math.round(s(f, `step_${i}_unit`) === "days" ? n * 24 : n);
      steps.push({ delay_hours: hours, channel: s(f, `step_${i}_channel`) === "email" ? "email" as const : "sms" as const, template });
    }
    const a = await saveAutomation(ctx, { id: s(f, "id") || null, name: s(f, "name"), trigger: s(f, "trigger"), isActive: f.get("is_active") === "on", steps });
    msg = `${a.name} saved${a.is_active ? " and on" : " (paused)"}.`;
  } catch (e) {
    return { error: fail(e).error ?? "Something went wrong" };
  }
  redirect(withParam("/app/messages?tab=automations", "msg", msg));
}

export async function deleteAutomationAction(f: FormData) {
  await runAction("settings.manage", "/app/messages?tab=automations", async (ctx) => {
    const r = await deleteAutomation(ctx, s(f, "id"));
    return r === "deleted" ? "Sequence deleted." : "This sequence has history, so it was paused instead of deleted.";
  });
}

export async function addStarterAutomationsAction() {
  await runAction("settings.manage", "/app/messages?tab=automations", async (ctx) => {
    const n = await addStarterAutomations(ctx);
    return n ? `Added ${n} starter sequence(s), paused. Read them, edit, then turn them on.` : "The starter sequences are already here.";
  });
}

// ---------------------------------------------------------------- staff alerts
export async function staffAlertsAction(_prev: FormState, f: FormData): Promise<FormState> {
  return runFormAction("settings.manage", back(f, "/app/messages?tab=calls"), async (ctx) => {
    const email = s(f, "alert_email").toLowerCase() || null;
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new AppError("Enter a full email address.", 400, "BAD_EMAIL");
    const phoneRaw = s(f, "alert_phone");
    const phone = phoneRaw ? normalizePhone(phoneRaw) : null;
    if (phoneRaw && !phone) throw new AppError("Enter the alert phone in full, e.g. (555) 123-4567.", 400, "BAD_PHONE");
    const wait = s(f, "waiting_minutes");
    const staff_alerts = { email, phone, new_lead: f.get("new_lead") === "on", missed_call: f.get("missed_call") === "on", reply: f.get("reply") === "on", waiting_minutes: wait === "off" ? null : Number(wait || 30) };
    const next = settingsSchema.parse({ ...ctx.gym.settings, staff_alerts });
    await ctx.store.update("gyms", ctx.gym.id, { settings: next });
    await audit(ctx, "staff_alerts.settings", "gyms", ctx.gym.id, { email: !!email, phone: !!phone, new_lead: staff_alerts.new_lead, missed_call: staff_alerts.missed_call, reply: staff_alerts.reply, waiting_minutes: staff_alerts.waiting_minutes });
    return email || phone ? "Staff alerts saved." : "Staff alerts saved. Add an email or phone to receive them.";
  });
}

// ---------------------------------------------------------------- saved replies
export async function savedRepliesAction(_prev: FormState, f: FormData): Promise<FormState> {
  return runFormAction("settings.manage", "/app/messages?tab=automations", async (ctx) => {
    const replies: { name: string; body: string }[] = [];
    for (let i = 0; i < 8; i++) {
      const name = s(f, `reply_${i}_name`), body = s(f, `reply_${i}_body`);
      if (!name && !body) continue;
      if (!name || !body) throw new AppError(`Reply ${i + 1}: give it both a short name and the text.`, 400, "BAD_REPLY");
      const bad = [...body.matchAll(/\{\s*([a-z_]+)\s*\}/gi)].map((m) => m[1].toLowerCase()).filter((v) => !["first_name", "gym_name", "link"].includes(v));
      if (bad.length) throw new AppError(`Reply "${name}": unknown placeholder {${bad[0]}}. Use {first_name}, {gym_name} or {link}.`, 400, "BAD_TEMPLATE");
      replies.push({ name, body });
    }
    const next = settingsSchema.parse({ ...ctx.gym.settings, lead_replies: replies });
    await ctx.store.update("gyms", ctx.gym.id, { settings: next });
    await audit(ctx, "lead_replies.settings", "gyms", ctx.gym.id, { count: replies.length });
    return `Saved ${replies.length} repl${replies.length === 1 ? "y" : "ies"}.`;
  });
}
