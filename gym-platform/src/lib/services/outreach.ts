/**
 * Payment-recovery outreach. Every message is started by a staff member; there
 * are no automatic sends here. Uses the app's existing SMS and email providers.
 *
 * Before a send:
 * - the issue must be open and belong to this gym;
 * - the member must have a valid phone/email (minors: their primary guardian)
 *   and must not have opted out of that channel;
 * - the same issue can't get the same channel twice within 24 hours, unless a
 *   manager overrides;
 * - a repeated submit (same idempotency key) returns the first attempt, never sends twice.
 * Unless OUTREACH_SEND_ENABLED=true, the message is recorded as "not sent".
 * Every attempt is appended to outreach_attempts and never edited afterwards.
 */
import type { BillingIssue, FollowupStatus, Member, MessageTemplate, OutreachAttempt } from "@/lib/data/types";
import { can } from "@/lib/auth/roles";
import { cooldownBlocks, DEFAULT_TEMPLATES, renderTemplate, unknownVars, type TemplateVar } from "@/lib/domain/billing-issues";
import { env } from "@/lib/env";
import { dateFmt, money } from "@/lib/format";
import { emailProvider } from "@/lib/messaging/email";
import { sendSms } from "@/lib/messaging/sms";
import { gymSmsFrom } from "./sms-from";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";
import { contactFor } from "./notify";

const E164 = /^\+[1-9]\d{7,14}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const SMS_MAX = 640;

export interface Reachability {
  phone: string | null; email: string | null;
  sms: { ok: boolean; why: string | null };
  email_: { ok: boolean; why: string | null };
  viaGuardian: boolean;
}

export async function reachability(ctx: Ctx, member: Member): Promise<Reachability> {
  const c = await contactFor(ctx, member);
  const viaGuardian = !member.phone && !member.email && Boolean(c.phone || c.email);
  const sms = !c.phone ? "No mobile number" : !E164.test(c.phone) ? "Phone number isn't in +1… format" : !member.sms_opt_in ? "Opted out of texts" : null;
  const email = !c.email ? "No email" : !EMAIL.test(c.email) ? "Email address looks invalid" : !member.email_opt_in ? "Opted out of email" : null;
  return { phone: c.phone, email: c.email, viaGuardian, sms: { ok: !sms, why: sms }, email_: { ok: !email, why: email } };
}

export async function templateVars(ctx: Ctx, issue: BillingIssue, member: Member): Promise<Record<TemplateVar, string>> {
  let link = `${env.appUrl}/m/pay`;
  if (issue.source !== "internal") {
    const conn = await ctx.store.first("integration_connections", { where: { gym_id: ctx.gym.id, provider: issue.source } });
    link = conn?.update_url ?? "";
  }
  return {
    first_name: member.first_name, gym_name: ctx.gym.name, amount: money(issue.amount_cents),
    membership: issue.membership_name ?? "membership",
    failed_date: issue.occurred_on ? dateFmt(`${issue.occurred_on}T12:00:00Z`, ctx.gym.timezone) : "recently",
    update_link: link,
  };
}

export async function lastSentAt(ctx: Ctx, issueId: string, channel: "sms" | "email"): Promise<string | null> {
  const last = await ctx.store.first("outreach_attempts", { where: { gym_id: ctx.gym.id, issue_id: issueId, channel, status: "sent" }, order: { column: "created_at", ascending: false } });
  return last?.created_at ?? null;
}

