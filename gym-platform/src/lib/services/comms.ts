import { z } from "zod";
import type { Lead, LeadActivityKind, LeadStage, MessageThread } from "@/lib/data/types";
import { formatPhone, isQuietHours, isStartKeyword, isStopKeyword, leadDisplayName, normalizePhone, samePhone } from "@/lib/domain/contact-rules";
import { quietHours } from "@/lib/domain/settings";
import { emailProvider } from "@/lib/messaging/email";
import { log } from "@/lib/log";
import { env } from "@/lib/env";
import { sendSms } from "@/lib/messaging/sms";
import { gymSmsFrom, smsStatusCallback } from "./sms-from";
import { computeRetentionAlerts } from "@/lib/domain/retention";
import { formatCents } from "@/lib/domain/money";
import { AppError } from "@/lib/result";
import { DESK_ROLES } from "@/lib/auth/roles";
import { audit, mustGet, type Ctx } from "./context";
import { fillTemplate, notifyMember } from "./notify";
import { rankViews } from "./ranks";
import { alertStaff } from "./staff-alerts";
import { leadEmailFooter } from "./unsubscribe";
import { emitWebhook } from "./webhooks";

/** Came from the public form, the API or a webhook, not a signed-in staff member. */
const fromOutside = (ctx: Ctx) => ctx.actor.userId === null;

const phone = z.string().trim().transform((v) => {
  const digits = v.replace(/[^\d+]/g, "");
  return digits.startsWith("+") ? digits : `+1${digits.replace(/^1/, "")}`;
}).pipe(z.string().regex(/^\+[1-9]\d{9,14}$/, "Enter a valid phone number"));

export const leadSchema = z.object({
  firstName: z.string().trim().min(1).max(60), lastName: z.string().trim().max(60).optional(),
  email: z.string().trim().toLowerCase().email().optional().or(z.literal("")), phone: phone.optional().or(z.literal("")),
  interest: z.string().trim().max(200).optional(), source: z.string().trim().max(40).default("web_form"),
}).refine((l) => l.email || l.phone, { message: "Email or phone is required" });

const OPEN_STAGES: LeadStage[] = ["new", "contacted", "trial_booked", "trial_done"];
export const isOpenLead = (l: Lead) => OPEN_STAGES.includes(l.stage);

export async function addLeadActivity(ctx: Ctx, leadId: string, kind: LeadActivityKind, a: { outcome?: string | null; body?: string | null } = {}): Promise<void> {
  await ctx.store.insert("lead_activities", { gym_id: ctx.gym.id, lead_id: leadId, kind, outcome: a.outcome ?? null, body: a.body?.slice(0, 2000) ?? null, created_by: ctx.actor.userId, created_by_label: ctx.actor.label, created_at: ctx.now().toISOString() });
}

/**
 * An open lead (not joined or lost) with this phone or email, newest first.
 * Families share a phone and email (a parent signing up two kids), so when
 * both first names are known and differ it's a different person.
 */
/** Lost reason for spam / wrong-number callers: they never come back as leads. */
export const SPAM_REASON = "Wrong number / spam";

/** A lost lead worth bringing back when they get in touch: not spam, not merged into another lead. */
export const canReopen = (l: Lead) => l.stage === "lost" && l.lost_reason !== SPAM_REASON && !l.merged_into_id;

/**
 * Someone marked lost called or texted again: reopen their lead (as
 * "contacted", since we've talked before) so it's back on the To do list with
 * its history, instead of starting a new one. No sequence restarts.
 */
export async function reopenLostLead(ctx: Ctx, lead: Lead, why: string): Promise<Lead> {
  if (!canReopen(lead)) return lead;
  const now = ctx.now().toISOString();
  const updated = await ctx.store.update("leads", lead.id, { stage: "contacted", lost_reason: null, stage_changed_at: now, next_follow_up_at: now });
  await addLeadActivity(ctx, lead.id, "stage", { outcome: "contacted", body: `Reopened: ${why} (was lost${lead.lost_reason ? `: ${lead.lost_reason}` : ""}).` });
  return updated;
}

