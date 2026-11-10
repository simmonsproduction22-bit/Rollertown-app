import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { cancelMembership, finishScheduledCancellations, freezeMembership } from "@/lib/services/memberships";
import { previewImport, runImport } from "@/lib/services/data-io";
import { inTab, isPayingMember, memberGroup, statusAfterMembershipEnds } from "@/lib/domain/member-status";
import type { Ctx } from "@/lib/services/context";
import { makeCtx, NOW } from "./helpers";

async function activeMembership(ctx: Ctx) {
  const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id, status: "active" } });
  const all = await ctx.store.list("memberships", { where: { gym_id: ctx.gym.id, status: "active" } });
  const ms = all.find((x) => all.filter((y) => y.member_id === x.member_id).length === 1 && members.some((m) => m.id === x.member_id))!;
  return { ms, member: members.find((m) => m.id === ms.member_id)! };
}

describe("member status rules", () => {
  it("groups statuses into tabs; alumni are never paying", () => {
    expect(memberGroup("active")).toBe("paying");
    expect(memberGroup("past_due")).toBe("paying");
    expect(memberGroup("trial")).toBe("prospects");
    expect(memberGroup("lead")).toBe("prospects");
    expect(memberGroup("alumni")).toBe("alumni");
    expect(inTab("alumni", "paying")).toBe(false);
    expect(inTab("alumni", "all")).toBe(true);
    expect(isPayingMember({ id: "a", status: "alumni" }, [{ member_id: "a", status: "active" }])).toBe(false);
    expect(isPayingMember({ id: "a", status: "active" }, [{ member_id: "a", status: "cancelled" }])).toBe(false);
    expect(isPayingMember({ id: "a", status: "active" }, [{ member_id: "a", status: "active" }])).toBe(true);
  });
  it("only people who paid become alumni", () => {
    expect(statusAfterMembershipEnds({ current: "active", everPaid: true })).toBe("alumni");
    expect(statusAfterMembershipEnds({ current: "trial", everPaid: false })).toBe("trial");
    expect(statusAfterMembershipEnds({ current: "lead", everPaid: false })).toBe("lead");
    expect(statusAfterMembershipEnds({ current: "active", everPaid: false })).toBe("lead");
  });
});

describe("cancelling a paid membership", () => {
  it("now: member becomes alumni and the win-back automation starts", async () => {
    const ctx = await makeCtx();
    const { ms, member } = await activeMembership(ctx);
    await cancelMembership(ctx, { membershipId: ms.id, when: "now", reason: "Moving", overrideContract: true });
    expect((await ctx.store.get("members", member.id))!.status).toBe("alumni");
    const winBack = (await ctx.store.list("automations", { where: { gym_id: ctx.gym.id, trigger: "alumni_created" } }))[0];
    expect(winBack).toBeTruthy();
    expect(await ctx.store.count("automation_runs", { where: { automation_id: winBack.id, member_id: member.id } })).toBe(1);
    await expect(cancelMembership(ctx, { membershipId: ms.id, when: "now" })).rejects.toThrow(/already ended/);
  });

  it("at period end: stays paying until the cron finishes it", async () => {
    const ctx = await makeCtx();
    const { ms, member } = await activeMembership(ctx);
    await cancelMembership(ctx, { membershipId: ms.id, overrideContract: true });
    expect((await ctx.store.get("members", member.id))!.status).toBe("active");
    expect(await finishScheduledCancellations(ctx)).toBeGreaterThanOrEqual(0);
    expect((await ctx.store.get("members", member.id))!.status).toBe("active");
    const later: Ctx = { ...ctx, now: () => new Date(Date.parse(`${ms.current_period_end}T12:00:00Z`) + 2 * 86_400_000) };
    expect(await finishScheduledCancellations(later)).toBeGreaterThanOrEqual(1);
    expect((await ctx.store.get("members", member.id))!.status).toBe("alumni");
  });

  it("a trial who never paid stays a prospect", async () => {
    const ctx = await makeCtx();
    const plan = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "membership" } }))[0];
    const trial = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Tia", last_name: "Trial", status: "trial", created_at: NOW.toISOString() });
    const ms = await ctx.store.insert("memberships", { gym_id: ctx.gym.id, member_id: trial.id, product_id: plan.id, family_id: null, status: "active", price_cents: 0, discount_bps: 0, started_on: "2026-11-01", current_period_end: "2026-11-30", cancel_at_period_end: false, cancelled_on: null, stripe_subscription_id: null, failed_payment_count: 0, created_at: NOW.toISOString() });
    await cancelMembership(ctx, { membershipId: ms.id, when: "now", overrideContract: true });
    expect((await ctx.store.get("members", trial.id))!.status).toBe("trial");
  });
});

