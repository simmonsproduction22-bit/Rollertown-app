/**
 * Lead follow-up: the "who do I contact next" list, notes, follow-up dates and
 * logged calls. Texting, STOP handling and sequences live in comms.ts.
 */
import { z } from "zod";
import type { Lead, LeadStage } from "@/lib/data/types";
import { leadDisplayName, normalizePhone, samePhone } from "@/lib/domain/contact-rules";
import { AppError } from "@/lib/result";
import { DESK_ROLES } from "@/lib/auth/roles";
import { staffName } from "@/lib/domain/staff-name";
import { addLeadActivity, isOpenLead, moveLead, recordLeadContact, stopLeadAutomations } from "./comms";
import { mustGet, type Ctx } from "./context";
import { bookClass } from "./bookings";
import { alertAssignee, alertStaff } from "./staff-alerts";
import { isQuietHours } from "@/lib/domain/contact-rules";
import { quietHours, staffAlerts } from "@/lib/domain/settings";

export const STAGE_LABEL: Record<LeadStage, string> = { new: "New", contacted: "Contacted", trial_booked: "Trial booked", trial_done: "Trial done", joined: "Joined", lost: "Lost" };
export const LOST_REASONS = ["Price", "Schedule doesn't work", "Too far away", "Chose another gym", "Not ready yet", "No response", "Wrong number / spam", "Other"] as const;

export type FollowUpReason = "replied" | "new" | "missed_call" | "missed_trial" | "due";
export interface FollowUpItem { lead: Lead; reason: FollowUpReason; since: string }

/**
 * Open leads that need a person now, most urgent first:
 * they replied or called (waiting on us), brand-new and never contacted, or their follow-up date has come.
 */
export async function followUpQueue(ctx: Ctx, opts: { who?: "mine" | "unassigned" } = {}): Promise<FollowUpItem[]> {
  const now = ctx.now().toISOString();
  const [leads, acts] = await Promise.all([
    ctx.store.list("leads", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("lead_activities", { where: { gym_id: ctx.gym.id } }),
  ]);
  // Only the trial classes of leads still "trial booked", not the whole schedule.
  const trialIds = [...new Set(leads.filter((l) => l.stage === "trial_booked" && l.trial_session_id).map((l) => l.trial_session_id!))];
  const sessions = trialIds.length ? await ctx.store.list("class_sessions", { where: { gym_id: ctx.gym.id, id: { in: trialIds } } }) : [];
  // A check-in moves a trial lead to "trial done", so one still "trial booked"
  // an hour after their class started most likely didn't come.
  const trialStart = (l: Lead) => (l.stage === "trial_booked" && l.trial_session_id ? sessions.find((x) => x.id === l.trial_session_id)?.starts_at : undefined);
  const noShowBy = new Date(ctx.now().getTime() - 3_600_000).toISOString();
  const lastInbound = new Map<string, { kind: string; at: string }>();
  for (const a of acts) {
    if (a.kind !== "reply" && a.kind !== "missed_call") continue;
    const cur = lastInbound.get(a.lead_id);
    if (!cur || cur.at < a.created_at) lastInbound.set(a.lead_id, { kind: a.kind, at: a.created_at });
  }
  const items: FollowUpItem[] = [];
  const mine = (l: Lead) => opts.who === "mine" ? l.assigned_user_id === ctx.actor.userId : opts.who === "unassigned" ? !l.assigned_user_id : true;
  for (const l of leads.filter(isOpenLead).filter(mine)) {
    const due = l.next_follow_up_at && l.next_follow_up_at <= now;
    const inbound = lastInbound.get(l.id);
    const waiting = inbound && (!l.last_contact_at || l.last_contact_at < inbound.at);
    const started = trialStart(l);
    if (waiting) items.push({ lead: l, reason: inbound.kind === "reply" ? "replied" : "missed_call", since: inbound.at });
    else if (started && started <= noShowBy && (!l.last_contact_at || l.last_contact_at < started)) items.push({ lead: l, reason: "missed_trial", since: started });
    else if (l.stage === "new" && !l.last_contact_at) items.push({ lead: l, reason: "new", since: l.created_at });
    else if (due) items.push({ lead: l, reason: "due", since: l.next_follow_up_at! });
  }
  const rank: Record<FollowUpReason, number> = { replied: 0, missed_call: 1, missed_trial: 2, new: 3, due: 4 };
  return items.sort((a, b) => rank[a.reason] - rank[b.reason] || a.since.localeCompare(b.since));
}

/**
 * What the pipeline shows: everything matching a search (name, email, phone
 * digits), otherwise all open leads plus those joined or lost in the last
 * 30 days (`all` shows every closed one too).
 */
export function pipelineLeads(all: Lead[], o: { q?: string; all?: boolean; now: Date }): { shown: Lead[]; hiddenClosed: number } {
  // Merged duplicates live on through the lead they were merged into.
  const leads = all.filter((l) => !l.merged_into_id);
  const q = (o.q ?? "").trim().toLowerCase();
  if (q) {
    const digits = q.replace(/\D/g, "");
    const hit = (l: Lead) => `${l.first_name} ${l.last_name ?? ""}`.toLowerCase().includes(q) || (l.email ?? "").toLowerCase().includes(q) || (digits.length >= 3 && (l.phone ?? "").replace(/\D/g, "").includes(digits));
    return { shown: leads.filter(hit), hiddenClosed: 0 };
  }
  if (o.all) return { shown: leads, hiddenClosed: 0 };
  const since = new Date(o.now.getTime() - 30 * 86_400_000).toISOString();
  const shown = leads.filter((l) => isOpenLead(l) || l.stage_changed_at >= since);
  return { shown, hiddenClosed: leads.length - shown.length };
}

/** Open leads that may be the same person: same email, same phone, or the same first and last name. */
export async function possibleDuplicates(ctx: Ctx, lead: Lead): Promise<Lead[]> {
  const others = (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id } })).filter((l) => l.id !== lead.id && !l.merged_into_id && isOpenLead(l));
  const name = (l: Lead) => (l.last_name && l.first_name !== "Unknown" ? `${l.first_name} ${l.last_name}`.trim().toLowerCase() : null);
  return others.filter((l) =>
    (lead.email && l.email?.toLowerCase() === lead.email.toLowerCase())
    || (lead.phone && samePhone(l.phone, lead.phone))
    || (name(lead) && name(l) === name(lead)));
}