/** The most recent lost lead with this phone that can be reopened. */
export async function findLostLead(ctx: Ctx, phone: string): Promise<Lead | null> {
  return (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id, stage: "lost" } }))
    .filter((l) => canReopen(l) && samePhone(l.phone, phone))
    .sort((a, b) => b.stage_changed_at.localeCompare(a.stage_changed_at))[0] ?? null;
}

export async function findOpenLead(ctx: Ctx, who: { phone?: string | null; email?: string | null; firstName?: string | null }): Promise<Lead | null> {
  const email = who.email?.trim().toLowerCase() || null;
  if (!who.phone && !email) return null;
  const first = who.firstName?.trim().toLowerCase();
  const otherPerson = (l: Lead) => !!first && first !== "unknown" && l.first_name !== "Unknown" && l.first_name.trim().toLowerCase() !== first;
  const leads = (await ctx.store.list("leads", { where: { gym_id: ctx.gym.id }, order: { column: "created_at", ascending: false } })).filter(isOpenLead);
  return leads.find((l) => ((who.phone && samePhone(l.phone, who.phone)) || (email && l.email?.toLowerCase() === email)) && !otherPerson(l)) ?? null;
}

/**
 * Public lead form, manual entry, API, missed calls and unknown texters.
 * The same person asking again (same phone or email, lead still open) updates
 * that lead instead of creating a duplicate and restarting the sequence.
 */
export async function createLead(ctx: Ctx, input: z.input<typeof leadSchema>, opts: { trigger?: string | null; optedOut?: boolean } = {}): Promise<Lead & { merged?: boolean }> {
  const a = leadSchema.parse(input);
  const now = ctx.now().toISOString();
  const existing = await findOpenLead(ctx, { phone: a.phone || null, email: a.email || null, firstName: a.firstName });
  if (existing) {
    const known = existing.first_name === "Unknown";
    const patch: Partial<Lead> = { next_follow_up_at: now };
    if (known && a.firstName !== "Unknown") { patch.first_name = a.firstName; patch.last_name = a.lastName ?? existing.last_name; }
    if (!existing.last_name && a.lastName) patch.last_name = a.lastName;
    if (!existing.email && a.email) patch.email = a.email;
    if (!existing.phone && a.phone) patch.phone = a.phone;
    if (!existing.interest && a.interest) patch.interest = a.interest;
    const updated = await ctx.store.update("leads", existing.id, patch);
    await addLeadActivity(ctx, existing.id, "merged", { body: `Got in touch again (${a.source})${a.interest && a.interest !== existing.interest ? `: ${a.interest}` : ""}.` });
    if (fromOutside(ctx) && a.source !== "missed_call" && a.source !== "sms") await alertStaff(ctx, "new_lead", { who: leadDisplayName(updated), detail: `got in touch again via ${a.source.replace(/_/g, " ")}`, path: `/app/leads/${existing.id}`, refId: existing.id, assignedTo: existing.assigned_user_id });
    return { ...updated, merged: true };
  }
  const lead = await ctx.store.insert("leads", { gym_id: ctx.gym.id, first_name: a.firstName, last_name: a.lastName ?? null, email: a.email || null, phone: a.phone || null, interest: a.interest ?? null, source: a.source, stage: "new", sms_opt_out: opts.optedOut ?? false, last_contact_at: null, next_follow_up_at: now, contact_attempts: 0, created_at: now, stage_changed_at: now });
  const trigger = opts.trigger === undefined ? "lead_created" : opts.trigger;
  if (trigger) await startAutomations(ctx, trigger, { leadId: lead.id });
  await emitWebhook(ctx, "lead.created", { lead_id: lead.id });
  // Missed calls and texts send their own alert; staff entering a lead themselves don't need one.
  if (fromOutside(ctx) && a.source !== "missed_call" && a.source !== "sms") await alertStaff(ctx, "new_lead", { who: leadDisplayName(lead), detail: [a.source.replace(/_/g, " "), a.interest].filter(Boolean).join(", "), path: `/app/leads/${lead.id}`, refId: lead.id });
  return lead;
}