export async function sendOutreach(ctx: Ctx, input: {
  issueId: string; templateId: string; channel: "sms" | "email";
  /** Staff may edit the rendered text before sending. */
  body?: string | null; subject?: string | null;
  idempotencyKey: string; overrideCooldown?: boolean;
}): Promise<OutreachAttempt> {
  if (!input.idempotencyKey || input.idempotencyKey.length < 8) throw new AppError("Missing send key. Reload the page and try again.", 400, "BAD_REQUEST");
  const dup = await ctx.store.first("outreach_attempts", { where: { gym_id: ctx.gym.id, idempotency_key: input.idempotencyKey } });
  if (dup) return dup;

  const issue = await mustGet(ctx, "billing_issues", input.issueId);
  if (issue.status !== "open") throw new AppError("This issue is already resolved.", 409, "RESOLVED");
  const member = await mustGet(ctx, "members", issue.member_id);
  const tpl = await mustGet(ctx, "message_templates", input.templateId);
  if (!tpl.is_active) throw new AppError("That template is turned off.", 400, "BAD_REQUEST");
  if (tpl.channel !== input.channel) throw new AppError(`That template is for ${tpl.channel === "sms" ? "texts" : "email"}.`, 400, "BAD_REQUEST");

  const reach = await reachability(ctx, member);
  const r = input.channel === "sms" ? reach.sms : reach.email_;
  if (!r.ok) throw new AppError(`Can't ${input.channel === "sms" ? "text" : "email"} this member: ${r.why}.`, 400, "UNREACHABLE");
  const to = (input.channel === "sms" ? reach.phone : reach.email)!;

  const cd = cooldownBlocks(await lastSentAt(ctx, issue.id, input.channel), ctx.now());
  if (cd.blocked) {
    if (!input.overrideCooldown) throw new AppError(`Already ${input.channel === "sms" ? "texted" : "emailed"} about this in the last 24 hours. A manager can override.`, 409, "COOLDOWN");
    if (!can(ctx.actor.role as Parameters<typeof can>[0], "policy.override")) throw new AppError("Only an owner or manager can send again within 24 hours.", 403, "FORBIDDEN");
  }

  const vars = await templateVars(ctx, issue, member);
  const rawBody = input.body?.trim() || tpl.body;
  const rawSubject = input.channel === "email" ? (input.subject?.trim() || tpl.subject || `${ctx.gym.name}: your account`) : null;
  const bad = unknownVars(rawBody + " " + (rawSubject ?? ""));
  if (bad.length) throw new AppError(`Unknown placeholder: {${bad.join("}, {")}}`, 400, "BAD_TEMPLATE");
  if (/\{\s*update_link\s*\}/i.test(rawBody) && !vars.update_link) throw new AppError("This message uses {update_link}, but no card-update link is set for members billed outside this app. Add it in Settings → Integrations.", 400, "NO_LINK");
  const body = renderTemplate(rawBody, vars);
  const subject = rawSubject ? renderTemplate(rawSubject, vars) : null;
  if (input.channel === "sms" && body.length > SMS_MAX) throw new AppError(`Text is ${body.length} characters; keep it under ${SMS_MAX}.`, 400, "TOO_LONG");

  let status: OutreachAttempt["status"] = "not_sent";
  let error: string | null = "Sending is turned off on this server (OUTREACH_SEND_ENABLED). Nothing was sent.";
  if (env.outreachSendEnabled) {
    const res = input.channel === "sms" ? await sendSms(to, body, await gymSmsFrom(ctx.store, ctx.gym.id)) : await emailProvider().send({ to, subject: subject ?? ctx.gym.name, text: body });
    status = res.status === "failed" ? "failed" : "sent";
    error = res.error ?? null;
    await ctx.store.insert("notifications_outbox", { gym_id: ctx.gym.id, channel: input.channel, to_address: to, subject, body, category: "dunning", ref_id: issue.id, send_after: ctx.now().toISOString(), sent_at: status === "sent" ? ctx.now().toISOString() : null, status, error, created_at: ctx.now().toISOString() });
  }

  const attempt = await ctx.store.insert("outreach_attempts", {
    gym_id: ctx.gym.id, issue_id: issue.id, member_id: member.id, channel: input.channel, template_id: tpl.id, to_address: to, subject, body,
    status, error, idempotency_key: input.idempotencyKey, sent_by: ctx.actor.userId, sent_by_label: ctx.actor.label, created_at: ctx.now().toISOString(),
  });
  if (status === "sent") await ctx.store.update("billing_issues", issue.id, { last_contact_at: ctx.now().toISOString(), ...(issue.followup_status === "not_contacted" ? { followup_status: "contacted" as const } : {}) });
  await audit(ctx, "billing.outreach", "billing_issues", issue.id, { channel: input.channel, status, template: tpl.name, override: Boolean(cd.blocked && input.overrideCooldown) });
  return attempt;
}

export async function logContact(ctx: Ctx, input: { issueId: string; channel: "call" | "in_person"; note: string }): Promise<OutreachAttempt> {
  const issue = await mustGet(ctx, "billing_issues", input.issueId);
  const note = input.note.trim().slice(0, 1000);
  if (!note) throw new AppError("Add a short note about the conversation.", 400, "BAD_REQUEST");
  const attempt = await ctx.store.insert("outreach_attempts", {
    gym_id: ctx.gym.id, issue_id: issue.id, member_id: issue.member_id, channel: input.channel, body: note, status: "logged",
    sent_by: ctx.actor.userId, sent_by_label: ctx.actor.label, created_at: ctx.now().toISOString(),
  });
  await ctx.store.update("billing_issues", issue.id, { last_contact_at: ctx.now().toISOString(), ...(issue.followup_status === "not_contacted" ? { followup_status: "contacted" as const } : {}) });
  return attempt;
}

