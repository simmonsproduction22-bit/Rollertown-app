import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { bookPrivate, cancelPrivate } from "@/lib/services/bookings";
import { purchaseProduct } from "@/lib/services/checkout";
import { refundTransaction } from "@/lib/services/refunds";
import { addAdjustment, coachLedger, completePrivateLesson, markPeriodPaid, markPrivateNoShow, owedByCoach, payoutCsv } from "@/lib/services/payouts";
import type { PaymentsProvider } from "@/lib/payments/provider";
import { stubPayments } from "@/lib/payments/stub";
import type { Ctx } from "@/lib/services/context";
import { DEMO_COACH_IDS } from "@/lib/seed/constants";
import { makeCtx, NOW } from "./helpers";

const DAY = 86_400_000;
const at = (ctx: Ctx, d: Date): Ctx => ({ ...ctx, now: () => d });

/** A member with no lesson packages, so credit lookups are deterministic. */
async function freshMember(ctx: Ctx, skip: string[] = []) {
  const ents = await ctx.store.list("entitlements", { where: { gym_id: ctx.gym.id, kind: "lesson" } });
  const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id, status: "active" } });
  return members.find((m) => !ents.some((e) => e.member_id === m.id) && !skip.includes(m.id))!;
}

/** Book a private that started in the past (booked the day before), so it can be marked done at NOW. */
async function bookPast(ctx: Ctx, a: { coachId: string; memberIds: string[]; pay: "card" | "credits"; fromDaysAgo?: number; partner?: boolean }) {
  const types = await ctx.store.list("lesson_types", { where: { gym_id: ctx.gym.id } });
  const lt = types.find((t) => (t.coach_id === a.coachId || !t.coach_id) && !t.is_intro && t.is_active && (a.partner ? t.max_participants >= 2 : t.max_participants === 1))!;
  for (let d = a.fromDaysAgo ?? 2; d < 40; d++) {
    const day = new Date(NOW.getTime() - d * DAY);
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(day);
    const before = at(ctx, new Date(Date.parse(`${date}T00:00:00Z`) - DAY));
    const { privateSlots } = await import("@/lib/services/bookings");
    const slots = await privateSlots(before, { coachId: a.coachId, lessonTypeId: lt.id, date });
    if (!slots.length) continue;
    return bookPrivate(before, { coachId: a.coachId, lessonTypeId: lt.id, startsAt: slots[0].start.toISOString(), memberIds: a.memberIds, pay: a.pay });
  }
  throw new Error("no slot found");
}

describe("no coach Stripe accounts", () => {
  it("every sale makes one transfer, to the gym's account, covering gym + coach lines", async () => {
    const base = await makeCtx();
    const calls: Parameters<PaymentsProvider["transferToGym"]>[0][] = [];
    const spy: PaymentsProvider = { ...stubPayments, transferToGym: async (args) => { calls.push(args); return stubPayments.transferToGym(args); } };
    const ctx: Ctx = { ...base, payments: spy };
    expect(ctx.gym.stripe_account_id).toBeTruthy();
    for (const c of await ctx.store.list("coaches", { where: { gym_id: ctx.gym.id } })) expect(c.stripe_account_id).toBeNull();
    expect("transfer" in stubPayments).toBe(false);

    const product = (await ctx.store.list("products", { where: { coach_id: DEMO_COACH_IDS.marcus } })).find((p) => p.name.includes("5 Boxing"))!;
    const m = await freshMember(ctx);
    const { transaction } = await purchaseProduct(ctx, { productId: product.id, memberId: m.id });
    expect(calls).toHaveLength(1);
    expect(calls[0].gymAccountId).toBe(ctx.gym.stripe_account_id);
    expect(calls[0].amountCents).toBe(transaction.total_cents - transaction.platform_fee_cents);
    const splits = await ctx.store.list("splits", { where: { transaction_id: transaction.id } });
    const coachLine = splits.find((s) => s.party === "coach")!;
    expect(coachLine.stripe_transfer_id).toBe(splits.find((s) => s.party === "gym")!.stripe_transfer_id);
  });
});