export async function moveLead(ctx: Ctx, input: { leadId: string; stage: LeadStage; lostReason?: string }): Promise<Lead> {
  const stage = z.enum(["new", "contacted", "trial_booked", "trial_done", "joined", "lost"]).parse(input.stage);
  const lead = await mustGet(ctx, "leads", input.leadId);
  if (lead.stage === stage) return lead;
  let memberId = lead.member_id;
  if (stage === "joined" && !memberId) {
    const m = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: lead.first_name, last_name: lead.last_name ?? "", email: lead.email, phone: lead.phone, status: "active", sms_opt_in: !lead.sms_opt_out, notes: lead.interest ? `Interest: ${lead.interest}` : null, created_at: ctx.now().toISOString() });
    memberId = m.id;
  }
  const lostReason = stage === "lost" ? (input.lostReason?.trim().slice(0, 200) || "Not specified") : null;
  const updated = await ctx.store.update("leads", lead.id, { stage, member_id: memberId, lost_reason: lostReason, stage_changed_at: ctx.now().toISOString(), ...(["joined", "lost"].includes(stage) ? { next_follow_up_at: null } : {}) });
  await addLeadActivity(ctx, lead.id, "stage", { outcome: stage, body: `${lead.stage.replace("_", " ")} → ${stage.replace("_", " ")}${lostReason ? ` (${lostReason})` : ""}` });
  // Booked or did a trial: the "come try a class" sequences have done their job.
  if (stage === "trial_booked" || stage === "trial_done") await stopLeadAutomations(ctx, lead.id, `Moved to ${stage.replace("_", " ")}`, ["lead_created", "missed_call", ...(stage === "trial_done" ? ["trial_booked"] : [])]);
  if (stage === "trial_booked") await startAutomations(ctx, "trial_booked", { leadId: lead.id });
  if (stage === "trial_done") await startAutomations(ctx, "trial_attended", { leadId: lead.id });
  if (["joined", "lost"].includes(stage)) await stopLeadAutomations(ctx, lead.id, null);
  return updated;
}

/** Stops every running sequence for a lead (they replied, joined, were lost or opted out). */
export async function stopLeadAutomations(ctx: Ctx, leadId: string, why: string | null, onlyTriggers?: string[]): Promise<number> {
  let runs = await ctx.store.list("automation_runs", { where: { lead_id: leadId, status: "running" } });
  if (onlyTriggers) {
    const autos = await ctx.store.list("automations", { where: { gym_id: ctx.gym.id } });
    const ids = new Set(autos.filter((a) => onlyTriggers.includes(a.trigger)).map((a) => a.id));
    runs = runs.filter((r) => ids.has(r.automation_id));
  }
  for (const run of runs) await ctx.store.update("automation_runs", run.id, { status: "stopped", next_run_at: null, last_error: why });
  return runs.length;
}

const quietNow = (ctx: Ctx) => isQuietHours(ctx.now(), ctx.gym.timezone, quietHours(ctx.gym.settings));

export async function startAutomations(ctx: Ctx, trigger: string, who: { leadId?: string; memberId?: string }): Promise<void> {
  const autos = await ctx.store.list("automations", { where: { gym_id: ctx.gym.id, trigger, is_active: true } });
  for (const a of autos) {
    const run = await ctx.store.insert("automation_runs", { gym_id: ctx.gym.id, automation_id: a.id, lead_id: who.leadId ?? null, member_id: who.memberId ?? null, step_index: 0, next_run_at: new Date(ctx.now().getTime() + (a.steps[0]?.delay_hours ?? 0) * 3_600_000).toISOString(), status: "running", created_at: ctx.now().toISOString(), last_error: null });
    // An immediate first step goes now, unless it's quiet hours: then the cron sends it when they end.
    if ((a.steps[0]?.delay_hours ?? 0) === 0 && !quietNow(ctx)) await runAutomationStepSafely(ctx, run.id);
  }
}