describe("freeze follows the plan", () => {
  it("refuses when the plan disallows holds, caps days per year, and charges the hold fee", async () => {
    const ctx = await makeCtx();
    const { ms } = await activeMembership(ctx);
    await ctx.store.update("products", ms.product_id, { freeze_allowed: false });
    await expect(freezeMembership(ctx, { membershipId: ms.id, startsOn: "2026-12-01", endsOn: "2026-12-10" })).rejects.toThrow(/doesn't allow holds/);

    await ctx.store.update("products", ms.product_id, { freeze_allowed: true, freeze_max_days_year: 30, freeze_fee_cents: 1500 });
    await expect(freezeMembership(ctx, { membershipId: ms.id, startsOn: "2026-12-01", endsOn: "2027-01-15" })).rejects.toThrow(/allows 30 hold days/);
    const r = await freezeMembership(ctx, { membershipId: ms.id, startsOn: "2026-12-01", endsOn: "2026-12-21" });
    expect(r).toEqual({ days: 20, feeCents: 1500, daysLeft: 10 });
    const fee = (await ctx.store.list("transactions", { where: { member_id: ms.member_id } })).find((t) => t.description.startsWith("Hold fee"));
    expect(fee?.total_cents).toBe(1500);
    const after = (await ctx.store.get("memberships", ms.id))!;
    expect(after.status).toBe("frozen");
    expect(Date.parse(after.current_period_end) - Date.parse(ms.current_period_end)).toBe(20 * 86_400_000);
  });
});

describe("import", () => {
  it("inactive members import as alumni; membership rows create membership plans with the right interval", async () => {
    const ctx = await makeCtx();
    const csv = "First Name,Last Name,Email,Status\nAna,Gone,ana.gone@example.com,Inactive\nLeo,Lead,leo.lead@example.com,Prospect\n";
    const p = previewImport(csv, "members", "mindbody");
    await runImport(ctx, { text: csv, entity: "members", system: "mindbody", mapping: p.mapping });
    expect((await ctx.store.first("members", { where: { email: "ana.gone@example.com" } }))!.status).toBe("alumni");
    expect((await ctx.store.first("members", { where: { email: "leo.lead@example.com" } }))!.status).toBe("lead");

    const mcsv = "member_email,plan_name,price,interval,status\nleo.lead@example.com,Yearly Black Belt Club,1200.00,Annual,Active\n";
    const mapping = { member_email: "member_email", plan_name: "plan_name", price: "price", interval: "interval", status: "status" };
    const job = await runImport(ctx, { text: mcsv, entity: "memberships", system: "generic", mapping });
    expect(job.error_count).toBe(0);
    const plan = (await ctx.store.first("products", { where: { name: "Yearly Black Belt Club" } }))!;
    expect(plan).toMatchObject({ kind: "membership", interval: "year", price_cents: 120000, contract_months: null, signup_fee_cents: 0, freeze_allowed: true });
    expect((await ctx.store.first("members", { where: { email: "leo.lead@example.com" } }))!.status).toBe("active");
  });
});

describe("Settings → Memberships plans", () => {
  it("creates and edits a plan; the same row is what Charge sells, with the signup fee only once", async () => {
    const { savePlan } = await import("@/lib/services/plans");
    const { purchaseProduct } = await import("@/lib/services/checkout");
    const ctx = await makeCtx();
    await expect(savePlan(ctx, { name: "Capped", priceCents: 9900, interval: "month", access: "capped", contract: "month_to_month" })).rejects.toThrow(/how many classes/);
    const plan = await savePlan(ctx, { name: "Fundamentals 2x", priceCents: 9900, interval: "month", access: "capped", classCredits: 8, contract: "contract", contractMonths: 6, signupFeeCents: 2500, freezeAllowed: true, freezeMaxDaysYear: 30, freezeFeeCents: 0 });
    expect(plan).toMatchObject({ kind: "membership", unlimited_classes: false, class_credits: 8, contract_months: 6, signup_fee_cents: 2500, interval: "month" });
    await expect(savePlan(ctx, { name: "fundamentals 2X", priceCents: 1, interval: "month", access: "unlimited", contract: "month_to_month" })).rejects.toThrow(/already a plan/);

    const edited = await savePlan(ctx, { id: plan.id, name: "Fundamentals 2x", priceCents: 10900, interval: "month", access: "capped", classCredits: 8, contract: "contract", contractMonths: 6, signupFeeCents: 2500 });
    expect(edited.price_cents).toBe(10900);
    expect(edited.stripe_price_id).toBeNull();

    const m = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Nia", last_name: "New", email: "nia.new@example.com", status: "trial", created_at: NOW.toISOString() });
    const first = await purchaseProduct(ctx, { productId: plan.id, memberId: m.id });
    expect(first.transaction.total_cents).toBe(10900 + 2500);
    expect(first.membership!.price_cents).toBe(10900);
    const items = await ctx.store.list("transaction_items", { where: { transaction_id: first.transaction.id } });
    expect(items.map((i) => i.name)).toContain("Fundamentals 2x: signup fee");

    // Contract: can't cancel early without a manager override.
    await expect(cancelMembership(ctx, { membershipId: first.membership!.id, when: "now" })).rejects.toThrow(/6-month commitment/);
    await cancelMembership(ctx, { membershipId: first.membership!.id, when: "now", overrideContract: true });
    expect((await ctx.store.list("audit_log", { where: { action: "membership.contract_override" } })).length).toBe(1);

    const again = await purchaseProduct(ctx, { productId: plan.id, memberId: m.id });
    expect(again.transaction.total_cents).toBe(10900);
  });
});
