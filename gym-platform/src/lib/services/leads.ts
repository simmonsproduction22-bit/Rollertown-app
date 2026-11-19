/**
 * Lead follow-up: the "who do I contact next" list, notes, follow-up dates and
 * logged calls. Texting, STOP handling and sequences live in comms.ts.
 */
import { z } from "zod";
import type { Lead, LeadStage } from "@/lib/data/types";
import { normalizePhone } from "@/lib/domain/contact-rules";
import { AppError } from "@/lib/result";
import { addLeadActivity, isOpenLead, moveLead, recordLeadContact } from "./comms";
import { mustGet, type Ctx } from "./context";

export const STAGE_LABEL: Record<LeadStage, string> = { new: "New", contacted: "Contacted", trial_booked: "Trial booked", trial_done: "Trial done", joined: "Joined", lost: "Lost" };
export const LOST_REASONS = ["Price", "Schedule doesn't work", "Too far away", "Chose another gym", "Not ready yet", "No response", "Wrong number / spam", "Other"] as const;

export type FollowUpReason = "replied" | "new" | "missed_call" | "due";
export interface FollowUpItem { lead: Lead; reason: FollowUpReason; since: string }

/**
 * Open leads that need a person now, most urgent first:
 * they replied or called (waiting on us), brand-new and never contacted, or their follow-up date has come.
 */
export async function followUpQueue(ctx: Ctx): Promise<FollowUpItem[]> {
  const now = ctx.now().toISOString();
  const [leads, acts] = await Promise.all([
    ctx.store.list("leads", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("lead_activities", { where: { gym_id: ctx.gym.id } }),
  ]);
  const lastInbound = new Map<string, { kind: string; at: string }>();
  for (const a of acts) {
    if (a.kind !== "reply" && a.kind !== "missed_call") continue;
    const cur = lastInbound.get(a.lead_id);
    if (!cur || cur.at < a.created_at) lastInbound.set(a.lead_id, { kind: a.kind, at: a.created_at });
  }
  const items: FollowUpItem[] = [];
  for (const l of leads.filter(isOpenLead)) {
    const due = l.next_follow_up_at && l.next_follow_up_at <= now;
    const inbound = lastInbound.get(l.id);
    const waiting = inbound && (!l.last_contact_at || l.last_contact_at < inbound.at);
    if (waiting) items.push({ lead: l, reason: inbound.kind === "reply" ? "replied" : "missed_call", since: inbound.at });
    else if (l.stage === "new" && !l.last_contact_at) items.push({ lead: l, reason: "new", since: l.created_at });
    else if (due) items.push({ lead: l, reason: "due", since: l.next_follow_up_at! });
  }
  const rank: Record<FollowUpReason, number> = { replied: 0, missed_call: 1, new: 2, due: 3 };
  return items.sort((a, b) => rank[a.reason] - rank[b.reason] || a.since.localeCompare(b.since));
}

const detailsSchema = z.object({
  leadId: z.string().uuid(),
  firstName: z.string().trim().max(60),
  lastName: z.string().trim().max(60).optional(),
  email: z.string().trim().toLowerCase().email().optional().or(z.literal("")),
  phone: z.string().trim().max(30).optional(),
  interest: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(2000).optional(),
});

export async function updateLeadDetails(ctx: Ctx, input: z.input<typeof detailsSchema>): Promise<Lead> {
  const a = detailsSchema.parse(input);
  const lead = await mustGet(ctx, "leads", a.leadId);
  const phone = a.phone ? normalizePhone(a.phone) : null;
  if (a.phone && !phone) throw new AppError("Enter a full phone number, e.g. (555) 123-4567.", 400, "BAD_PHONE");
  if (!phone && !a.email) throw new AppError("Keep an email or phone so you can reach them.", 400, "NO_CONTACT");
  const updated = await ctx.store.update("leads", lead.id, { first_name: a.firstName || "Unknown", last_name: a.lastName || null, email: a.email || null, phone, interest: a.interest || null, notes: a.notes || null });
  if ((a.notes || null) !== lead.notes && a.notes) await addLeadActivity(ctx, lead.id, "note", { body: a.notes });
  return updated;
}

const contactSchema = z.object({
  leadId: z.string().uuid(),
  kind: z.enum(["call", "text", "email", "note"]),
  outcome: z.enum(["reached", "no_answer", "voicemail", "sent", ""]).optional(),
  body: z.string().trim().max(2000).optional(),
  /** yyyy-mm-dd in the gym's time zone, or empty for none. */
  followUpOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal("")),
});