/** Executes one due step; called inline and by the cron. Throws if a send fails. */
export async function runAutomationStep(ctx: Ctx, runId: string): Promise<void> {
  const run = await mustGet(ctx, "automation_runs", runId);
  const auto = await mustGet(ctx, "automations", run.automation_id);
  const step = auto.steps[run.step_index];
  if (run.status !== "running") return;
  // The sequence was edited and is now shorter: this run is finished.
  if (!step) { await ctx.store.update("automation_runs", run.id, { status: "completed", next_run_at: null }); return; }
  // Paused (or deleted-to-paused) sequences send nothing more.
  if (!auto.is_active) { await ctx.store.update("automation_runs", run.id, { status: "stopped", next_run_at: null, last_error: "Sequence paused" }); return; }
  const target = run.lead_id ? await ctx.store.get("leads", run.lead_id) : null;
  const member = run.member_id ? await ctx.store.get("members", run.member_id) : null;
  if (target && !isOpenLead(target)) { await ctx.store.update("automation_runs", run.id, { status: "stopped", next_run_at: null }); return; }
  const link = `${env.appUrl}/g/${ctx.gym.slug}`;
  const body = fillTemplate(step.template, { first_name: target && target.first_name !== "Unknown" ? target.first_name : member?.first_name ?? "there", link: step.template.includes("review") ? ctx.gym.google_review_url ?? link : link }, ctx.gym.name);
  if (member) await notifyMember(ctx, member, { category: "automation", sms: step.channel === "sms" ? body : undefined, email: step.channel === "email" ? body : undefined, subject: auto.name, refId: run.id });
  else if (target && step.channel === "sms") {
    // Opted out or no phone: skip this text, carry on with the sequence (an email step may still apply).
    if (target.phone && !target.sms_opt_out) await sendThreadMessage(ctx, { threadId: (await threadFor(ctx, { leadId: target.id })).id, body, automationId: auto.id });
  } else if (target?.email && !target.email_opt_out && step.channel === "email") {
    // Every automated email says who sent it, where they are, and how to unsubscribe.
    const text = body + (await leadEmailFooter(ctx, target.id));
    const r = await emailProvider().send({ to: target.email, subject: `${ctx.gym.name}: ${auto.name}`, text });
    await ctx.store.insert("notifications_outbox", { gym_id: ctx.gym.id, channel: "email", to_address: target.email, subject: auto.name, body: text, category: "automation", ref_id: run.id, send_after: ctx.now().toISOString(), sent_at: r.status === "sent" ? ctx.now().toISOString() : null, status: r.status === "sent" ? "sent" : "failed", error: r.error ?? null, created_at: ctx.now().toISOString() });
    if (r.status === "failed") throw new AppError(r.error ?? "Email failed to send");
  }
  const nextIdx = run.step_index + 1;
  const next = auto.steps[nextIdx];
  await ctx.store.update("automation_runs", run.id, next ? { step_index: nextIdx, next_run_at: new Date(new Date(run.created_at).getTime() + next.delay_hours * 3_600_000).toISOString(), last_error: null } : { status: "completed", next_run_at: null, last_error: null });
}

/** One failing step stops that run (with the reason shown to staff), never the others. */
async function runAutomationStepSafely(ctx: Ctx, runId: string): Promise<boolean> {
  try { await runAutomationStep(ctx, runId); return true; } catch (e) {
    const why = e instanceof Error ? e.message : "Step failed";
    await ctx.store.update("automation_runs", runId, { status: "stopped", next_run_at: null, last_error: why.slice(0, 300) });
    log.warn("automation.step_failed", { runId, why });
    return false;
  }
}

/** Pausing also ends the sequence for everyone in it now; turning it back on only affects new people. */
export async function setAutomationActive(ctx: Ctx, automationId: string, active: boolean) {
  const a = await mustGet(ctx, "automations", automationId);
  const updated = await ctx.store.update("automations", a.id, { is_active: active });
  if (!active) await stopAutomationRuns(ctx, a.id, "Sequence paused");
  return updated;
}

export async function stopAutomationRuns(ctx: Ctx, automationId: string, why: string): Promise<number> {
  const runs = await ctx.store.list("automation_runs", { where: { automation_id: automationId, status: "running" } });
  for (const r of runs) await ctx.store.update("automation_runs", r.id, { status: "stopped", next_run_at: null, last_error: why });
  return runs.length;
}