/**
 * Merge a duplicate lead into the one being kept. The kept lead fills in any
 * contact details it lacks, takes over calls and conversations, and shows the
 * duplicate's history. The duplicate is closed (lost, "Duplicate"), its
 * sequences stop, and nothing is deleted.
 */
export async function mergeLeads(ctx: Ctx, input: { keepId: string; dropId: string }): Promise<Lead> {
  if (input.keepId === input.dropId) throw new AppError("Pick a different lead.", 400, "SAME_LEAD");
  const keep = await mustGet(ctx, "leads", input.keepId);
  const drop = await mustGet(ctx, "leads", input.dropId);
  if (drop.stage === "joined") throw new AppError("That lead has joined. Merge the other way round.", 409, "JOINED");
  if (drop.merged_into_id || keep.merged_into_id) throw new AppError("One of these was already merged.", 409, "ALREADY_MERGED");
  if (!isOpenLead(keep) && keep.stage !== "joined") throw new AppError("Keep the open lead and merge the closed one into it.", 409, "KEEP_CLOSED");
  const now = ctx.now().toISOString();
  const later = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b);
  const sooner = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b);
  const kept = await ctx.store.update("leads", keep.id, {
    first_name: keep.first_name === "Unknown" ? drop.first_name : keep.first_name,
    last_name: keep.last_name ?? drop.last_name, email: keep.email ?? drop.email, phone: keep.phone ?? drop.phone,
    interest: keep.interest ?? drop.interest,
    notes: [keep.notes, drop.notes].filter(Boolean).join("\n\n").slice(0, 2000) || null,
    sms_opt_out: keep.sms_opt_out || drop.sms_opt_out, email_opt_out: keep.email_opt_out || drop.email_opt_out,
    contact_attempts: keep.contact_attempts + drop.contact_attempts, last_contact_at: later(keep.last_contact_at, drop.last_contact_at),
    next_follow_up_at: isOpenLead(keep) ? sooner(keep.next_follow_up_at, drop.next_follow_up_at) : keep.next_follow_up_at,
    member_id: keep.member_id ?? drop.member_id, trial_session_id: keep.trial_session_id ?? drop.trial_session_id,
    assigned_user_id: keep.assigned_user_id ?? drop.assigned_user_id, assigned_label: keep.assigned_user_id ? keep.assigned_label : drop.assigned_label,
  });
  for (const c of await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, lead_id: drop.id } })) await ctx.store.update("call_events", c.id, { lead_id: keep.id });
  for (const t of await ctx.store.list("message_threads", { where: { gym_id: ctx.gym.id, lead_id: drop.id } })) await ctx.store.update("message_threads", t.id, { lead_id: keep.id });
  await stopLeadAutomations(ctx, drop.id, "Merged into another lead");
  await ctx.store.update("leads", drop.id, { stage: "lost", lost_reason: "Duplicate", stage_changed_at: now, next_follow_up_at: null, merged_into_id: keep.id });
  await addLeadActivity(ctx, keep.id, "merged", { body: `Merged in a duplicate: ${leadDisplayName(drop)}${drop.email ? `, ${drop.email}` : ""}. Its history is included below.` });
  await addLeadActivity(ctx, drop.id, "merged", { body: `Merged into ${leadDisplayName(kept)}.` });
  return kept;
}

