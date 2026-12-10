import { z } from "zod";
import {
  lessonAccrual, packageLessonShare, payoutPeriodFor, previousPeriod, refundClawback, sessionShareFromPrice, toCsv, centsToDecimal,
  type PayoutSchedule,
} from "@/lib/domain/payouts";
import type { Coach, CoachLedgerEntry, CoachPayoutPeriod, PrivateBooking } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";

/**
 * Gym-managed coach payouts.
 *
 *  - Card money (minus the platform fee) goes to the gym. Coaches have no
 *    Stripe accounts and receive no transfers.
 *  - A coach earns their split of a private lesson when it is marked done
 *    ("Lesson done"). That writes one ledger entry per participant, once.
 *      card:    the coach split of that participant's charge (net of refunds)
 *      credits: the package's coach pool spread over its original credits
 *  - No-shows and late cancels: the gym keeps any fee or used credit and the
 *    coach accrues nothing (the lesson never reaches "completed").
 *  - Refund before "Lesson done": the pool shrinks, so nothing (or less) accrues.
 *    Refund after: unpaid entries shrink; if already paid, a negative
 *    adjustment comes off the next payout.
 *  - The owner pays each coach per period (weekly by default, or biweekly)
 *    and marks it paid with a reference. Pending mat rent set to "payout
 *    offset" is deducted at that point.
 */

export function payoutSchedule(ctx: Ctx): PayoutSchedule {
  return ctx.gym.settings.payouts?.schedule ?? "weekly";
}

export function gymLocalDate(ctx: Ctx, d: Date = ctx.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(d);
}

const net = (s: { amount_cents: number; reversed_cents: number }) => s.amount_cents - s.reversed_cents;

async function coachLine(ctx: Ctx, transactionId: string, coachId: string) {
  const lines = await ctx.store.list("splits", { where: { transaction_id: transactionId, party: "coach" } });
  return lines.find((l) => l.coach_id === coachId) ?? null;
}

async function accruedAgainst(ctx: Ctx, transactionId: string, coachId: string): Promise<{ total: number; entries: CoachLedgerEntry[] }> {
  const entries = (await ctx.store.list("coach_ledger_entries", { where: { transaction_id: transactionId, coach_id: coachId } })).filter((e) => e.status !== "void" && e.kind !== "rent");
  return { total: entries.reduce((a, e) => a + e.amount_cents, 0), entries };
}

async function originalCredits(ctx: Ctx, entitlementId: string, fallback: number): Promise<number> {
  const purchases = await ctx.store.list("credit_ledger", { where: { entitlement_id: entitlementId, reason: "purchase" } });
  const total = purchases.reduce((a, l) => a + Math.max(0, l.delta), 0);
  return total > 0 ? total : fallback;
}

export const lessonSchema = z.object({ bookingId: z.string().uuid() });

/**
 * "Lesson done": confirmed → completed, and accrue what the coach earned.
 * Safe to call twice: a completed lesson returns its existing entries.
 */
