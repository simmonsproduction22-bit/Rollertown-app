import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { stubPayments } from "@/lib/payments/stub";
import type { PaymentsProvider } from "@/lib/payments/provider";
import type { SyncEvent } from "@/lib/payments/events";
import { purchaseProduct } from "@/lib/services/checkout";
import { cancelMembership } from "@/lib/services/memberships";
import { startPublicCheckout } from "@/lib/services/public-checkout";
import { processStripeEvent } from "@/lib/services/stripe-sync";
import { retryFailedPayment } from "@/lib/services/dunning";
import { refundTransaction } from "@/lib/services/refunds";
import { makeCtx, NOW } from "./helpers";
import type { Ctx } from "@/lib/services/context";

/** Stub provider that behaves like real Stripe mode (no instant success for on-page payments). */
function fakeStripe() {
  const calls: { fn: string; args: unknown }[] = [];
  const p: PaymentsProvider = {
    ...stubPayments,
    mode: "stripe",
    async createPaymentIntent(a) { calls.push({ fn: "createPaymentIntent", args: a }); return { paymentIntentId: "pi_pub_1", chargeId: null, status: "requires_action", clientSecret: "pi_pub_1_secret" }; },
    async createSubscription(a) { calls.push({ fn: "createSubscription", args: a }); return stubPayments.createSubscription(a); },
    async cancelSubscription(a) { calls.push({ fn: "cancelSubscription", args: a }); },
    async refund(a) { calls.push({ fn: "refund", args: a }); return { refundId: "re_app_1" }; },
    async reverseTransfer(a) { calls.push({ fn: "reverseTransfer", args: a }); return { reversalId: "trr_1" }; },
  };
  return { p, calls };
}

async function stripeCtx() {
  const base = await makeCtx();
  const f = fakeStripe();
  const ctx: Ctx = { ...base, payments: f.p, gym: { ...base.gym, stripe_account_id: "acct_test_gym" } };
  await ctx.store.update("gyms", ctx.gym.id, { stripe_account_id: "acct_test_gym" });
  return { ctx, calls: f.calls };
}
const run = (ctx: Ctx, ev: SyncEvent) => processStripeEvent(ctx.store, ctx.payments, ev, NOW, "http://test.local");

async function memberWithCard(ctx: Ctx, pm = "pm_saved_1") {
  const m = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id, status: "trial" } }))[0];
  await ctx.store.update("members", m.id, { stripe_customer_id: "cus_saved_1" });
  for (const c of await ctx.store.list("payment_methods", { where: { member_id: m.id } })) await ctx.store.update("payment_methods", c.id, { is_default: false });
  await ctx.store.insert("payment_methods", { gym_id: ctx.gym.id, member_id: m.id, stripe_payment_method_id: pm, brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030, is_default: true, source: "new", created_at: NOW.toISOString() });
  return (await ctx.store.get("members", m.id))!;
}
const plan = async (ctx: Ctx) => (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "membership", is_active: true } })).find((p) => !p.family_eligible)!;