export interface StaffOption { userId: string; name: string }

/**
 * Staff who can work leads (owner, manager, front desk), for "Assigned to".
 * Auth users' names aren't readable here, so: the signed-in user's own name,
 * the demo name, their coach profile, their invite email, or their role.
 */
export async function assignableStaff(ctx: Ctx): Promise<StaffOption[]> {
  const [users, coaches] = await Promise.all([
    ctx.store.list("gym_users", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("coaches", { where: { gym_id: ctx.gym.id } }),
  ]);
  const out = new Map<string, StaffOption>();
  for (const u of users) {
    if (!DESK_ROLES.includes(u.role) || out.has(u.user_id)) continue;
    // The gym's name for them first; for yourself, your sign-in name if the gym gave none.
    const name = u.display_name?.trim() || (u.user_id === ctx.actor.userId ? ctx.actor.label : staffName(u, coaches));
    out.set(u.user_id, { userId: u.user_id, name });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Give a lead to a staff member to follow up, or "" to unassign. */
export async function assignLead(ctx: Ctx, input: { leadId: string; userId: string }): Promise<Lead> {
  const lead = await mustGet(ctx, "leads", input.leadId);
  const to = input.userId ? (await assignableStaff(ctx)).find((x) => x.userId === input.userId) : null;
  if (input.userId && !to) throw new AppError("Pick someone on the front desk or management team.", 400, "BAD_ASSIGNEE");
  if ((to?.userId ?? null) === lead.assigned_user_id) return lead;
  const updated = await ctx.store.update("leads", lead.id, { assigned_user_id: to?.userId ?? null, assigned_label: to?.name ?? null });
  await addLeadActivity(ctx, lead.id, "assigned", { body: to ? `Assigned to ${to.name}` : "Unassigned" });
  if (to) await alertAssignee(ctx, to.userId, { who: leadDisplayName(lead), path: `/app/leads/${lead.id}`, refId: lead.id });
  return updated;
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

/** Upcoming classes a lead can try (trials allowed, not cancelled, within the booking window). */
export async function trialClassOptions(ctx: Ctx): Promise<{ id: string; label: string; full: boolean }[]> {
  const now = ctx.now();
  const until = new Date(now.getTime() + Math.min(14, ctx.gym.settings.booking.open_days_ahead) * 86_400_000).toISOString();
  const [all, types] = await Promise.all([
    ctx.store.list("class_sessions", { where: { gym_id: ctx.gym.id, starts_at: { gt: now.toISOString() } }, order: { column: "starts_at", ascending: true } }),
    ctx.store.list("class_types", { where: { gym_id: ctx.gym.id } }),
  ]);
  const sessions = all.filter((x) => !x.is_cancelled && x.starts_at <= until && types.find((t) => t.id === x.class_type_id)?.allow_trial).slice(0, 60);
  // Bookings for just these classes, not the gym's whole history.
  const bookings = sessions.length ? await ctx.store.list("class_bookings", { where: { gym_id: ctx.gym.id, session_id: { in: sessions.map((x) => x.id) }, status: { in: ["booked", "attended"] } } }) : [];
  const fmt = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: ctx.gym.timezone });
  return sessions
    .map((x) => {
      const taken = bookings.filter((b) => b.session_id === x.id).length;
      return { id: x.id, label: `${fmt.format(new Date(x.starts_at))} · ${types.find((t) => t.id === x.class_type_id)!.name}`, full: taken >= x.capacity };
    });
}

/**
 * Staff book a lead into a trial class (usually while on the phone with them).
 * Makes or finds their member record, books the trial (waiver signed on
 * arrival), and moves the lead to "trial booked".
 */
export async function bookLeadTrial(ctx: Ctx, input: { leadId: string; sessionId: string }): Promise<{ lead: Lead; waitlisted: boolean }> {
  const lead = await mustGet(ctx, "leads", input.leadId);
  if (!isOpenLead(lead)) throw new AppError("This lead is closed. Move it back to an open stage first.", 409, "LEAD_CLOSED");
  if (!lead.first_name || lead.first_name === "Unknown") throw new AppError("Add their first name before booking.", 400, "NO_NAME");
  if (!input.sessionId) throw new AppError("Pick a class.", 400, "NO_CLASS");
  const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id } });
  let member = (lead.member_id ? members.find((m) => m.id === lead.member_id) : null)
    ?? (lead.email ? members.find((m) => m.email?.toLowerCase() === lead.email!.toLowerCase()) : null)
    ?? (lead.phone ? members.find((m) => samePhone(m.phone, lead.phone) && m.first_name.toLowerCase() === lead.first_name.toLowerCase()) : null)
    ?? null;
  if (!member) member = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: lead.first_name.slice(0, 60), last_name: lead.last_name || "-", email: lead.email, phone: lead.phone, status: "trial", created_at: ctx.now().toISOString() });
  // Moving an upcoming trial to another class: cancel that booking first.
  const held = (await ctx.store.list("class_bookings", { where: { member_id: member.id, is_trial: true } }))
    .filter((b) => b.status === "booked" || b.status === "waitlisted");
  const heldSessions = held.length ? await ctx.store.list("class_sessions", { where: { gym_id: ctx.gym.id, id: { in: held.map((b) => b.session_id) } } }) : [];
  const upcoming = held.filter((b) => (heldSessions.find((x) => x.id === b.session_id)?.starts_at ?? "") > ctx.now().toISOString());
  if (upcoming.some((b) => b.session_id === input.sessionId)) throw new AppError("They're already booked into that class.", 409, "ALREADY_BOOKED");
  for (const b of upcoming) await ctx.store.update("class_bookings", b.id, { status: "cancelled", cancelled_at: ctx.now().toISOString(), waitlist_position: null });
  const booking = await bookClass(ctx, { sessionId: input.sessionId, memberId: member.id, trial: true, source: "front_desk" }, { waiverAtCheckIn: true, movingTrial: upcoming.length > 0 });
  // Booking them is answering them, and it is the follow-up that was due: they're no longer waiting on the gym.
  const nowIso = ctx.now().toISOString();
  await ctx.store.update("leads", lead.id, { member_id: member.id, trial_session_id: input.sessionId, last_contact_at: nowIso, ...(lead.next_follow_up_at && lead.next_follow_up_at <= nowIso ? { next_follow_up_at: null } : {}) });
  const session = await mustGet(ctx, "class_sessions", input.sessionId);
  const type = await ctx.store.get("class_types", session.class_type_id);
  const when = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: ctx.gym.timezone }).format(new Date(session.starts_at));
  const what = `${type?.name ?? "class"}, ${when}`;
  await addLeadActivity(ctx, lead.id, "note", { body: booking.status === "waitlisted" ? `Waitlisted for a trial: ${what}.` : upcoming.length ? `Moved their trial to ${what}.` : `Booked a trial: ${what}.` });
  const moved = lead.stage === "trial_booked" ? await ctx.store.get("leads", lead.id) : await moveLead(ctx, { leadId: lead.id, stage: "trial_booked" });
  return { lead: moved!, waitlisted: booking.status === "waitlisted" };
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
export async function markLeadJoined(ctx: Ctx, member: { id: string; first_name: string; email: string | null; phone: string | null }): Promise<number> {
  try {
    const phone = normalizePhone(member.phone);
    const email = member.email?.toLowerCase() ?? null;
    const first = member.first_name.trim().toLowerCase();
    // Families share phones (a parent's number on a child's lead), so a phone match also needs
    // the same first name, or a caller whose name we never got.
    const samePerson = (l: Lead) => l.member_id === member.id || (!!email && l.email?.toLowerCase() === email)
      || (!!phone && l.phone === phone && (l.first_name.trim().toLowerCase() === first || l.first_name === "Unknown"));
    const leads = (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id } })).filter(isOpenLead).filter(samePerson);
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

