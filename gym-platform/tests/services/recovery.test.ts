import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { runBillingSync } from "@/lib/services/billing-sync";
import type { Ctx } from "@/lib/services/context";
import { addManualIssue, recordBlockedReason, recordPayment, recoveredFor, recoveryCsv, recoverySummary, reversePayment, waiveIssue } from "@/lib/services/recovery";
import { makeCtx, NOW } from "./helpers";

const desk = (ctx: Ctx): Ctx => ({ ...ctx, actor: { userId: "d0000000-0000-4000-8000-0000000000a3", label: "Jordan Lee", role: "front_desk" } });
const later = (ctx: Ctx, hours: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + hours * 3_600_000) });

/** A seeded open issue for one of this app's own failed card charges (not a Stripe invoice). */
async function appCharge(ctx: Ctx) {
  for (const i of await ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, status: "open", source: "internal" } })) {
    const t = i.transaction_id ? await ctx.store.get("transactions", i.transaction_id) : null;
    if (t && t.status === "failed" && !t.stripe_invoice_id) return { issue: i, txn: t };
  }
  throw new Error("no seeded app charge");
}
async function manual(ctx: Ctx, cents = 15000) {
  const m = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id, status: "active" } }))[0];
  return addManualIssue(ctx, { memberId: m.id, kind: "overdue_balance", amountCents: cents, occurredOn: "2026-11-01", membershipName: "Unlimited MMA", detail: "October dues" });
}

describe("recording payments", () => {
  it("a part payment lowers what's owed; paying the rest resolves it", async () => {
    const ctx = desk(await makeCtx());
    const issue = await manual(ctx);
    expect(issue).toMatchObject({ source: "manual", status: "open", amount_cents: 15000, billing_status: "Balance due (entered by staff)" });
    const a = await recordPayment(ctx, { issueId: issue.id, amountCents: 5000, via: "cash", note: "Paid half at the desk" });
    expect(a.resolved).toBe(false);
    expect(a.issue.amount_cents).toBe(10000);
    await expect(recordPayment(ctx, { issueId: issue.id, amountCents: 10001, via: "cash" })).rejects.toThrow(/more than they owe/);
    await expect(recordPayment(ctx, { issueId: issue.id, amountCents: 100, via: "venmo" })).rejects.toThrow(/how they paid/);
    const b = await recordPayment(later(ctx, 2), { issueId: issue.id, amountCents: 10000, via: "card_at_desk" });
    expect(b.resolved).toBe(true);
    expect(b.issue).toMatchObject({ status: "resolved", resolved_reason: "paid", resolved_by_label: "Jordan Lee", followup_status: "resolved" });
    expect((await recoveredFor(ctx, issue.id)).netCents).toBe(15000);
    await expect(recordPayment(ctx, { issueId: issue.id, amountCents: 1, via: "cash" })).rejects.toThrow(/already resolved/);
  });

  it("reversing a payment recorded by mistake reopens the issue with the right amount", async () => {
    const ctx = desk(await makeCtx());
    const issue = await manual(ctx);
    const part = await recordPayment(ctx, { issueId: issue.id, amountCents: 5000, via: "cash" });
    const rest = await recordPayment(later(ctx, 1), { issueId: issue.id, amountCents: 10000, via: "check" });
    // Undo the earlier part payment: they still owe that part.
    await expect(reversePayment(ctx, { recoveryId: part.recovery.id, reason: "" })).rejects.toThrow(/why/);
    const r1 = await reversePayment(later(ctx, 2), { recoveryId: part.recovery.id, reason: "Wrong member" });
    expect(r1).toMatchObject({ status: "open", amount_cents: 5000, resolved_by: null });
    await expect(reversePayment(ctx, { recoveryId: part.recovery.id, reason: "again" })).rejects.toThrow(/already reversed/);
    expect((await recoveredFor(ctx, issue.id)).netCents).toBe(10000);
    // History is kept: three rows, one negative.
    const rows = (await recoveredFor(ctx, issue.id)).rows;
    expect(rows.map((r) => r.amount_cents).sort((x, y) => x - y)).toEqual([-5000, 5000, 10000]);
    expect(rest.recovery.id).toBeTruthy();
  });

  it("paying the settling amount, then reversing it, reopens with what was left", async () => {
    const ctx = desk(await makeCtx());
    const issue = await manual(ctx, 8000);
    const p = await recordPayment(ctx, { issueId: issue.id, amountCents: 8000, via: "cash" });
    const back = await reversePayment(ctx, { recoveryId: p.recovery.id, reason: "Cash was short" });
    expect(back).toMatchObject({ status: "open", amount_cents: 8000 });
  });

  it("this app's failed card charge: paying in full stops the card retries and clears past due", async () => {
    const ctx = desk(await makeCtx());
    const { issue, txn } = await appCharge(ctx);
    await ctx.store.update("transactions", txn.id, { next_retry_at: later(ctx, 24).now().toISOString() });
    await expect(recordPayment(ctx, { issueId: issue.id, amountCents: issue.amount_cents - 100, via: "cash" })).rejects.toThrow(/full/);
    await recordPayment(ctx, { issueId: issue.id, amountCents: issue.amount_cents, via: "cash" });
    expect((await ctx.store.get("transactions", txn.id))?.next_retry_at).toBeNull();
    expect((await ctx.store.get("members", issue.member_id))?.status).not.toBe("past_due");
    // The charge is still failed on record, but the next sync doesn't reopen what staff settled.
    await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    expect((await ctx.store.get("billing_issues", issue.id))?.status).toBe("resolved");
  });

  it("a Stripe subscription invoice can't be settled here (Stripe keeps retrying it)", async () => {
    const ctx = desk(await makeCtx());
    const { issue, txn } = await appCharge(ctx);
    await ctx.store.update("transactions", txn.id, { stripe_invoice_id: "in_test_123" });
    expect(await recordBlockedReason(ctx, issue)).toMatch(/Stripe dashboard/);
    await expect(recordPayment(ctx, { issueId: issue.id, amountCents: issue.amount_cents, via: "cash" })).rejects.toThrow(/Stripe/);
  });
});