export async function setFollowup(ctx: Ctx, input: { issueId: string; followup: FollowupStatus; notes?: string | null; promisedOn?: string | null }): Promise<BillingIssue> {
  const issue = await mustGet(ctx, "billing_issues", input.issueId);
  const patch: Partial<BillingIssue> = { followup_status: input.followup };
  // "Promised to pay" can carry the date they promised; it comes back as due on that day.
  if (input.followup === "promised_to_pay") {
    const on = input.promisedOn?.trim() || null;
    if (on && !/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new AppError("Pick the date they promised to pay by.", 400, "BAD_DATE");
    if (input.promisedOn !== undefined) patch.promised_on = on;
  } else patch.promised_on = null;
  if (input.notes !== undefined && input.notes !== null) patch.staff_notes = input.notes.trim().slice(0, 4000) || null;
  if (input.followup === "resolved" && issue.status === "open") Object.assign(patch, { status: "resolved", resolved_at: ctx.now().toISOString(), resolved_reason: "staff" });
  if (input.followup !== "resolved" && issue.status === "resolved" && issue.resolved_reason === "staff") Object.assign(patch, { status: "open", resolved_at: null, resolved_reason: null });
  const out = await ctx.store.update("billing_issues", issue.id, patch);
  await audit(ctx, "billing.followup", "billing_issues", issue.id, { followup: input.followup });
  return out;
}

// ----------------------------------------------------------------- templates
export async function ensureDefaultTemplates(ctx: Ctx): Promise<void> {
  if (await ctx.store.count("message_templates", { where: { gym_id: ctx.gym.id, purpose: "billing" } })) return;
  const now = ctx.now().toISOString();
  await ctx.store.insertMany("message_templates", DEFAULT_TEMPLATES.map((t) => ({ gym_id: ctx.gym.id, purpose: "billing" as const, ...t, is_active: true, created_at: now, updated_at: now })));
}

export async function saveTemplate(ctx: Ctx, input: { id?: string | null; name: string; channel: "sms" | "email"; subject?: string | null; body: string; isActive: boolean }): Promise<MessageTemplate> {
  const name = input.name.trim().slice(0, 80);
  const body = input.body.trim();
  if (!name) throw new AppError("Give the template a name.", 400, "BAD_REQUEST");
  if (!body || body.length > 2000) throw new AppError("Message must be 1–2000 characters.", 400, "BAD_REQUEST");
  const bad = unknownVars(body + " " + (input.subject ?? ""));
  if (bad.length) throw new AppError(`Unknown placeholder: {${bad.join("}, {")}}. Use the ones listed under the form.`, 400, "BAD_TEMPLATE");
  const row = { name, channel: input.channel, subject: input.channel === "email" ? input.subject?.trim() || null : null, body, is_active: input.isActive, updated_at: ctx.now().toISOString() };
  if (input.id) { await mustGet(ctx, "message_templates", input.id); return ctx.store.update("message_templates", input.id, row); }
  return ctx.store.insert("message_templates", { gym_id: ctx.gym.id, purpose: "billing", ...row, created_at: ctx.now().toISOString() });
}

// ----------------------------------------------------------------- dashboard
export interface IssueRow { issue: BillingIssue; member: Member | null; lastAttempt: OutreachAttempt | null }
export interface IssueFilters { kind?: string; followup?: string; status?: string; source?: string; q?: string }

export async function listIssues(ctx: Ctx, f: IssueFilters): Promise<IssueRow[]> {
  const where: Record<string, unknown> = { gym_id: ctx.gym.id, status: f.status === "resolved" ? "resolved" : "open" };
  if (f.kind === "failed_payment" || f.kind === "overdue_balance") where.kind = f.kind;
  if (f.source === "internal" || f.source === "mindbody" || f.source === "zenplanner" || f.source === "manual") where.source = f.source;
  // Promises whose date has come: back on the list to chase.
  if (f.followup === "promise_due") { where.followup_status = "promised_to_pay"; where.promised_on = { lte: ctx.now().toISOString().slice(0, 10) }; }
  if (f.followup && ["not_contacted", "contacted", "promised_to_pay", "no_response", "resolved"].includes(f.followup)) where.followup_status = f.followup;
  const issues = await ctx.store.list("billing_issues", { where: where as never, order: { column: "occurred_on", ascending: false } });
  const memberIds = [...new Set(issues.map((i) => i.member_id))];
  const members = memberIds.length ? await ctx.store.list("members", { where: { gym_id: ctx.gym.id, id: { in: memberIds } } }) : [];
  const attempts = issues.length ? await ctx.store.list("outreach_attempts", { where: { gym_id: ctx.gym.id, issue_id: { in: issues.map((i) => i.id) } }, order: { column: "created_at", ascending: false } }) : [];
  const mById = new Map(members.map((m) => [m.id, m]));
  const lastBy = new Map<string, OutreachAttempt>();
  for (const a of attempts) if (!lastBy.has(a.issue_id)) lastBy.set(a.issue_id, a);
  const q = f.q?.trim().toLowerCase();
  return issues
    .map((issue) => ({ issue, member: mById.get(issue.member_id) ?? null, lastAttempt: lastBy.get(issue.id) ?? null }))
    .filter((r) => !q || `${r.member?.first_name} ${r.member?.last_name} ${r.member?.email ?? ""} ${r.member?.phone ?? ""}`.toLowerCase().includes(q));
}