export async function completePrivateLesson(ctx: Ctx, input: z.input<typeof lessonSchema>): Promise<{ booking: PrivateBooking; entries: CoachLedgerEntry[]; totalCents: number }> {
  const { bookingId } = lessonSchema.parse(input);
  const b = await mustGet(ctx, "private_bookings", bookingId);
  if (b.status === "completed") {
    const entries = await ctx.store.list("coach_ledger_entries", { where: { private_booking_id: b.id, kind: "lesson" } });
    return { booking: b, entries, totalCents: entries.filter((e) => e.status !== "void").reduce((a, e) => a + e.amount_cents, 0) };
  }
  if (b.status !== "confirmed") throw new AppError(`Only confirmed lessons can be marked done (this one is ${b.status.replace("_", " ")}).`);
  if (new Date(b.starts_at) > ctx.now()) throw new AppError("You can mark a lesson done once it has started.");
  const coach = await mustGet(ctx, "coaches", b.coach_id);
  const lt = await ctx.store.get("lesson_types", b.lesson_type_id);
  const parts = (await ctx.store.list("private_booking_participants", { where: { booking_id: b.id } })).sort((x, y) => x.id.localeCompare(y.id));
  const earnedOn = gymLocalDate(ctx, new Date(b.starts_at));
  const nowIso = ctx.now().toISOString();
  const label = lt?.name ?? "Private lesson";

  // Per-session mat rent is taken once per lesson. Card sales already took it
  // at charge time (see bookPrivate), so only credit-paid lessons deduct it here.
  const anyCard = parts.some((p) => p.transaction_id ?? (parts.length === 1 ? b.transaction_id : null));
  let rentLeft = coach.rent_model === "per_session" && !anyCard ? coach.rent_amount_cents : 0;

  const entries: CoachLedgerEntry[] = [];
  for (const p of parts) {
    const existing = await ctx.store.first("coach_ledger_entries", { where: { private_booking_id: b.id, member_id: p.member_id, kind: "lesson" } });
    if (existing) { entries.push(existing); continue; }
    const txnId = p.transaction_id ?? (parts.length === 1 ? b.transaction_id : null);
    const entId = p.entitlement_id ?? (parts.length === 1 ? b.entitlement_id : null);
    let amount = 0;
    let description: string;
    let transactionId: string | null = null;

    if (entId) {
      const ent = await mustGet(ctx, "entitlements", entId);
      // The credit must be this participant's, and really spent on this lesson (bookPrivate writes that ledger row).
      const spent = ent.member_id === p.member_id && await ctx.store.first("credit_ledger", { where: { entitlement_id: ent.id, ref_id: b.id, reason: "booking" } });
      if (!spent) {
        await writeLesson(ctx, { b, coach, memberId: p.member_id, amount: 0, description: `${label}: no credit was used for this lesson. Add an adjustment if the coach is owed.`, transactionId: null, entitlementId: null, earnedOn, nowIso }, entries);
        continue;
      }
      const credits = await originalCredits(ctx, ent.id, ent.credits_total);
      const index = await ctx.store.count("coach_ledger_entries", { where: { entitlement_id: ent.id, kind: "lesson" } });
      const pkgTxn = ent.transaction_id ? await ctx.store.get("transactions", ent.transaction_id) : null;
      const pool = pkgTxn ? await coachLine(ctx, pkgTxn.id, coach.id) : null;
      if (pkgTxn && pool) {
        const remaining = net(pool) - (await accruedAgainst(ctx, pkgTxn.id, coach.id)).total;
        amount = lessonAccrual({ shareCents: packageLessonShare(pool.amount_cents, credits, index), rentCents: rentLeft, remainingPoolCents: remaining });
      } else {
        // Gym-wide package (no coach split at sale): the session's slice of what was paid, on this coach's terms.
        const paid = pkgTxn ? pkgTxn.total_cents - pkgTxn.refunded_cents : ent.amount_paid_cents;
        amount = lessonAccrual({ shareCents: sessionShareFromPrice({ paidCents: Math.max(0, paid), originalCredits: credits, lessonIndex: index, platformFeeBps: ctx.gym.platform_fee_bps, coachId: coach.id, coachSplitBps: coach.default_coach_split_bps }), rentCents: rentLeft });
      }
      transactionId = pkgTxn?.id ?? null;
      rentLeft = 0;
      description = `${label}: package lesson ${index + 1} of ${credits}`;
      await writeLesson(ctx, { b, coach, memberId: p.member_id, amount, description, transactionId, entitlementId: ent.id, earnedOn, nowIso }, entries);
      continue;
    }
    if (txnId) {
      const txn = await mustGet(ctx, "transactions", txnId);
      const line = await coachLine(ctx, txn.id, coach.id);
      if (line) {
        const remaining = net(line) - (await accruedAgainst(ctx, txn.id, coach.id)).total;
        amount = lessonAccrual({ shareCents: remaining, remainingPoolCents: remaining });
      }
      transactionId = txn.id;
      description = line ? `${label}: card payment${txn.refunded_cents ? " (after refund)" : ""}` : `${label}: no coach split on this payment`;
    } else {
      description = `${label}: no payment linked. Add an adjustment if the coach is owed.`;
    }
    await writeLesson(ctx, { b, coach, memberId: p.member_id, amount, description, transactionId, entitlementId: null, earnedOn, nowIso }, entries);
  }

  const booking = await ctx.store.update("private_bookings", b.id, { status: "completed" });
  const totalCents = entries.filter((e) => e.status !== "void").reduce((a, e) => a + e.amount_cents, 0);
  await audit(ctx, "lesson.completed", "private_bookings", b.id, { coach_id: coach.id, accrued_cents: totalCents, participants: parts.length });
  return { booking, entries, totalCents };
}