describe("Lesson done → ledger", () => {
  it("card lesson accrues the coach split of that charge, once", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    const part = (await ctx.store.list("private_booking_participants", { where: { booking_id: b.id } }))[0];
    expect(part.transaction_id).toBeTruthy();
    const coachSplit = (await ctx.store.list("splits", { where: { transaction_id: part.transaction_id!, party: "coach" } }))[0].amount_cents;

    const r = await completePrivateLesson(ctx, { bookingId: b.id });
    expect(r.booking.status).toBe("completed");
    expect(r.totalCents).toBe(coachSplit);
    expect(r.entries[0]).toMatchObject({ kind: "lesson", status: "unpaid", coach_id: DEMO_COACH_IDS.rafael, member_id: m.id, transaction_id: part.transaction_id });

    const again = await completePrivateLesson(ctx, { bookingId: b.id });
    expect(again.entries.map((e) => e.id)).toEqual(r.entries.map((e) => e.id));
    expect(await ctx.store.count("coach_ledger_entries", { where: { private_booking_id: b.id } })).toBe(1);
  });

  it("package credits spread the coach pool so all lessons sum to it exactly", async () => {
    const ctx = await makeCtx();
    const product = (await ctx.store.list("products", { where: { coach_id: DEMO_COACH_IDS.marcus } })).find((p) => p.name.includes("5 Boxing"))!;
    const m = await freshMember(ctx);
    const { transaction, entitlement } = await purchaseProduct(at(ctx, new Date(NOW.getTime() - 40 * DAY)), { productId: product.id, memberId: m.id });
    const pool = (await ctx.store.list("splits", { where: { transaction_id: transaction.id, party: "coach" } }))[0].amount_cents;
    const amounts: number[] = [];
    let from = 2;
    for (let k = 0; k < 5; k++) {
      const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.marcus, memberIds: [m.id], pay: "credits", fromDaysAgo: from });
      from = Math.ceil((NOW.getTime() - new Date(b.starts_at).getTime()) / DAY) + 1;
      expect(b.entitlement_id).toBe(entitlement!.id);
      amounts.push((await completePrivateLesson(ctx, { bookingId: b.id })).totalCents);
    }
    expect(amounts.reduce((a, x) => a + x, 0)).toBe(pool);
    expect(Math.max(...amounts) - Math.min(...amounts)).toBeLessThanOrEqual(1);
  });

  it("partner private: each participant's payment is tracked and accrued separately", async () => {
    const ctx = await makeCtx();
    const a = await freshMember(ctx);
    const bm = await freshMember(ctx, [a.id]);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [a.id, bm.id], pay: "card", partner: true });
    const parts = await ctx.store.list("private_booking_participants", { where: { booking_id: b.id } });
    expect(new Set(parts.map((p) => p.transaction_id)).size).toBe(2);
    const r = await completePrivateLesson(ctx, { bookingId: b.id });
    expect(r.entries).toHaveLength(2);
    expect(r.entries.every((e) => e.amount_cents > 0)).toBe(true);
  });

  it("can't mark a future lesson done", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    await expect(completePrivateLesson(at(ctx, new Date(new Date(b.starts_at).getTime() - 60_000)), { bookingId: b.id })).rejects.toThrow(/once it has started/);
  });
});

