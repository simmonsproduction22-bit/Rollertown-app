"use server";
import { runAction } from "@/lib/ctx";
import type { CallOutcome, LeadStage } from "@/lib/data/types";
import { normalizePhone } from "@/lib/domain/contact-rules";
import { missedCallSettings, settingsSchema } from "@/lib/domain/settings";
import { AppError } from "@/lib/result";
import { logCallback, logMissedCall } from "@/lib/services/calls";
import { sendThreadMessage, threadFor } from "@/lib/services/comms";
import { audit } from "@/lib/services/context";
import { changeStage, logLeadContact, setFollowUp, updateLeadDetails } from "@/lib/services/leads";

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
export async function missedCallSettingsAction(f: FormData) {
  await runAction("settings.manage", back(f, "/app/messages?tab=calls"), async (ctx) => {
    const text = s(f, "text_back");
    const unknown = [...text.matchAll(/\{\s*([a-z_]+)\s*\}/gi)].map((m) => m[1]).filter((v) => !PLACEHOLDERS.includes(v.toLowerCase()));
    if (unknown.length) throw new AppError(`Unknown placeholder: {${unknown.join("}, {")}}. Use {gym_name} or {first_name}.`, 400, "BAD_TEMPLATE");
    if (!/stop/i.test(text)) throw new AppError('Include how to opt out, e.g. "Reply STOP to opt out."', 400, "NO_OPT_OUT");
    const fwdRaw = s(f, "forward_to");
    const forward = fwdRaw ? normalizePhone(fwdRaw) : null;
    if (fwdRaw && !forward) throw new AppError("Enter the forwarding number in full, e.g. (555) 123-4567.", 400, "BAD_PHONE");
    const qs = Number(s(f, "quiet_start")), qe = Number(s(f, "quiet_end"));
    const next = settingsSchema.parse({
      ...ctx.gym.settings,
      missed_calls: { ...missedCallSettings(ctx.gym.settings), text_back_enabled: f.get("text_back_enabled") === "on", text_back: text, forward_to: forward, ring_seconds: Number(s(f, "ring_seconds") || 20) },
      quiet_hours: { start: qs, end: qe },
    });
    await ctx.store.update("gyms", ctx.gym.id, { settings: next });
    await audit(ctx, "missed_calls.settings", "gyms", ctx.gym.id, { text_back_enabled: next.missed_calls!.text_back_enabled, forward_to: forward, quiet_hours: next.quiet_hours });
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