async function writeLesson(ctx: Ctx, a: { b: PrivateBooking; coach: Coach; memberId: string; amount: number; description: string; transactionId: string | null; entitlementId: string | null; earnedOn: string; nowIso: string }, out: CoachLedgerEntry[]) {
  out.push(await ctx.store.insert("coach_ledger_entries", {
    gym_id: ctx.gym.id, coach_id: a.coach.id, kind: "lesson", private_booking_id: a.b.id, member_id: a.memberId, transaction_id: a.transactionId,
    entitlement_id: a.entitlementId, mat_rent_charge_id: null, amount_cents: a.amount, status: a.amount === 0 ? "void" : "unpaid", payout_period_id: null,
    earned_on: a.earnedOn, description: a.description, created_by: ctx.actor.userId, created_at: a.nowIso,
  }));
}

/** No-show: the gym keeps the payment or the used credit; the coach is not owed a split. */
export async function markPrivateNoShow(ctx: Ctx, input: z.input<typeof lessonSchema>): Promise<PrivateBooking> {
  const { bookingId } = lessonSchema.parse(input);
  const b = await mustGet(ctx, "private_bookings", bookingId);
  if (b.status !== "confirmed") throw new AppError(`Only confirmed lessons can be marked no-show (this one is ${b.status.replace("_", " ")}).`);
  if (new Date(b.starts_at) > ctx.now()) throw new AppError("You can mark a no-show once the lesson has started.");
  const booking = await ctx.store.update("private_bookings", b.id, { status: "no_show" });
  await audit(ctx, "lesson.no_show", "private_bookings", b.id, { coach_id: b.coach_id });
  return booking;
}

/**
 * Called after every refund. If the coach already accrued more against this
 * payment than its coach pool now holds, take the difference back: shrink
 * unpaid entries first, then add a negative adjustment for what was paid out.
 */
export async function reconcileLedgerAfterRefund(ctx: Ctx, transactionId: string): Promise<{ clawbackCents: number }> {
  const lines = await ctx.store.list("splits", { where: { transaction_id: transactionId, party: "coach" } });
  let clawbackCents = 0;
  for (const line of lines) {
    if (!line.coach_id) continue;
    const { total, entries } = await accruedAgainst(ctx, transactionId, line.coach_id);
    let left = refundClawback({ accruedCents: total, poolNetCents: net(line) });
    if (left === 0) continue;
    clawbackCents += left;
    const unpaid = entries.filter((e) => e.status === "unpaid" && e.amount_cents > 0).sort((x, y) => y.created_at.localeCompare(x.created_at));
    for (const e of unpaid) {
      if (left === 0) break;
      const take = Math.min(left, e.amount_cents);
      const amount = e.amount_cents - take;
      await ctx.store.update("coach_ledger_entries", e.id, { amount_cents: amount, status: amount === 0 ? "void" : "unpaid", description: `${e.description} (reduced by refund)` });
      left -= take;
    }
    if (left > 0) {
      const txn = await ctx.store.get("transactions", transactionId);
      await ctx.store.insert("coach_ledger_entries", {
        gym_id: ctx.gym.id, coach_id: line.coach_id, kind: "adjustment", private_booking_id: null, member_id: txn?.member_id ?? null, transaction_id: transactionId,
        entitlement_id: null, mat_rent_charge_id: null, amount_cents: -left, status: "unpaid", payout_period_id: null, earned_on: gymLocalDate(ctx),
        description: `Refund after payout: ${txn?.description ?? "payment"}`, created_by: ctx.actor.userId, created_at: ctx.now().toISOString(),
      });
    }
  }
  return { clawbackCents };
}