describe("no-shows, late cancels and refunds", () => {
  it("no-show: gym keeps the payment, coach accrues nothing", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    await markPrivateNoShow(ctx, { bookingId: b.id });
    expect(await ctx.store.count("coach_ledger_entries", { where: { private_booking_id: b.id } })).toBe(0);
    await expect(completePrivateLesson(ctx, { bookingId: b.id })).rejects.toThrow(/no show/);
    const txn = await ctx.store.get("transactions", b.transaction_id!);
    expect(txn!.refunded_cents).toBe(0);
  });

  it("late cancel: no refund and no coach split", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    const lateCtx = at(ctx, new Date(new Date(b.starts_at).getTime() - 60 * 60_000)); // 1h before, inside the 12h window
    const d = await cancelPrivate(lateCtx, { bookingId: b.id });
    expect(d.kind).not.toBe("free");
    expect((await ctx.store.get("private_bookings", b.id))!.status).toBe("late_cancelled");
    await expect(completePrivateLesson(ctx, { bookingId: b.id })).rejects.toThrow(/late cancelled/);
    expect(await ctx.store.count("coach_ledger_entries", { where: { private_booking_id: b.id } })).toBe(0);
  });

  it("refunded before Lesson done: nothing is earned", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    await refundTransaction(ctx, { transactionId: b.transaction_id!, reason: "Coach was sick", override: true });
    const r = await completePrivateLesson(ctx, { bookingId: b.id });
    expect(r.totalCents).toBe(0);
    expect(r.entries[0].status).toBe("void");
  });

  it("refunded after Lesson done but before payout: the unpaid entry shrinks", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card" });
    const done = await completePrivateLesson(ctx, { bookingId: b.id });
    const txn = (await ctx.store.get("transactions", b.transaction_id!))!;
    await refundTransaction(ctx, { transactionId: txn.id, amountCents: Math.floor(txn.total_cents / 2), reason: "Half refund", override: true });
    const coachNet = (await ctx.store.list("splits", { where: { transaction_id: txn.id, party: "coach" } }))[0];
    const entry = (await ctx.store.get("coach_ledger_entries", done.entries[0].id))!;
    expect(entry.amount_cents).toBe(coachNet.amount_cents - coachNet.reversed_cents);
    expect(entry.amount_cents).toBeLessThan(done.totalCents);
    expect(await ctx.store.count("coach_ledger_entries", { where: { transaction_id: txn.id, kind: "adjustment" } })).toBe(0);
  });

  it("refunded after the coach was paid: a negative adjustment comes off the next payout", async () => {
    const ctx = await makeCtx();
    const m = await freshMember(ctx);
    const b = await bookPast(ctx, { coachId: DEMO_COACH_IDS.rafael, memberIds: [m.id], pay: "card", fromDaysAgo: 8 });
    const done = await completePrivateLesson(ctx, { bookingId: b.id });
    const day = done.entries[0].earned_on;
    await markPeriodPaid(ctx, { coachId: DEMO_COACH_IDS.rafael, periodStart: day, periodEnd: day, reference: "Check 1" });
    expect((await ctx.store.get("coach_ledger_entries", done.entries[0].id))!.status).toBe("paid");

    await refundTransaction(ctx, { transactionId: b.transaction_id!, reason: "Chargeback threat", override: true });
    const adj = await ctx.store.list("coach_ledger_entries", { where: { transaction_id: b.transaction_id!, kind: "adjustment" } });
    expect(adj).toHaveLength(1);
    expect(adj[0]).toMatchObject({ amount_cents: -done.totalCents, status: "unpaid" });
    // The paid entry is untouched.
    expect((await ctx.store.get("coach_ledger_entries", done.entries[0].id))!.amount_cents).toBe(done.totalCents);
  });
});

