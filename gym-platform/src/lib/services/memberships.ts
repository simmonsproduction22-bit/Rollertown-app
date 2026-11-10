import { z } from "zod";
import { statusAfterMembershipEnds } from "@/lib/domain/member-status";
import { contractEndsOn } from "@/lib/domain/plans";
import type { Membership } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { chargeAndSplit } from "./checkout";
import { startAutomations } from "./comms";
import { audit, mustGet, type Ctx } from "./context";
import { emitWebhook } from "./webhooks";

const day = (ctx: Ctx, d: Date = ctx.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(d);

/** Did this member ever pay for a membership? (Imported memberships count: the old system billed them.) */
export async function everPaidMembership(ctx: Ctx, memberId: string): Promise<boolean> {
  const memberships = await ctx.store.list("memberships", { where: { member_id: memberId } });
  if (memberships.some((m) => m.price_cents > 0)) return true;
  const txns = await ctx.store.list("transactions", { where: { member_id: memberId, status: { in: ["succeeded", "partially_refunded", "refunded"] } } });
  return txns.some((t) => t.membership_id && t.total_cents > 0);
}

/**
 * After a membership ends, set the member's status: alumni if they ever paid
 * (and start the win-back automation), otherwise they stay a prospect.
 * Does nothing while they still have another live membership.
 */
export async function settleMemberAfterMembershipEnds(ctx: Ctx, memberId: string): Promise<string> {
  const member = await mustGet(ctx, "members", memberId);
  const live = await ctx.store.list("memberships", { where: { member_id: member.id, status: { in: ["active", "frozen", "past_due"] } } });
  if (live.length) return member.status;
  const next = statusAfterMembershipEnds({ current: member.status, everPaid: await everPaidMembership(ctx, member.id) });
  if (next === member.status) return next;
  await ctx.store.update("members", member.id, { status: next });
  if (next === "alumni") {
    await startAutomations(ctx, "alumni_created", { memberId: member.id });
    await emitWebhook(ctx, "member.alumni", { member_id: member.id });
  }
  await audit(ctx, "member.status_changed", "members", member.id, { from: member.status, to: next, reason: "membership_ended" });
  return next;
}

export const cancelMembershipSchema = z.object({
  membershipId: z.string().uuid(),
  when: z.enum(["now", "period_end"]).default("period_end"),
  reason: z.string().trim().max(300).optional(),
  /** Managers only: end a contract plan before its minimum term. */
  overrideContract: z.boolean().default(false),
});

/**
 * Cancel now, or at the end of the paid period (the cron finishes it).
 * Contract plans can't end before their minimum term unless a manager
 * overrides (written to the audit log).
 */
export async function cancelMembership(ctx: Ctx, input: z.input<typeof cancelMembershipSchema>): Promise<Membership> {
  const a = cancelMembershipSchema.parse(input);
  const ms = await mustGet(ctx, "memberships", a.membershipId);
  if (ms.status === "cancelled" || ms.status === "expired") throw new AppError("This membership has already ended.");
  const plan = await ctx.store.get("products", ms.product_id);
  const contractEnd = contractEndsOn(ms.started_on, plan?.contract_months ?? null);
  const endsOn = a.when === "now" ? day(ctx) : ms.current_period_end;
  if (contractEnd && endsOn < contractEnd) {
    if (!a.overrideContract) throw new AppError(`${plan?.name ?? "This plan"} has a ${plan?.contract_months}-month commitment until ${contractEnd}. A manager can override.`, 409, "UNDER_CONTRACT");
    await audit(ctx, "membership.contract_override", "memberships", ms.id, { contract_ends_on: contractEnd, reason: a.reason ?? null });
  }
  // Real Stripe: the subscription is the source of truth for billing, so stop it there too.
  if (ms.stripe_subscription_id) await ctx.payments.cancelSubscription({ subscriptionId: ms.stripe_subscription_id, atPeriodEnd: a.when === "period_end" });
  if (a.when === "period_end") {
    const updated = await ctx.store.update("memberships", ms.id, { cancel_at_period_end: true });
    await audit(ctx, "membership.cancel_scheduled", "memberships", ms.id, { ends_on: ms.current_period_end, reason: a.reason ?? null });
    return updated;
  }
  const updated = await ctx.store.update("memberships", ms.id, { status: "cancelled", cancelled_on: day(ctx), cancel_at_period_end: false });
  await audit(ctx, "membership.cancelled", "memberships", ms.id, { reason: a.reason ?? null });
  await settleMemberAfterMembershipEnds(ctx, ms.member_id);
  return updated;
}

/** Cron: end memberships scheduled to cancel whose paid period is over. */
export async function finishScheduledCancellations(ctx: Ctx): Promise<number> {
  const today = day(ctx);
  const due = (await ctx.store.list("memberships", { where: { gym_id: ctx.gym.id, cancel_at_period_end: true, status: { in: ["active", "frozen", "past_due"] } } })).filter((m) => m.current_period_end < today);
  for (const ms of due) {
    await ctx.store.update("memberships", ms.id, { status: "cancelled", cancelled_on: ms.current_period_end, cancel_at_period_end: false });
    await settleMemberAfterMembershipEnds(ctx, ms.member_id);
  }
  return due.length;
}

export const freezeSchema = z.object({
  membershipId: z.string().uuid(),
  startsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endsOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(300).optional(),
});

const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

/**
 * Put a membership on hold, following the plan's freeze rules: whether holds
 * are allowed, the most hold days per rolling year, and the hold fee (charged
 * to the card on file before the hold starts).
 */
export async function freezeMembership(ctx: Ctx, input: z.input<typeof freezeSchema>) {
  const a = freezeSchema.parse(input);
  const ms = await mustGet(ctx, "memberships", a.membershipId);
  if (!["active", "past_due"].includes(ms.status)) throw new AppError(`Only active memberships can be frozen (this one is ${ms.status.replace("_", " ")}).`);
  if (a.endsOn <= a.startsOn) throw new AppError("Hold must end after it starts.");
  const plan = await mustGet(ctx, "products", ms.product_id);
  if (!plan.freeze_allowed) throw new AppError(`The ${plan.name} plan doesn't allow holds. Change it in Settings → Memberships.`);
  const days = daysBetween(a.startsOn, a.endsOn);
  const yearAgo = day(ctx, new Date(Date.parse(a.startsOn) - 365 * 86_400_000));
  const used = (await ctx.store.list("membership_holds", { where: { membership_id: ms.id } }))
    .filter((h) => h.ends_on > yearAgo)
    .reduce((s, h) => s + daysBetween(h.starts_on < yearAgo ? yearAgo : h.starts_on, h.ends_on), 0);
  if (used + days > plan.freeze_max_days_year) {
    throw new AppError(`${plan.name} allows ${plan.freeze_max_days_year} hold days a year. ${Math.max(0, plan.freeze_max_days_year - used)} left.`);
  }
  let feeTxnId: string | null = null;
  if (plan.freeze_fee_cents > 0) {
    const member = await mustGet(ctx, "members", ms.member_id);
    const txn = await chargeAndSplit(ctx, { member, coach: null, product: null, totalCents: plan.freeze_fee_cents, description: `Hold fee: ${plan.name}`, items: [{ name: "Membership hold fee", quantity: 1, unit_price_cents: plan.freeze_fee_cents }] });
    if (txn.status !== "succeeded") throw new AppError(`Hold fee failed: ${txn.failure_reason ?? "card declined"}`, 402, "PAYMENT_FAILED");
    feeTxnId = txn.id;
  }
  if (ms.stripe_subscription_id) await ctx.payments.pauseSubscription({ subscriptionId: ms.stripe_subscription_id, resumesAt: a.endsOn });
  await ctx.store.insert("membership_holds", { gym_id: ctx.gym.id, membership_id: ms.id, starts_on: a.startsOn, ends_on: a.endsOn, reason: a.reason ?? null, fee_cents: plan.freeze_fee_cents, created_at: ctx.now().toISOString() });
  const end = new Date(Date.parse(ms.current_period_end) + days * 86_400_000).toISOString().slice(0, 10);
  await ctx.store.update("memberships", ms.id, { status: "frozen", current_period_end: end });
  await ctx.store.update("members", ms.member_id, { status: "frozen" });
  await audit(ctx, "membership.frozen", "memberships", ms.id, { days, fee_cents: plan.freeze_fee_cents, fee_transaction_id: feeTxnId });
  return { days, feeCents: plan.freeze_fee_cents, daysLeft: plan.freeze_max_days_year - used - days };
}