export const adjustmentSchema = z.object({
  coachId: z.string().uuid(),
  amountCents: z.number().int().refine((v) => v !== 0, "Amount can't be zero").refine((v) => Math.abs(v) <= 1_000_000, "Amount is too large"),
  description: z.string().trim().min(3, "Say what the adjustment is for").max(200),
});

/** Manual correction (bonus, cash lesson, mistake). Positive = gym owes more. */
export async function addAdjustment(ctx: Ctx, input: z.input<typeof adjustmentSchema>): Promise<CoachLedgerEntry> {
  const a = adjustmentSchema.parse(input);
  const coach = await mustGet(ctx, "coaches", a.coachId);
  const entry = await ctx.store.insert("coach_ledger_entries", {
    gym_id: ctx.gym.id, coach_id: coach.id, kind: "adjustment", private_booking_id: null, member_id: null, transaction_id: null, entitlement_id: null,
    mat_rent_charge_id: null, amount_cents: a.amountCents, status: "unpaid", payout_period_id: null, earned_on: gymLocalDate(ctx),
    description: a.description, created_by: ctx.actor.userId, created_at: ctx.now().toISOString(),
  });
  await audit(ctx, "payout.adjustment", "coaches", coach.id, { amount_cents: a.amountCents, description: a.description });
  return entry;
}

export interface OwedPeriod { start: string; end: string; amountCents: number; entryCount: number; closed: boolean }
export interface CoachOwed { coach: Coach; unpaidCents: number; rentToOffsetCents: number; periods: OwedPeriod[]; lastPaid: CoachPayoutPeriod | null }

/** Owner view: what each coach is owed, grouped into payout periods. */
export async function owedByCoach(ctx: Ctx): Promise<CoachOwed[]> {
  const schedule = payoutSchedule(ctx);
  const today = gymLocalDate(ctx);
  const [coaches, entries, rent, paid] = await Promise.all([
    ctx.store.list("coaches", { where: { gym_id: ctx.gym.id }, order: { column: "display_name" } }),
    ctx.store.list("coach_ledger_entries", { where: { gym_id: ctx.gym.id, status: "unpaid" } }),
    ctx.store.list("mat_rent_charges", { where: { gym_id: ctx.gym.id, status: "pending", collected_from: "payout_offset" } }),
    ctx.store.list("coach_payout_periods", { where: { gym_id: ctx.gym.id, status: "paid" }, order: { column: "period_end", ascending: false } }),
  ]);
  return coaches.map((coach) => {
    const mine = entries.filter((e) => e.coach_id === coach.id);
    const byPeriod = new Map<string, OwedPeriod>();
    for (const e of mine) {
      const p = payoutPeriodFor(e.earned_on, schedule);
      const cur = byPeriod.get(p.start) ?? { ...p, amountCents: 0, entryCount: 0, closed: p.end < today };
      cur.amountCents += e.amount_cents;
      cur.entryCount += 1;
      byPeriod.set(p.start, cur);
    }
    return {
      coach,
      unpaidCents: mine.reduce((a, e) => a + e.amount_cents, 0),
      rentToOffsetCents: rent.filter((r) => r.coach_id === coach.id && r.period_end <= today).reduce((a, r) => a + r.amount_cents, 0),
      periods: [...byPeriod.values()].sort((x, y) => x.start.localeCompare(y.start)),
      lastPaid: paid.find((p) => p.coach_id === coach.id) ?? null,
    };
  }).filter((c) => c.unpaidCents !== 0 || c.periods.length || c.lastPaid || c.coach.accepts_privates);
}