// ---------------------------------------------------------------- results
export const SOURCE_LABEL: Record<string, string> = { web_form: "Website form", public_page: "Trial booked online", missed_call: "Missed call", sms: "Texted the gym", manual: "Added by staff", api: "API / integration", walk_in: "Walk-in", referral: "Referral", instagram: "Instagram", facebook: "Facebook", google: "Google", tiktok: "TikTok", yelp: "Yelp" };
const TRIAL_OR_LATER = new Set(["trial_booked", "trial_done", "joined"]);
const HUMAN_CONTACT = new Set(["call", "text", "email"]);

export interface SourceRow { source: string; label: string; leads: number; trial: number; joined: number; lost: number; open: number }
export interface LeadReport {
  days: number; since: string;
  total: SourceRow; bySource: SourceRow[];
  /** Minutes from a lead arriving to the first call, text or email from staff. */
  medianFirstContactMinutes: number | null;
  contactedWithinHour: number; contacted: number; neverContacted: number;
  missedCalls: { total: number; returned: number; spam: number; open: number };
  /** The last six calendar months (gym time zone), oldest first, whatever `days` is. */
  byMonth: { month: string; label: string; leads: number; trial: number; joined: number; medianFirstContactMinutes: number | null }[];
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
};

/**
 * Leads that arrived in the last `days` days: where they came from, how many
 * booked a trial and joined, and how quickly someone got back to them.
 * Automated texts don't count as contact; only staff calls, texts and emails do.
 */