describe("closing and adding issues", () => {
  it("waiving needs a reason, keeps it in the notes, and stops retries", async () => {
    const ctx = desk(await makeCtx());
    const { issue, txn } = await appCharge(ctx);
    await expect(waiveIssue(ctx, { issueId: issue.id, reason: " " })).rejects.toThrow(/why/);
    const w = await waiveIssue(ctx, { issueId: issue.id, reason: "Injured, owner forgave the month" });
    expect(w).toMatchObject({ status: "resolved", resolved_reason: "waived" });
    expect(w.staff_notes).toContain("Closed without payment by Jordan Lee: Injured, owner forgave the month");
    expect((await ctx.store.get("transactions", txn.id))?.next_retry_at).toBeNull();
    await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    expect((await ctx.store.get("billing_issues", issue.id))?.status).toBe("resolved");
  });

  it("manual issues are checked and never touched by sync", async () => {
    const ctx = desk(await makeCtx());
    const m = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } }))[0];
    await expect(addManualIssue(ctx, { memberId: m.id, kind: "refund", amountCents: 100 })).rejects.toThrow(/Pick/);
    await expect(addManualIssue(ctx, { memberId: m.id, kind: "overdue_balance", amountCents: 0 })).rejects.toThrow(/amount/);
    await expect(addManualIssue(ctx, { memberId: m.id, kind: "overdue_balance", amountCents: 100, occurredOn: "2027-01-01" })).rejects.toThrow(/future/);
    await expect(addManualIssue(ctx, { memberId: "00000000-0000-4000-8000-000000000000", kind: "overdue_balance", amountCents: 100 })).rejects.toThrow();
    const issue = await manual(ctx);
    await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    expect((await ctx.store.get("billing_issues", issue.id))?.status).toBe("open");
  });
});