export const markPaidSchema = z.object({
  coachId: z.string().uuid(),
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reference: z.string().trim().max(120).optional().default(""),
  note: z.string().trim().max(500).optional().default(""),
});

/**
 * Record that the gym paid a coach for a period. Settles every unpaid entry
 * earned on or before the period end (stragglers from earlier periods too),
 * and deducts pending mat rent marked "payout offset" that is due by then.
 */
export async function markPeriodPaid(ctx: Ctx, input: z.input<typeof markPaidSchema>): Promise<CoachPayoutPeriod> {
  const a = markPaidSchema.parse(input);
  if (a.periodEnd < a.periodStart) throw new AppError("Period end is before its start.");
  if (a.periodStart > gymLocalDate(ctx)) throw new AppError("That period hasn't started yet.");
  const coach = await mustGet(ctx, "coaches", a.coachId);
  const dup = await ctx.store.first("coach_payout_periods", { where: { gym_id: ctx.gym.id, coach_id: coach.id, period_start: a.periodStart, period_end: a.periodEnd } });
  if (dup) throw new AppError(`Already marked paid on ${dup.paid_at.slice(0, 10)}${dup.reference ? ` (ref ${dup.reference})` : ""}.`, 409, "ALREADY_PAID");

  const entries = (await ctx.store.list("coach_ledger_entries", { where: { gym_id: ctx.gym.id, coach_id: coach.id, status: "unpaid" } })).filter((e) => e.earned_on <= a.periodEnd);
  const rent = (await ctx.store.list("mat_rent_charges", { where: { gym_id: ctx.gym.id, coach_id: coach.id, status: "pending", collected_from: "payout_offset" } })).filter((r) => r.period_end <= a.periodEnd);
  const total = entries.reduce((s, e) => s + e.amount_cents, 0) - rent.reduce((s, r) => s + r.amount_cents, 0);
  if (entries.length === 0 && rent.length === 0) throw new AppError("Nothing is owed for this period.");
  if (total < 0) throw new AppError(`Rent and adjustments (${centsToDecimal(-total)}) are more than what's owed. Nothing to pay; the balance carries to the next period.`);

  const nowIso = ctx.now().toISOString();
  const period = await ctx.store.insert("coach_payout_periods", {
    gym_id: ctx.gym.id, coach_id: coach.id, period_start: a.periodStart, period_end: a.periodEnd, amount_cents: total, entry_count: entries.length + rent.length,
    status: "paid", paid_at: nowIso, paid_by: ctx.actor.userId, paid_by_label: ctx.actor.label, reference: a.reference || null, note: a.note || null, created_at: nowIso,
  });
  for (const e of entries) await ctx.store.update("coach_ledger_entries", e.id, { status: "paid", payout_period_id: period.id });
  for (const r of rent) {
    await ctx.store.insert("coach_ledger_entries", {
      gym_id: ctx.gym.id, coach_id: coach.id, kind: "rent", private_booking_id: null, member_id: null, transaction_id: null, entitlement_id: null,
      mat_rent_charge_id: r.id, amount_cents: -r.amount_cents, status: "paid", payout_period_id: period.id, earned_on: r.period_end,
      description: `Mat rent ${r.period_start} to ${r.period_end}`, created_by: ctx.actor.userId, created_at: nowIso,
    });
    await ctx.store.update("mat_rent_charges", r.id, { status: "collected" });
  }
  await audit(ctx, "payout.marked_paid", "coaches", coach.id, { period_start: a.periodStart, period_end: a.periodEnd, amount_cents: total, reference: a.reference || null });
  return period;
}

