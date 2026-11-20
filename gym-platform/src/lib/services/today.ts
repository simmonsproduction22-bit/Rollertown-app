/**
 * The staff home screen ("Today"): one list of what needs a person now, in
 * the order it costs the gym most to leave it:
 *   1. missed calls nobody has called back,
 *   2. members who owe money,
 *   3. leads waiting on the gym (replied, new, follow-up due, missed trial).
 * Each item carries what its buttons need, so the page can act on it in place.
 * Read-only: every action goes through the existing services.
 */
import type { BillingIssue, CallEvent, Lead, Member, MessageTemplate } from "@/lib/data/types";
import { formatPhone, leadDisplayName } from "@/lib/domain/contact-rules";
import { renderTemplate } from "@/lib/domain/billing-issues";
import { can } from "@/lib/auth/roles";
import type { Role } from "@/lib/data/types";
import { openMissedCalls } from "./calls";
import { followUpQueue, trialClassOptions, type FollowUpReason } from "./leads";
import { reachability, templateVars } from "./outreach";
import { recordBlockedReason, recoverySummary } from "./recovery";
import { gymLocalDate } from "./payouts";
import type { Ctx } from "./context";

export interface TodayCall { call: CallEvent; who: string; lead: Lead | null; member: Member | null; isMember: boolean }
export interface TodayDebt { issue: BillingIssue; member: Member; text: { templateId: string; body: string } | null; cantText: string | null; payBlocked: string | null }
export interface TodayLead { lead: Lead; reason: FollowUpReason; since: string; who: string; canText: boolean }
export interface TodayClass { id: string; name: string; startsAt: string; booked: number; capacity: number; now: boolean }

export interface Today {
  calls: TodayCall[]; debts: TodayDebt[]; leads: TodayLead[];
  stats: { recoveredCents: number; owedCents: number; activeMembers: number; newThisMonth: number; nextClass: TodayClass | null };
  trialClasses: { id: string; label: string; full: boolean }[];
  /** What this role may act on. */
  can: { calls: boolean; money: boolean; leads: boolean };
}

const BOOKED = new Set<string>(["booked", "attended", "checked_in"]);

export const REASON_TEXT: Record<FollowUpReason, string> = {
  replied: "Replied, waiting on you",
  missed_call: "Called, no one picked up",
  new: "New, not contacted yet",
  due: "Follow-up is due",
  missed_trial: "Missed their trial class",
};

export async function buildToday(ctx: Ctx, role: Role): Promise<Today> {
  const gym = ctx.gym.id;
  const may = { calls: can(role, "leads.manage"), money: can(role, "billing.outreach"), leads: can(role, "leads.manage") };
  const today = gymLocalDate(ctx);
  const [calls, queue, issues, members, summary, trialClasses, templates, sessions] = await Promise.all([
    may.calls ? openMissedCalls(ctx) : Promise.resolve([]),
    may.leads ? followUpQueue(ctx) : Promise.resolve([]),
    may.money ? ctx.store.list("billing_issues", { where: { gym_id: gym, status: "open" } }) : Promise.resolve([]),
    ctx.store.list("members", { where: { gym_id: gym } }),
    may.money ? recoverySummary(ctx, 30) : Promise.resolve(null),
    may.leads ? trialClassOptions(ctx) : Promise.resolve([]),
    may.money ? ctx.store.list("message_templates", { where: { gym_id: gym, purpose: "billing", is_active: true, channel: "sms" } }) : Promise.resolve([] as MessageTemplate[]),
    ctx.store.list("class_sessions", { where: { gym_id: gym, starts_at: { gte: new Date(ctx.now().getTime() - 3_600_000).toISOString() } }, order: { column: "starts_at" } }),
  ]);
  const memberById = new Map(members.map((m) => [m.id, m]));

  const leadIds = [...new Set(calls.map((c) => c.lead_id).filter((x): x is string => !!x))];
  const callLeads = leadIds.length ? await ctx.store.list("leads", { where: { gym_id: gym, id: { in: leadIds } } }) : [];
  const todayCalls: TodayCall[] = [...calls].reverse().map((call) => {
    const lead = callLeads.find((l) => l.id === call.lead_id) ?? null;
    const member = call.member_id ? memberById.get(call.member_id) ?? null : null;
    const who = member ? `${member.first_name} ${member.last_name ?? ""}`.trim() : lead && lead.first_name !== "Unknown" ? leadDisplayName(lead) : call.from_phone ? formatPhone(call.from_phone) : "Unknown number";
    return { call, who, lead, member, isMember: !!member };
  });

  // A promise that's due first, then the biggest amounts.
  const sortedIssues = [...issues].sort((a, b) => Number(!!b.promised_on && b.promised_on <= today) - Number(!!a.promised_on && a.promised_on <= today) || b.amount_cents - a.amount_cents);
  const tpl = templates[0] ?? null;
  const debts: TodayDebt[] = [];
  for (const issue of sortedIssues) {
    const member = memberById.get(issue.member_id);
    if (!member) continue;
    const reach = await reachability(ctx, member);
    const text = tpl && reach.sms.ok ? { templateId: tpl.id, body: renderTemplate(tpl.body, await templateVars(ctx, issue, member)) } : null;
    debts.push({ issue, member, text, cantText: reach.sms.ok ? (tpl ? null : "No text template is turned on (Settings → Templates).") : reach.sms.why, payBlocked: await recordBlockedReason(ctx, issue) });
  }

  const leads: TodayLead[] = queue.map((q) => ({ lead: q.lead, reason: q.reason, since: q.since, who: leadDisplayName(q.lead), canText: !!q.lead.phone && !q.lead.sms_opt_out }));

  // The class on now, or the next one today.
  const now = ctx.now().toISOString();
  const todays = sessions.filter((x) => gymLocalDate(ctx, new Date(x.starts_at)) === today && !x.is_cancelled);
  const current = todays.find((x) => x.starts_at <= now && x.ends_at > now) ?? todays.find((x) => x.starts_at > now) ?? null;
  let nextClass: TodayClass | null = null;
  if (current) {
    const [type, bookings] = await Promise.all([
      ctx.store.get("class_types", current.class_type_id),
      ctx.store.list("class_bookings", { where: { session_id: current.id } }),
    ]);
    nextClass = { id: current.id, name: type?.name ?? "Class", startsAt: current.starts_at, booked: bookings.filter((b) => BOOKED.has(b.status)).length, capacity: current.capacity, now: current.starts_at <= now };
  }

  const monthStart = `${today.slice(0, 8)}01`;
  return {
    calls: todayCalls, debts, leads, trialClasses, can: may,
    stats: {
      recoveredCents: summary?.recoveredCents ?? 0, owedCents: summary?.openCents ?? 0,
      activeMembers: members.filter((m) => m.status === "active").length,
      newThisMonth: members.filter((m) => m.status === "active" && m.created_at.slice(0, 10) >= monthStart).length,
      nextClass,
    },
  };
}