/** Noon on that date in the gym's time zone, so it shows as "due" that day. */
export function followUpDate(ymd: string, timeZone: string): string {
  const guess = new Date(`${ymd}T12:00:00Z`);
  const local = new Date(guess.toLocaleString("en-US", { timeZone }));
  return new Date(guess.getTime() + (guess.getTime() - local.getTime())).toISOString();
}

/** Log a call/text/email made outside the app, or a note, and set the next follow-up. */
export async function logLeadContact(ctx: Ctx, input: z.input<typeof contactSchema>): Promise<Lead> {
  const a = contactSchema.parse(input);
  const lead = await mustGet(ctx, "leads", a.leadId);
  const next = a.followUpOn ? followUpDate(a.followUpOn, ctx.gym.timezone) : undefined;
  if (a.kind === "note") {
    if (!a.body) throw new AppError("Write the note first.", 400, "EMPTY");
    await addLeadActivity(ctx, lead.id, "note", { body: a.body });
    return next ? ctx.store.update("leads", lead.id, { next_follow_up_at: next }) : lead;
  }
  const updated = await recordLeadContact(ctx, lead.id, a.kind, { outcome: a.outcome || null, body: a.body || null, nextFollowUpAt: next });
  // A call logged here is also the call-back for any missed call from them: one entry, not two.
  if (a.kind === "call" && (a.outcome === "reached" || a.outcome === "no_answer" || a.outcome === "voicemail")) {
    const open = (await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, lead_id: lead.id, outcome: "missed" } })).filter((c) => c.followup_status === "open" || c.followup_status === "attempted");
    for (const c of open) {
      await ctx.store.update("call_events", c.id, { followup_status: a.outcome === "reached" ? "done" : "attempted", last_outcome: a.outcome, callback_attempts: c.callback_attempts + 1, handled_by: ctx.actor.userId, handled_by_label: ctx.actor.label, handled_at: ctx.now().toISOString() });
    }
  }
  return updated;
}

export async function setFollowUp(ctx: Ctx, input: { leadId: string; followUpOn: string }): Promise<Lead> {
  const lead = await mustGet(ctx, "leads", input.leadId);
  if (input.followUpOn && !/^\d{4}-\d{2}-\d{2}$/.test(input.followUpOn)) throw new AppError("Pick a date.", 400, "BAD_DATE");
  const at = input.followUpOn ? followUpDate(input.followUpOn, ctx.gym.timezone) : null;
  const updated = await ctx.store.update("leads", lead.id, { next_follow_up_at: at });
  await addLeadActivity(ctx, lead.id, "follow_up", { body: at ? `Follow up on ${input.followUpOn}` : "Follow-up date cleared" });
  return updated;
}

/**
 * A trial class was attended (check-in): their open lead moves to "trial done",
 * which starts the after-the-trial sequence. Needs a ctx that can write leads.
 */
export async function markTrialAttended(ctx: Ctx, memberId: string): Promise<Lead | null> {
  const leads = await ctx.store.list("leads", { where: { gym_id: ctx.gym.id, member_id: memberId } });
  const lead = leads.filter((l) => l.stage === "new" || l.stage === "contacted" || l.stage === "trial_booked").sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return lead ? moveLead(ctx, { leadId: lead.id, stage: "trial_done" }) : null;
}

/**
 * A member bought a membership: any open lead for them (linked, or same email
 * or phone) is joined, which ends their sequences. Never blocks the sale.
 */
export async function markLeadJoined(ctx: Ctx, member: { id: string; email: string | null; phone: string | null }): Promise<number> {
  try {
    const phone = normalizePhone(member.phone);
    const email = member.email?.toLowerCase() ?? null;
    const leads = (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id } })).filter(isOpenLead)
      .filter((l) => l.member_id === member.id || (email && l.email?.toLowerCase() === email) || (phone && l.phone === phone));
    for (const l of leads) {
      if (!l.member_id) await ctx.store.update("leads", l.id, { member_id: member.id });
      await moveLead(ctx, { leadId: l.id, stage: "joined" });
    }
    return leads.length;
  } catch (e) {
    console.error("lead join update failed", e instanceof Error ? e.message : e);
    return 0;
  }
}

export async function changeStage(ctx: Ctx, input: { leadId: string; stage: LeadStage; lostReason?: string }): Promise<Lead> {
  if (input.stage === "lost" && !input.lostReason?.trim()) throw new AppError("Pick why this lead was lost.", 400, "LOST_REASON");
  return moveLead(ctx, input);
}