describe("Stripe webhook reconciliation", () => {
  it("processes each event id once", async () => {
    const { ctx } = await stripeCtx();
    const ev: SyncEvent = { id: "evt_acct_1", type: "account.updated", accountId: "acct_test_gym", chargesEnabled: true, payoutsEnabled: true };
    expect(await run(ctx, ev)).toBe("processed");
    expect(await run(ctx, ev)).toBe("duplicate");
    expect((await ctx.store.get("stripe_events", "evt_acct_1"))!.gym_id).toBe(ctx.gym.id);
    expect(await run(ctx, { id: "evt_x", type: "ignored", stripeType: "customer.created" })).toBe("ignored");
  });

  it("public page package: pending until payment_intent.succeeded, then paid, card saved, credits granted once", async () => {
    const { ctx } = await stripeCtx();
    const pack = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "class_pack", is_active: true, is_public: true } }))[0];
    const start = await startPublicCheckout(ctx, { productId: pack.id, name: "Pat Buyer", email: "pat.buyer@example.com" });
    expect(start.mode).toBe("stripe");
    if (start.mode !== "stripe") return;
    expect(start.clientSecret).toBe("pi_pub_1_secret");
    const txn = (await ctx.store.get("transactions", start.transactionId))!;
    expect(txn.status).toBe("pending");
    const member = (await ctx.store.get("members", txn.member_id!))!;
    expect(member.stripe_customer_id).toBeTruthy();

    const ev: SyncEvent = { id: "evt_pi_1", type: "payment_intent.succeeded", paymentIntentId: "pi_pub_1", chargeId: "ch_pub_1", customerId: member.stripe_customer_id, paymentMethodId: "pm_pub_1", amountCents: txn.total_cents, metadata: { gym_id: ctx.gym.id, transaction_id: txn.id, purpose: "public_checkout" } };
    await run(ctx, ev);
    await run(ctx, { ...ev, id: "evt_pi_1_again" }); // same payment, different delivery
    expect((await ctx.store.get("transactions", txn.id))!.status).toBe("succeeded");
    expect(await ctx.store.count("entitlements", { where: { transaction_id: txn.id } })).toBe(1);
    expect(await ctx.store.count("splits", { where: { transaction_id: txn.id } })).toBeGreaterThan(0);
    const cards = await ctx.store.list("payment_methods", { where: { member_id: member.id, stripe_payment_method_id: "pm_pub_1" } });
    expect(cards).toHaveLength(1);
    expect(cards[0].is_default).toBe(true);
  });

  it("refuses metadata that points at another gym's transaction", async () => {
    const { ctx } = await stripeCtx();
    const t = (await ctx.store.list("transactions", { where: { gym_id: ctx.gym.id, status: "succeeded" } }))[0];
    const r = await run(ctx, { id: "evt_evil", type: "payment_intent.succeeded", paymentIntentId: "pi_other", chargeId: null, customerId: null, paymentMethodId: null, amountCents: 1, metadata: { gym_id: "00000000-0000-4000-8000-000000000999", transaction_id: t.id, purpose: "public_checkout" } });
    expect(r).toBe("ignored");
  });

  it("membership on a saved card becomes a subscription; renewals and failures reconcile; Stripe owns retries", async () => {
    const { ctx, calls } = await stripeCtx();
    const member = await memberWithCard(ctx);
    const p = await plan(ctx);
    const r = await purchaseProduct(ctx, { productId: p.id, memberId: member.id });
    expect(r.transaction.status).toBe("succeeded");
    const ms = r.membership!;
    expect(ms.stripe_subscription_id).toMatch(/^sub_/);
    expect((await ctx.store.get("products", p.id))!.stripe_price_id).toMatch(/^price_/);
    expect(calls.find((c) => c.fn === "createSubscription")!.args).toMatchObject({ paymentMethodId: "pm_saved_1", customerId: "cus_saved_1" });

    // First invoice's webhook: already recorded in-app, so nothing new.
    const before = await ctx.store.count("transactions", { where: { gym_id: ctx.gym.id } });
    await run(ctx, { id: "evt_inv_first", type: "invoice.paid", invoiceId: r.transaction.stripe_invoice_id!, subscriptionId: ms.stripe_subscription_id!, billingReason: "subscription_create", amountCents: r.transaction.total_cents, periodEnd: ms.current_period_end, paymentIntentId: null, chargeId: null, paymentMethodId: null, customerId: null, metadata: {} });
    expect(await ctx.store.count("transactions", { where: { gym_id: ctx.gym.id } })).toBe(before);

    // Renewal fails → past due, dunning message, no app-side retry.
    await run(ctx, { id: "evt_fail_1", type: "invoice.payment_failed", invoiceId: "in_renew_1", subscriptionId: ms.stripe_subscription_id!, amountCents: ms.price_cents, attemptCount: 1, nextAttemptAt: "2026-11-13T15:00:00Z", message: "Your card was declined.", metadata: {} });
    const failed = (await ctx.store.first("transactions", { where: { stripe_invoice_id: "in_renew_1" } }))!;
    expect(failed.status).toBe("failed");
    expect((await ctx.store.get("memberships", ms.id))!.status).toBe("past_due");
    expect((await ctx.store.get("members", member.id))!.status).toBe("past_due");
    expect(await ctx.store.count("dunning_attempts", { where: { transaction_id: failed.id } })).toBe(3);
    expect(await ctx.store.count("notifications_outbox", { where: { ref_id: failed.id } })).toBeGreaterThan(0);
    expect((await retryFailedPayment(ctx, failed.id)).attempt_count).toBe(1); // cron leaves it to Stripe

    // Smart Retry succeeds → same transaction paid, membership active, period advanced.
    await run(ctx, { id: "evt_paid_1", type: "invoice.paid", invoiceId: "in_renew_1", subscriptionId: ms.stripe_subscription_id!, billingReason: "subscription_cycle", amountCents: ms.price_cents, periodEnd: "2027-01-09", paymentIntentId: "pi_renew_1", chargeId: "ch_renew_1", paymentMethodId: null, customerId: null, metadata: {} });
    expect((await ctx.store.get("transactions", failed.id))!.status).toBe("succeeded");
    expect((await ctx.store.get("memberships", ms.id))!).toMatchObject({ status: "active", current_period_end: "2027-01-09", failed_payment_count: 0 });
    expect((await ctx.store.get("members", member.id))!.status).toBe("active");

    // A brand-new renewal invoice creates its own transaction.
    await run(ctx, { id: "evt_paid_2", type: "invoice.paid", invoiceId: "in_renew_2", subscriptionId: ms.stripe_subscription_id!, billingReason: "subscription_cycle", amountCents: ms.price_cents, periodEnd: "2027-02-08", paymentIntentId: "pi_renew_2", chargeId: "ch_renew_2", paymentMethodId: null, customerId: null, metadata: {} });
    const renewal = (await ctx.store.first("transactions", { where: { stripe_invoice_id: "in_renew_2" } }))!;
    expect(renewal).toMatchObject({ status: "succeeded", membership_id: ms.id, total_cents: ms.price_cents });
    expect((await ctx.store.list("splits", { where: { transaction_id: renewal.id } })).reduce((s, x) => s + x.amount_cents, 0)).toBe(ms.price_cents);

    // Cancelling in the app cancels the subscription in Stripe; Stripe's deletion makes them alumni.
    await cancelMembership(ctx, { membershipId: ms.id, when: "period_end", overrideContract: true });
    expect(calls.find((c) => c.fn === "cancelSubscription")!.args).toEqual({ subscriptionId: ms.stripe_subscription_id, atPeriodEnd: true });
    await run(ctx, { id: "evt_sub_del", type: "subscription.deleted", subscriptionId: ms.stripe_subscription_id!, endedOn: "2027-02-08" });
    expect((await ctx.store.get("memberships", ms.id))!.status).toBe("cancelled");
    expect((await ctx.store.get("members", member.id))!.status).toBe("alumni");
  });

  it("a declined first subscription charge fails cleanly and cancels the subscription", async () => {
    const { ctx, calls } = await stripeCtx();
    const member = await memberWithCard(ctx, "pm_decline_1");
    const r = await purchaseProduct(ctx, { productId: (await plan(ctx)).id, memberId: member.id });
    expect(r.transaction.status).toBe("failed");
    expect(r.transaction.next_retry_at).toBeNull();
    expect(r.membership).toBeNull();
    expect(calls.some((c) => c.fn === "cancelSubscription")).toBe(true);
  });

  it("public page membership: invoice.paid creates the membership with the subscription", async () => {
    const { ctx } = await stripeCtx();
    const p = await plan(ctx);
    const start = await startPublicCheckout(ctx, { productId: p.id, name: "Sam New", email: "sam.new@example.com" });
    if (start.mode !== "stripe") throw new Error("expected stripe");
    expect(start.kind).toBe("subscription");
    const txn = (await ctx.store.get("transactions", start.transactionId))!;
    const sub = "sub_public_1";
    const ev: SyncEvent = { id: "evt_pub_inv", type: "invoice.paid", invoiceId: txn.stripe_invoice_id!, subscriptionId: sub, billingReason: "subscription_create", amountCents: txn.total_cents, periodEnd: "2026-12-10", paymentIntentId: "pi_s", chargeId: "ch_s", paymentMethodId: "pm_s", customerId: "cus_s", metadata: { gym_id: ctx.gym.id, transaction_id: txn.id, recurring_cents: String(p.price_cents), discount_bps: "0", purpose: "public_checkout" } };
    await run(ctx, ev);
    await run(ctx, { ...ev, id: "evt_pub_inv_2" });
    const ms = await ctx.store.list("memberships", { where: { stripe_subscription_id: sub } });
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ status: "active", current_period_end: "2026-12-10" });
    expect((await ctx.store.get("members", txn.member_id!))!.status).toBe("active");
  });

  it("dashboard refunds are recorded once and reverse the gym transfer; app refunds are skipped", async () => {
    const { ctx, calls } = await stripeCtx();
    const member = await memberWithCard(ctx);
    const pack = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "class_pack", is_active: true } }))[0];
    const { transaction: t } = await purchaseProduct(ctx, { productId: pack.id, memberId: member.id });
    const ev: SyncEvent = { id: "evt_ref_1", type: "charge.refunded", chargeId: t.stripe_charge_id!, paymentIntentId: t.stripe_payment_intent_id, refunds: [{ id: "re_dash_1", amountCents: 1000, fromApp: false }, { id: "re_app_old", amountCents: 500, fromApp: true }] };
    await run(ctx, ev);
    await run(ctx, { ...ev, id: "evt_ref_1b" });
    const after = (await ctx.store.get("transactions", t.id))!;
    expect(after.refunded_cents).toBe(1000);
    expect(after.status).toBe("partially_refunded");
    expect(await ctx.store.count("refunds", { where: { transaction_id: t.id } })).toBe(1);
    expect(calls.some((c) => c.fn === "refund")).toBe(false); // no second refund at Stripe
    expect(calls.filter((c) => c.fn === "reverseTransfer")).toHaveLength(1);

    // Refund from the app, then its webhook: not double-counted.
    await refundTransaction(ctx, { transactionId: t.id, amountCents: 500, reason: "test refund", override: true });
    await run(ctx, { id: "evt_ref_2", type: "charge.refunded", chargeId: t.stripe_charge_id!, paymentIntentId: null, refunds: [{ id: "re_dash_1", amountCents: 1000, fromApp: false }, { id: "re_app_1", amountCents: 500, fromApp: true }] });
    expect((await ctx.store.get("transactions", t.id))!.refunded_cents).toBe(1500);
  });

  it("disputes are tracked; a lost dispute reverses the gym's share once", async () => {
    const { ctx, calls } = await stripeCtx();
    const member = await memberWithCard(ctx);
    const pack = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "class_pack", is_active: true } }))[0];
    const { transaction: t } = await purchaseProduct(ctx, { productId: pack.id, memberId: member.id });
    const base = { disputeId: "dp_1", chargeId: t.stripe_charge_id!, paymentIntentId: null, amountCents: t.total_cents };
    await run(ctx, { id: "evt_dp_1", type: "dispute.created", status: "needs_response", ...base });
    expect((await ctx.store.get("transactions", t.id))!).toMatchObject({ dispute_status: "needs_response", disputed_cents: t.total_cents });
    await run(ctx, { id: "evt_dp_2", type: "dispute.closed", status: "lost", ...base });
    await run(ctx, { id: "evt_dp_3", type: "dispute.closed", status: "lost", ...base });
    expect((await ctx.store.get("transactions", t.id))!).toMatchObject({ dispute_status: "lost", status: "refunded", refunded_cents: t.total_cents });
    expect(calls.filter((c) => c.fn === "reverseTransfer")).toHaveLength(1);
    expect(calls.some((c) => c.fn === "refund")).toBe(false);
  });

  it("card updater events refresh the saved card", async () => {
    const { ctx } = await stripeCtx();
    const member = await memberWithCard(ctx, "pm_upd_1");
    await run(ctx, { id: "evt_pm_1", type: "payment_method.updated", paymentMethodId: "pm_upd_1", brand: "visa", last4: "1881", expMonth: 4, expYear: 2031, fromUpdater: true });
    expect((await ctx.store.first("payment_methods", { where: { member_id: member.id, stripe_payment_method_id: "pm_upd_1" } }))!).toMatchObject({ last4: "1881", exp_year: 2031, source: "updater" });
  });

  it("demo/stub mode keeps the one-charge membership (no subscription)", async () => {
    const ctx = await makeCtx();
    const member = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id, status: "trial" } }))[0];
    const r = await purchaseProduct(ctx, { productId: (await plan(ctx)).id, memberId: member.id });
    expect(r.membership!.stripe_subscription_id).toBeNull();
    const pub = await startPublicCheckout(ctx, { productId: (await plan(ctx)).id, name: "Demo Person", email: "demo.person@example.com" });
    expect(pub.mode).toBe("stub");
  });
});