describe("Payouts screen", () => {
  it("mark paid settles entries up to the period end, deducts payout-offset rent, and refuses duplicates", async () => {
    const ctx = await makeCtx();
    const marcus = DEMO_COACH_IDS.marcus;
    await addAdjustment(ctx, { coachId: marcus, amountCents: 5000, description: "Seminar bonus" });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.gym.timezone }).format(NOW);
    const rent = await ctx.store.insert("mat_rent_charges", { gym_id: ctx.gym.id, coach_id: marcus, period_start: "2026-10-01", period_end: "2026-10-31", model: "per_session", units: 1, amount_cents: 1000, status: "pending", collected_from: "payout_offset", transaction_id: null, created_at: NOW.toISOString() });
    const unpaidBefore = (await ctx.store.list("coach_ledger_entries", { where: { coach_id: marcus, status: "unpaid" } })).reduce((a, e) => a + e.amount_cents, 0);

    const p = await markPeriodPaid(ctx, { coachId: marcus, periodStart: "2026-01-01", periodEnd: today, reference: "Zelle 88", note: "Includes bonus" });
    expect(p.amount_cents).toBe(unpaidBefore - 1000);
    expect(p).toMatchObject({ reference: "Zelle 88", note: "Includes bonus", paid_by_label: "test", status: "paid" });
    expect(await ctx.store.count("coach_ledger_entries", { where: { coach_id: marcus, status: "unpaid" } })).toBe(0);
    expect((await ctx.store.get("mat_rent_charges", rent.id))!.status).toBe("collected");
    const rentEntry = await ctx.store.first("coach_ledger_entries", { where: { mat_rent_charge_id: rent.id } });
    expect(rentEntry).toMatchObject({ kind: "rent", amount_cents: -1000, payout_period_id: p.id });

    await expect(markPeriodPaid(ctx, { coachId: marcus, periodStart: "2026-01-01", periodEnd: today })).rejects.toThrow(/Already marked paid/);
    await expect(markPeriodPaid(ctx, { coachId: marcus, periodStart: "2026-01-02", periodEnd: today })).rejects.toThrow(/Nothing is owed/);
    const view = await coachLedger(ctx, marcus);
    expect(view.pendingCents).toBe(0);
    expect(view.lastPayout?.id).toBe(p.id);
  });

  it("owed view groups unpaid entries into weekly periods", async () => {
    const ctx = await makeCtx();
    const owed = await owedByCoach(ctx);
    const rafael = owed.find((o) => o.coach.id === DEMO_COACH_IDS.rafael)!;
    expect(rafael.unpaidCents).toBe(rafael.periods.reduce((a, p) => a + p.amountCents, 0));
    for (const p of rafael.periods) expect((Date.parse(p.end) - Date.parse(p.start)) / DAY).toBe(6);
    expect(rafael.lastPaid).not.toBeNull();
  });

  it("CSV: one row per entry, outstanding and per paid period", async () => {
    const ctx = await makeCtx();
    const unpaid = await ctx.store.count("coach_ledger_entries", { where: { gym_id: ctx.gym.id, status: "unpaid" } });
    const out = await payoutCsv(ctx, { outstanding: true });
    expect(out.rowCount).toBe(unpaid);
    const lines = out.csv.trim().split("\r\n");
    expect(lines[0]).toBe("coach,period_start,period_end,earned_on,kind,description,member,amount,status,paid_at,reference");
    expect(lines).toHaveLength(unpaid + 1);

    const period = (await ctx.store.list("coach_payout_periods", { where: { gym_id: ctx.gym.id } }))[0];
    const one = await payoutCsv(ctx, { periodId: period.id });
    expect(one.rowCount).toBe(period.entry_count);
    const sum = one.csv.trim().split("\r\n").slice(1).reduce((a, l) => a + Math.round(Number(l.split(",").at(-4)) * 100), 0);
    expect(sum).toBe(period.amount_cents);
    expect(one.fileName).toMatch(/^payout-.+\.csv$/);
  });

  it("other gyms can't read or pay this gym's coaches", async () => {
    const ctx = await makeCtx();
    const rival = await ctx.store.insert("gyms", { ...ctx.gym, id: "99999999-9999-4999-8999-999999999999", slug: "rival-gym", stripe_account_id: null });
    const rctx: Ctx = { ...ctx, gym: rival };
    await expect(markPeriodPaid(rctx, { coachId: DEMO_COACH_IDS.rafael, periodStart: "2026-01-01", periodEnd: "2026-11-01" })).rejects.toThrow(/not found/);
    await expect(addAdjustment(rctx, { coachId: DEMO_COACH_IDS.rafael, amountCents: 100, description: "sneaky" })).rejects.toThrow(/not found/);
    const period = (await ctx.store.list("coach_payout_periods", { where: { gym_id: ctx.gym.id } }))[0];
    await expect(payoutCsv(rctx, { periodId: period.id })).rejects.toThrow(/not found/);
  });
});