/** Runs due steps. During quiet hours nothing is sent; steps stay due and go out when they end. */
export async function runDueAutomations(ctx: Ctx): Promise<number> {
  if (quietNow(ctx)) return 0;
  const due = (await ctx.store.list("automation_runs", { where: { gym_id: ctx.gym.id, status: "running" } })).filter((r) => r.next_run_at && r.next_run_at <= ctx.now().toISOString());
  for (const r of due) await runAutomationStepSafely(ctx, r.id);
  return due.length;
}

// --- Two-way SMS inbox -------------------------------------------------------
export async function threadFor(ctx: Ctx, who: { memberId?: string; leadId?: string; coachId?: string | null }): Promise<MessageThread> {
  const where = who.memberId ? { member_id: who.memberId } : { lead_id: who.leadId };
  const existing = (await ctx.store.list("message_threads", { where: { gym_id: ctx.gym.id, ...where } })).find((t) => (t.coach_id ?? null) === (who.coachId ?? null));
  if (existing) return existing;
  const p = who.memberId ? await mustGet(ctx, "members", who.memberId) : await mustGet(ctx, "leads", who.leadId!);
  const name = who.memberId ? `${p.first_name} ${p.last_name ?? ""}`.trim() : leadDisplayName(p as Lead);
  return ctx.store.insert("message_threads", { gym_id: ctx.gym.id, coach_id: who.coachId ?? null, member_id: who.memberId ?? null, lead_id: who.leadId ?? null, contact_name: name, contact_phone: normalizePhone(p.phone), contact_email: p.email, last_message_at: ctx.now().toISOString(), unread_count: 0, is_archived: false });
}

/** Why we can't text this thread's contact, or null if we can. */
export async function textBlockedReason(ctx: Ctx, t: MessageThread): Promise<string | null> {
  if (!t.contact_phone) return "This contact has no phone number.";
  if (t.member_id) { const m = await ctx.store.get("members", t.member_id); if (m && !m.sms_opt_in) return "This member has opted out of texts (replied STOP)."; }
  if (t.lead_id) { const l = await ctx.store.get("leads", t.lead_id); if (l?.sms_opt_out) return "This lead has opted out of texts (replied STOP). They can reply START to opt back in."; }
  return null;
}

export const sendMessageSchema = z.object({ threadId: z.string().uuid(), body: z.string().trim().min(1).max(1600), automationId: z.string().uuid().optional() });

export async function sendThreadMessage(ctx: Ctx, input: z.input<typeof sendMessageSchema>) {
  const a = sendMessageSchema.parse(input);
  const t = await mustGet(ctx, "message_threads", a.threadId);
  const blocked = await textBlockedReason(ctx, t);
  if (blocked) throw new AppError(blocked, 400, "OPTED_OUT");
  const r = await sendSms(t.contact_phone!, a.body, await gymSmsFrom(ctx.store, ctx.gym.id), smsStatusCallback(ctx));
  const msg = await ctx.store.insert("messages", { gym_id: ctx.gym.id, thread_id: t.id, direction: "outbound", channel: "sms", body: a.body, status: r.status === "failed" ? "failed" : "sent", provider_id: r.providerId || null, sent_by_user: ctx.actor.userId, automation_id: a.automationId ?? null, created_at: ctx.now().toISOString() });
  await ctx.store.update("message_threads", t.id, { last_message_at: msg.created_at, unread_count: 0 });
  if (r.status === "failed") throw new AppError(r.error ?? "SMS failed to send");
  // A person texting a lead counts as contact: it moves a new lead to contacted.
  if (t.lead_id && !a.automationId) await recordLeadContact(ctx, t.lead_id, "text", { body: a.body });
  return msg;
}

/** Staff reached out to a lead (call, text, email): bump counters, move new → contacted, log it. */
export async function recordLeadContact(ctx: Ctx, leadId: string, kind: "call" | "text" | "email", a: { outcome?: string | null; body?: string | null; nextFollowUpAt?: string | null } = {}): Promise<Lead> {
  const lead = await mustGet(ctx, "leads", leadId);
  const now = ctx.now().toISOString();
  const patch: Partial<Lead> = { last_contact_at: now, contact_attempts: lead.contact_attempts + 1 };
  if (a.nextFollowUpAt !== undefined) patch.next_follow_up_at = a.nextFollowUpAt;
  else if (lead.next_follow_up_at && lead.next_follow_up_at <= now) patch.next_follow_up_at = null;
  if (lead.stage === "new") { patch.stage = "contacted"; patch.stage_changed_at = now; }
  // Whoever first works an unassigned lead picks it up.
  if (!lead.assigned_user_id && ctx.actor.userId && (DESK_ROLES as readonly string[]).includes(ctx.actor.role)) { patch.assigned_user_id = ctx.actor.userId; patch.assigned_label = ctx.actor.label; }
  const updated = await ctx.store.update("leads", lead.id, patch);
  await addLeadActivity(ctx, lead.id, kind, { outcome: a.outcome ?? null, body: a.body ?? null });
  return updated;
}