export async function leadReport(ctx: Ctx, days = 30): Promise<LeadReport> {
  const since = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const [allLeads, acts, calls] = await Promise.all([
    ctx.store.list("leads", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("lead_activities", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, outcome: "missed" } }),
  ]);
  const leads = allLeads.filter((l) => l.created_at >= since && !l.merged_into_id);
  const byLead = new Map<string, typeof acts>();
  for (const a of acts) byLead.set(a.lead_id, [...(byLead.get(a.lead_id) ?? []), a]);
  const reachedTrial = (l: Lead) => TRIAL_OR_LATER.has(l.stage) || (byLead.get(l.id) ?? []).some((a) => a.kind === "stage" && TRIAL_OR_LATER.has(a.outcome ?? ""));

  const row = (source: string, ls: Lead[]): SourceRow => ({
    source, label: SOURCE_LABEL[source] ?? (source.charAt(0).toUpperCase() + source.slice(1)).replace(/_/g, " "), leads: ls.length,
    trial: ls.filter(reachedTrial).length, joined: ls.filter((l) => l.stage === "joined").length,
    lost: ls.filter((l) => l.stage === "lost").length, open: ls.filter(isOpenLead).length,
  });
  const sources = [...new Set(leads.map((l) => l.source))];
  const bySource = sources.map((s) => row(s, leads.filter((l) => l.source === s))).sort((a, b) => b.leads - a.leads || a.label.localeCompare(b.label));

  const firstContact: number[] = [];
  let neverContacted = 0;
  for (const l of leads) {
    const first = (byLead.get(l.id) ?? []).filter((a) => HUMAN_CONTACT.has(a.kind) && a.created_by).sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    if (first) firstContact.push((Date.parse(first.created_at) - Date.parse(l.created_at)) / 60_000);
    else if (isOpenLead(l) || l.stage === "lost") neverContacted++;
  }
  const recentCalls = calls.filter((c) => c.created_at >= since);
  const firstContactOf = (l: Lead) => {
    const first = (byLead.get(l.id) ?? []).filter((a) => HUMAN_CONTACT.has(a.kind) && a.created_by).sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
    return first ? Math.max(0, (Date.parse(first.created_at) - Date.parse(l.created_at)) / 60_000) : null;
  };
  const ym = (iso: string) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", timeZone: ctx.gym.timezone }).format(new Date(iso)).slice(0, 7);
  const [y, m] = ym(ctx.now().toISOString()).split("-").map(Number);
  const months = Array.from({ length: 6 }, (_, i) => { const d = new Date(Date.UTC(y, m - 1 - (5 - i), 1)); return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`; });
  const byMonth = months.map((month) => {
    const ls = allLeads.filter((l) => ym(l.created_at) === month && !l.merged_into_id);
    const fc = ls.map(firstContactOf).filter((x): x is number => x !== null);
    const label = new Date(`${month}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
    return { month, label, leads: ls.length, trial: ls.filter(reachedTrial).length, joined: ls.filter((l) => l.stage === "joined").length, medianFirstContactMinutes: median(fc) };
  });
  return {
    byMonth,
    days, since, total: row("all", leads), bySource,
    medianFirstContactMinutes: median(firstContact.map((m) => Math.max(0, m))),
    contactedWithinHour: firstContact.filter((m) => m <= 60).length, contacted: firstContact.length, neverContacted,
    missedCalls: {
      total: recentCalls.length,
      returned: recentCalls.filter((c) => c.callback_attempts > 0 || c.followup_status === "done").length,
      spam: recentCalls.filter((c) => c.last_outcome === "spam").length,
      open: recentCalls.filter((c) => c.followup_status === "open" || c.followup_status === "attempted").length,
    },
  };
}