export async function setPayoutSchedule(ctx: Ctx, schedule: PayoutSchedule): Promise<void> {
  if (schedule !== "weekly" && schedule !== "biweekly") throw new AppError("Pick weekly or biweekly.");
  await ctx.store.update("gyms", ctx.gym.id, { settings: { ...ctx.gym.settings, payouts: { schedule } } });
  await audit(ctx, "payout.schedule_changed", "gyms", ctx.gym.id, { schedule });
}

/** The period to suggest paying next: the last closed one. */
export function suggestedPeriod(ctx: Ctx): { start: string; end: string } {
  return previousPeriod(gymLocalDate(ctx), payoutSchedule(ctx));
}

const CSV_HEAD = ["coach", "period_start", "period_end", "earned_on", "kind", "description", "member", "amount", "status", "paid_at", "reference"];

/** CSV of one paid period (all its entries), or of everything still unpaid. */
export async function payoutCsv(ctx: Ctx, which: { periodId: string } | { outstanding: true }): Promise<{ fileName: string; csv: string; rowCount: number }> {
  const schedule = payoutSchedule(ctx);
  const coaches = await ctx.store.list("coaches", { where: { gym_id: ctx.gym.id } });
  const coachName = (id: string) => coaches.find((c) => c.id === id)?.display_name ?? id;
  let entries: CoachLedgerEntry[];
  let period: CoachPayoutPeriod | null = null;
  if ("periodId" in which) {
    period = await mustGet(ctx, "coach_payout_periods", which.periodId);
    entries = await ctx.store.list("coach_ledger_entries", { where: { payout_period_id: period.id } });
  } else {
    entries = await ctx.store.list("coach_ledger_entries", { where: { gym_id: ctx.gym.id, status: "unpaid" } });
  }
  entries.sort((x, y) => coachName(x.coach_id).localeCompare(coachName(y.coach_id)) || x.earned_on.localeCompare(y.earned_on));
  const memberIds = [...new Set(entries.map((e) => e.member_id).filter((x): x is string => !!x))];
  const members = memberIds.length ? await ctx.store.list("members", { where: { id: { in: memberIds } } }) : [];
  const rows = entries.map((e) => {
    const p = period ? { start: period.period_start, end: period.period_end } : payoutPeriodFor(e.earned_on, schedule);
    const m = members.find((x) => x.id === e.member_id);
    return [coachName(e.coach_id), p.start, p.end, e.earned_on, e.kind, e.description, m ? `${m.first_name} ${m.last_name}` : "", centsToDecimal(e.amount_cents), e.status, period?.paid_at.slice(0, 10) ?? "", period?.reference ?? ""];
  });
  const fileName = period ? `payout-${coachName(period.coach_id).toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${period.period_start}.csv` : `payouts-outstanding-${gymLocalDate(ctx)}.csv`;
  return { fileName, csv: toCsv([CSV_HEAD, ...rows]), rowCount: rows.length };
}

/** Coach's own view: earned, pending and paid, from the ledger. */
export async function coachLedger(ctx: Ctx, coachId: string) {
  const [entries, periods] = await Promise.all([
    ctx.store.list("coach_ledger_entries", { where: { coach_id: coachId }, order: { column: "earned_on", ascending: false } }),
    ctx.store.list("coach_payout_periods", { where: { coach_id: coachId, status: "paid" }, order: { column: "period_end", ascending: false } }),
  ]);
  const month = gymLocalDate(ctx).slice(0, 7);
  const live = entries.filter((e) => e.status !== "void");
  return {
    entries, periods,
    earnedThisMonthCents: live.filter((e) => e.kind === "lesson" && e.earned_on.startsWith(month)).reduce((a, e) => a + e.amount_cents, 0),
    pendingCents: live.filter((e) => e.status === "unpaid").reduce((a, e) => a + e.amount_cents, 0),
    paidCents: periods.reduce((a, p) => a + p.amount_cents, 0),
    lastPayout: periods[0] ?? null,
  };
}