/**
 * Inbound SMS webhook: route to the right thread (coach inbox if last outbound
 * came from one). STOP/START keywords update consent for everyone with that
 * number. A lead who replies is a conversation now: their automated sequence
 * stops and they go to the top of the follow-up list.
 */
export async function receiveSms(ctx: Ctx, fromRaw: string, rawBody: string, meta: { messageSid?: string | null; media?: number } = {}) {
  const from = normalizePhone(fromRaw);
  if (!from) throw new AppError("Unrecognised sender number.", 400, "BAD_FROM");
  // Twilio retries a webhook it didn't get a reply to: the same message is stored once.
  if (meta.messageSid) {
    const dup = await ctx.store.first("messages", { where: { gym_id: ctx.gym.id, provider_id: meta.messageSid } });
    if (dup) return mustGet(ctx, "message_threads", dup.thread_id);
  }
  // Pictures and files aren't downloaded (they need Twilio credentials to fetch); say one came.
  const media = meta.media ?? 0;
  const body = [rawBody.trim(), media ? `[Sent ${media === 1 ? "a picture or file" : `${media} pictures or files`}: view it in Twilio]` : ""].filter(Boolean).join("\n") || "(empty message)";
  const stop = isStopKeyword(body);
  const [members, leads, allThreads] = await Promise.all([
    ctx.store.list("members", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("leads", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("message_threads", { where: { gym_id: ctx.gym.id } }),
  ]);
  const myMembers = members.filter((m) => samePhone(m.phone, from));
  const myLeads = leads.filter((l) => samePhone(l.phone, from));
  // START/YES only means "opt me back in" from someone who opted out; otherwise "Yes" is an answer to a question.
  const start = isStartKeyword(body) && (myMembers.some((m) => !m.sms_opt_in) || myLeads.some((l) => l.sms_opt_out));

  let thread = allThreads.filter((t) => samePhone(t.contact_phone, from)).sort((a, b) => (a.last_message_at < b.last_message_at ? 1 : -1))[0];
  if (!thread) {
    const openLead = myLeads.filter(isOpenLead).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
    const lostLead = !openLead && !myMembers[0] ? await findLostLead(ctx, from) : null;
    if (myMembers[0]) thread = await threadFor(ctx, { memberId: myMembers[0].id });
    else if (openLead) thread = await threadFor(ctx, { leadId: openLead.id });
    else if (lostLead) thread = await threadFor(ctx, { leadId: lostLead.id });
    else {
      // Someone new texted the gym: a lead. No automated sequence; a person replies.
      const lead = await createLead(ctx, { firstName: "Unknown", phone: from, source: "sms" }, { trigger: null, optedOut: stop });
      myLeads.push(lead);
      thread = await threadFor(ctx, { leadId: lead.id });
    }
  }

  if (stop || start) {
    for (const m of myMembers) if (m.sms_opt_in === stop) await ctx.store.update("members", m.id, { sms_opt_in: !stop });
    for (const l of myLeads) {
      if (l.sms_opt_out !== stop) { await ctx.store.update("leads", l.id, { sms_opt_out: stop }); await addLeadActivity(ctx, l.id, stop ? "opt_out" : "opt_in", { body: `Replied ${body.trim().toUpperCase()}` }); }
      if (stop) await stopLeadAutomations(ctx, l.id, "Opted out (STOP)");
    }
    if (stop) for (const m of myMembers) for (const run of await ctx.store.list("automation_runs", { where: { member_id: m.id, status: "running" } })) await ctx.store.update("automation_runs", run.id, { status: "stopped", next_run_at: null, last_error: "Opted out (STOP)" });
  } else if (thread.lead_id) {
    const n = await stopLeadAutomations(ctx, thread.lead_id, "Replied; a person takes over");
    const lead = await ctx.store.get("leads", thread.lead_id);
    if (lead && canReopen(lead)) await reopenLostLead(ctx, lead, "they texted the gym");
    else if (lead && isOpenLead(lead)) await ctx.store.update("leads", lead.id, { next_follow_up_at: ctx.now().toISOString() });
    await addLeadActivity(ctx, thread.lead_id, "reply", { body: body.slice(0, 500), outcome: n ? "sequence stopped" : null });
  }

  await ctx.store.insert("messages", { gym_id: ctx.gym.id, thread_id: thread.id, direction: "inbound", channel: "sms", body: body.slice(0, 1600), status: "received", provider_id: meta.messageSid ?? null, created_at: ctx.now().toISOString() });
  await ctx.store.update("message_threads", thread.id, { last_message_at: ctx.now().toISOString(), unread_count: thread.unread_count + 1 });
  // Coaches' own inboxes and STOP/START don't page the gym's staff.
  if (!thread.coach_id && !stop && !start) {
    const owner = thread.lead_id ? (await ctx.store.get("leads", thread.lead_id))?.assigned_user_id : null;
    await alertStaff(ctx, "reply", { who: thread.contact_name ?? formatPhone(from), detail: body.trim().slice(0, 120), path: thread.lead_id ? `/app/leads/${thread.lead_id}` : `/app/messages?thread=${thread.id}`, refId: thread.id, assignedTo: owner });
  }
  return thread;
}

/** Retention alerts for the dashboard + automations. */
export async function retentionAlerts(ctx: Ctx) {
  const [members, ents, products, memberships, failed] = await Promise.all([
    ctx.store.list("members", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("entitlements", { where: { gym_id: ctx.gym.id, status: "active" } }),
    ctx.store.list("products", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("memberships", { where: { gym_id: ctx.gym.id } }),
    ctx.store.list("transactions", { where: { gym_id: ctx.gym.id, status: "failed" } }),
  ]);
  const views = await rankViews(ctx);
  const pname = (id: string) => products.find((p) => p.id === id)?.name ?? "Package";
  const eligible = [...views.entries()].flatMap(([memberId, vs]) => vs.filter((v) => v.eligibility.eligible).map((v) => ({ memberId, label: `${v.systemName}: ${v.eligibility.kind === "stripe" ? `stripe ${v.memberRank.stripes + 1} on ${v.rank.name}` : `promotion to ${v.eligibility.nextRankName}`}` })));
  return computeRetentionAlerts({
    now: ctx.now(), settings: ctx.gym.settings.retention,
    members: members.map((m) => ({ id: m.id, name: `${m.first_name} ${m.last_name}`, status: m.status, lastAttendedAt: m.last_attended_at ? new Date(m.last_attended_at) : null })),
    packages: ents.map((e) => ({ memberId: e.member_id, name: pname(e.product_id), creditsTotal: e.credits_total, creditsUsed: e.credits_used, status: e.status, expiresAt: e.expires_at ? new Date(e.expires_at) : null })),
    memberships: memberships.map((m) => ({ memberId: m.member_id, name: pname(m.product_id), status: m.status, currentPeriodEnd: new Date(m.current_period_end), cancelAtPeriodEnd: m.cancel_at_period_end })),
    eligible,
    failedPayments: failed.filter((f) => f.member_id).map((f) => ({ memberId: f.member_id!, amount: formatCents(f.total_cents) })),
  });
}

/** Review request after a completed private/class. */
export async function requestReview(ctx: Ctx, memberId: string) {
  if (!ctx.gym.google_review_url) throw new AppError("Add your Google review link in Settings → Branding first.");
  const m = await mustGet(ctx, "members", memberId);
  await notifyMember(ctx, m, { category: "review_request", sms: `Thanks for training with ${ctx.gym.name}, ${m.first_name}! If you have a minute, a Google review helps a lot: ${ctx.gym.google_review_url}` });
  await audit(ctx, "review.requested", "members", m.id);
}