const WAITING_LABEL: Partial<Record<FollowUpReason, string>> = { replied: "texted back", missed_call: "called", new: "is a new lead" };

/**
 * Speed to lead: when someone who texted back, called, or just came in still
 * hasn't been contacted after the gym's reminder time, alert the desk (and
 * the person it's assigned to) once more. Once per wait, noted in the lead's
 * history. Not during quiet hours: overnight ones are reminded when they end.
 * Only waits from the last 24 hours. Run from the scheduled job.
 */
export async function remindWaitingLeads(ctx: Ctx): Promise<number> {
  const minutes = staffAlerts(ctx.gym.settings).waiting_minutes;
  if (minutes == null) return 0;
  const now = ctx.now();
  if (isQuietHours(now, ctx.gym.timezone, quietHours(ctx.gym.settings))) return 0;
  const due = new Date(now.getTime() - minutes * 60_000).toISOString();
  const oldest = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  let sent = 0;
  for (const item of await followUpQueue(ctx)) {
    const what = WAITING_LABEL[item.reason];
    if (!what || item.since > due || item.since < oldest) continue;
    const acts = await ctx.store.list("lead_activities", { where: { lead_id: item.lead.id, kind: "follow_up", outcome: "waiting_reminder" } });
    if (acts.some((a) => a.created_at >= item.since)) continue;
    const mins = Math.round((now.getTime() - new Date(item.since).getTime()) / 60_000);
    const waited = mins < 120 ? `${mins} min` : `${Math.round(mins / 60)} h`;
    await alertStaff(ctx, "waiting", { who: leadDisplayName(item.lead), detail: `${what} ${waited} ago, nobody has been in touch yet`, path: `/app/leads/${item.lead.id}`, refId: item.lead.id, assignedTo: item.lead.assigned_user_id });
    await addLeadActivity(ctx, item.lead.id, "follow_up", { outcome: "waiting_reminder", body: `Reminder sent: ${what} ${waited} ago with no contact yet.` });
    sent++;
  }
  return sent;
}