describe("recovery summary", () => {
  it("counts recorded payments net of reversals, cleared-at-source, waived and promises due", async () => {
    const ctx = desk(await makeCtx());
    const before = await recoverySummary(ctx);
    const a = await manual(ctx, 10000);
    const b = await manual(ctx, 4000);
    await recordPayment(ctx, { issueId: a.id, amountCents: 10000, via: "cash" });
    const pb = await recordPayment(ctx, { issueId: b.id, amountCents: 4000, via: "card_at_desk" });
    await reversePayment(ctx, { recoveryId: pb.recovery.id, reason: "Card declined after all" });
    const c = await manual(ctx, 2500);
    await waiveIssue(ctx, { issueId: c.id, reason: "Cancelled membership" });
    const d = await manual(ctx, 3000);
    await ctx.store.update("billing_issues", d.id, { followup_status: "promised_to_pay", promised_on: NOW.toISOString().slice(0, 10) });
    const s = await recoverySummary(ctx);
    expect(s.recoveredCents - before.recoveredCents).toBe(10000);
    expect(s.recoveredCount - before.recoveredCount).toBe(1);
    expect(s.byVia.find((v) => v.via === "cash")?.cents).toBeGreaterThanOrEqual(10000);
    expect(s.waivedCount - before.waivedCount).toBe(1);
    expect(s.promisesDue - before.promisesDue).toBe(1);
    expect(s.openCents - before.openCents).toBe(4000 + 3000);
  });

  it("a card charge that goes through on retry counts as recovered without staff", async () => {
    const ctx = await makeCtx();
    const before = await recoverySummary(ctx);
    const { issue, txn } = await appCharge(ctx);
    await ctx.store.update("transactions", txn.id, { status: "succeeded" });
    await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    const s = await recoverySummary(ctx);
    expect(s.recoveredCents - before.recoveredCents).toBe(issue.amount_cents);
    expect(s.byVia.find((v) => v.via === "card_retry")?.cents).toBeGreaterThanOrEqual(issue.amount_cents);
  });
});


describe("recovered payments CSV", () => {
  it("lists payments and reversals in the date range, and the total matches what was collected", async () => {
    const ctx = desk(await makeCtx());
    const before = await recoveryCsv(ctx, { from: "2026-01-01", to: "2026-12-31" });
    const issue = await manual(ctx);
    const a = await recordPayment(ctx, { issueId: issue.id, amountCents: 5000, via: "cash", note: "=SUM(A1)" });
    await recordPayment(later(ctx, 1), { issueId: issue.id, amountCents: 10000, via: "check" });
    await reversePayment(later(ctx, 2), { recoveryId: a.recovery.id, reason: "Wrong member" });
    const r = await recoveryCsv(later(ctx, 3), { from: "2026-01-01", to: "2026-12-31" });
    const lines = r.csv.trim().split(/\r?\n/);
    expect(lines[0]).toBe("date,member,amount,type,how_paid,owed_for,membership,billing_system,note,recorded_by,recovery_id,reverses_id");
    expect(r.rowCount).toBe(before.rowCount + 3);
    expect(r.totalCents).toBe(before.totalCents + 10000);
    expect(lines.filter((l) => l.includes(",Reversal,"))).toHaveLength(1);
    expect(r.csv).toContain("-50.00,Reversal,Cash");
    expect(r.csv).toContain("'=SUM(A1)"); // formula injection neutralised
    expect(r.csv).toContain("Entered by staff");
    // A range that ends before the payments (and the seeded ones) has none of them.
    const none = await recoveryCsv(ctx, { from: "2025-01-01", to: "2025-01-31" });
    expect(none.rowCount).toBe(0);
    await expect(recoveryCsv(ctx, { from: "2026-12-01", to: "2026-11-01" })).rejects.toThrow(/after the end/);
    await expect(recoveryCsv(ctx, { from: "", to: "2026-11-01" })).rejects.toThrow(/start and end/);
  });
});
