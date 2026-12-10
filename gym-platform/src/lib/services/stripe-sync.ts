import { dunningMessage } from "@/lib/domain/dunning";
import { formatCents } from "@/lib/domain/money";
import type { Store } from "@/lib/data/store";
import type { DisputeStatus, Member, Transaction } from "@/lib/data/types";
import type { SyncEvent } from "@/lib/payments/events";
import type { PaymentsProvider } from "@/lib/payments/provider";
import { grantProduct, linesForTransaction, openTransaction, settleTransaction, failTransaction } from "./checkout";
import { audit, loadGym, type Ctx } from "./context";
import { settleMemberAfterMembershipEnds } from "./memberships";
import { notifyMember } from "./notify";
import { refundTransaction } from "./refunds";

/**
 * Stripe webhook reconciliation. Every event id is recorded in stripe_events,
 * so a retried or duplicated delivery is processed once; each handler is also
 * idempotent on its own Stripe ids (invoice, refund, dispute) in case events
 * arrive out of order. Runs on the service store after the signature check.
 */
export async function processStripeEvent(store: Store, payments: PaymentsProvider, ev: SyncEvent, now: Date, appUrl: string): Promise<"processed" | "duplicate" | "ignored"> {
  const prev = await store.get("stripe_events", ev.id);
  if (prev && (prev.status === "processed" || prev.status === "ignored")) return "duplicate";
  if (!prev) await store.insert("stripe_events", { id: ev.id, type: ev.type === "ignored" ? ev.stripeType : ev.type, status: "processing", received_at: now.toISOString(), created_at: now.toISOString() });
  try {
    const gymId = await handle({ store, payments, now, appUrl }, ev);
    const status = gymId === undefined ? "ignored" : "processed";
    await store.update("stripe_events", ev.id, { status, gym_id: gymId ?? null, processed_at: now.toISOString(), error: null });
    return status === "ignored" ? "ignored" : "processed";
  } catch (e) {
    await store.update("stripe_events", ev.id, { status: "failed", error: String((e as Error).message ?? e).slice(0, 500) });
    throw e; // 500 → Stripe retries the delivery later
  }
}

interface Env { store: Store; payments: PaymentsProvider; now: Date; appUrl: string }

async function ctxFor(env: Env, gymId: string): Promise<Ctx> {
  return { store: env.store, gym: await loadGym(env.store, gymId), actor: { userId: null, label: "stripe", role: "system" }, payments: env.payments, now: () => env.now };
}

/** Returns the gym the event belonged to, null if processed without one, undefined if ignored. */
async function handle(env: Env, ev: SyncEvent): Promise<string | null | undefined> {
  const { store } = env;
  switch (ev.type) {
    case "account.updated": {
      const gym = await store.first("gyms", { where: { stripe_account_id: ev.accountId } });
      if (!gym) return undefined;
      await store.update("gyms", gym.id, { stripe_charges_enabled: ev.chargesEnabled, stripe_payouts_enabled: ev.payoutsEnabled });
      return gym.id;
    }

    case "payment_intent.succeeded": {
      const txn = await txnFromMetadata(store, ev.metadata, ev.paymentIntentId);
      if (!txn) return undefined;
      if (txn.status !== "pending" && txn.status !== "failed") return txn.gym_id; // saved-card charge already settled in-app
      const ctx = await ctxFor(env, txn.gym_id);
      const paid = await settleTransaction(ctx, txn.id, await linesForTransaction(ctx, txn), { paymentIntentId: ev.paymentIntentId, chargeId: ev.chargeId });
      const member = paid.member_id ? await store.get("members", paid.member_id) : null;
      // Only public-page purchases are granted here; saved-card sales are granted by the in-app flow.
      if (member && ev.metadata.purpose === "public_checkout") {
        await saveCard(ctx, member, ev.customerId, ev.paymentMethodId);
        await grantForPublicPurchase(ctx, member, paid);
      }
      return txn.gym_id;
    }

    case "payment_intent.payment_failed": {
      const txn = await txnFromMetadata(store, ev.metadata, ev.paymentIntentId);
      if (!txn || txn.status !== "pending") return txn?.gym_id ?? undefined;
      // On-page payment: the buyer sees the error and can try again on the same intent.
      await store.update("transactions", txn.id, { failure_reason: ev.message });
      return txn.gym_id;
    }

    case "invoice.paid": {
      const byInvoice = await store.first("transactions", { where: { stripe_invoice_id: ev.invoiceId } });
      if (byInvoice?.status === "succeeded" || byInvoice?.status === "refunded" || byInvoice?.status === "partially_refunded") return byInvoice.gym_id;
      const ms = await store.first("memberships", { where: { stripe_subscription_id: ev.subscriptionId } });

      if (!ms) {
        // First invoice of a subscription started on the public page (Payment Element).
        const txn = await txnFromMetadata(store, ev.metadata, null);
        if (!txn) return undefined;
        const ctx = await ctxFor(env, txn.gym_id);
        const paid = await settleTransaction(ctx, txn.id, await linesForTransaction(ctx, txn), { paymentIntentId: ev.paymentIntentId, chargeId: ev.chargeId, invoiceId: ev.invoiceId });
        const member = await store.get("members", paid.member_id ?? "");
        const product = await store.get("products", paid.product_id ?? "");
        if (!member || !product || member.gym_id !== txn.gym_id || product.gym_id !== txn.gym_id) throw new Error("Subscription metadata doesn't match this gym's member/plan");
        await saveCard(ctx, member, ev.customerId, ev.paymentMethodId);
        await grantProduct(ctx, { member, product, txn: paid, recurringCents: Number(ev.metadata.recurring_cents) || product.price_cents, quantity: 1, discountBps: Number(ev.metadata.discount_bps) || 0, subscription: { id: ev.subscriptionId, periodEnd: ev.periodEnd } });
        return txn.gym_id;
      }

      // Renewal (or a retried invoice that failed earlier).
      const ctx = await ctxFor(env, ms.gym_id);
      const member = await store.get("members", ms.member_id);
      const product = await store.get("products", ms.product_id);
      const txn = byInvoice ?? (await openTransaction(ctx, {
        member, coach: null, product, totalCents: ev.amountCents, description: `${product?.name ?? "Membership"} renewal`,
        items: [{ name: `${product?.name ?? "Membership"} renewal`, quantity: 1, unit_price_cents: ev.amountCents, product_id: product?.id ?? null }],
      })).txn;
      await store.update("transactions", txn.id, { membership_id: ms.id, stripe_invoice_id: ev.invoiceId });
      await settleTransaction(ctx, txn.id, await linesForTransaction(ctx, txn), { paymentIntentId: ev.paymentIntentId, chargeId: ev.chargeId, invoiceId: ev.invoiceId });
      await store.update("memberships", ms.id, { status: ms.status === "frozen" ? "frozen" : "active", current_period_end: ev.periodEnd, failed_payment_count: 0 });
      if (member?.status === "past_due") await store.update("members", member.id, { status: "active" });
      return ms.gym_id;
    }

    case "invoice.payment_failed": {
      const ms = await store.first("memberships", { where: { stripe_subscription_id: ev.subscriptionId } });
      if (!ms) return undefined; // first public-page invoice: the buyer sees the error on the page
      const ctx = await ctxFor(env, ms.gym_id);
      const member = await store.get("members", ms.member_id);
      const product = await store.get("products", ms.product_id);
      let txn = await store.first("transactions", { where: { stripe_invoice_id: ev.invoiceId } });
      if (!txn) {
        txn = (await openTransaction(ctx, { member, coach: null, product, totalCents: ev.amountCents, description: `${product?.name ?? "Membership"} renewal`, items: [{ name: `${product?.name ?? "Membership"} renewal`, quantity: 1, unit_price_cents: ev.amountCents, product_id: product?.id ?? null }] })).txn;
        await store.update("transactions", txn.id, { membership_id: ms.id });
      }
      txn = await failTransaction(ctx, txn.id, { paymentIntentId: txn.stripe_payment_intent_id, reason: ev.message, retry: false, invoiceId: ev.invoiceId });
      await store.update("transactions", txn.id, { attempt_count: ev.attemptCount, next_retry_at: ev.nextAttemptAt });
      await store.update("memberships", ms.id, { status: "past_due", failed_payment_count: ev.attemptCount });
      if (member) {
        await store.update("members", member.id, { status: "past_due" });
        await store.insert("dunning_attempts", { gym_id: ms.gym_id, transaction_id: txn.id, attempt: ev.attemptCount, channel: "retry", outcome: ev.message.slice(0, 200), created_at: env.now.toISOString() });
        const body = dunningMessage({ firstName: member.first_name, gymName: ctx.gym.name, amount: formatCents(ev.amountCents), updateUrl: `${env.appUrl}/m/pay?update=1`, finalNotice: !ev.nextAttemptAt });
        await notifyMember(ctx, member, { category: "dunning", sms: body, subject: "Payment didn't go through", refId: txn.id });
        for (const channel of ["email", "sms"] as const) await store.insert("dunning_attempts", { gym_id: ms.gym_id, transaction_id: txn.id, attempt: ev.attemptCount, channel, outcome: "sent", created_at: env.now.toISOString() });
      }
      return ms.gym_id;
    }

    case "subscription.updated": {
      const ms = await store.first("memberships", { where: { stripe_subscription_id: ev.subscriptionId } });
      if (!ms) return undefined;
      await store.update("memberships", ms.id, { cancel_at_period_end: ev.cancelAtPeriodEnd, ...(ev.periodEnd && ms.status !== "frozen" ? { current_period_end: ev.periodEnd } : {}) });
      return ms.gym_id;
    }

    case "subscription.deleted": {
      const ms = await store.first("memberships", { where: { stripe_subscription_id: ev.subscriptionId } });
      if (!ms) return undefined;
      if (ms.status !== "cancelled" && ms.status !== "expired") {
        const ctx = await ctxFor(env, ms.gym_id);
        await store.update("memberships", ms.id, { status: "cancelled", cancelled_on: ev.endedOn, cancel_at_period_end: false });
        await audit(ctx, "membership.cancelled", "memberships", ms.id, { reason: "stripe_subscription_ended" });
        await settleMemberAfterMembershipEnds(ctx, ms.member_id);
      }
      return ms.gym_id;
    }

    case "charge.refunded": {
      const txn = await txnByCharge(store, ev.chargeId, ev.paymentIntentId);
      if (!txn) return undefined;
      const ctx = await ctxFor(env, txn.gym_id);
      for (const r of ev.refunds) {
        if (r.fromApp) continue; // refunded from this app: already recorded (and its transfer reversed)
        await refundTransaction(ctx, { transactionId: txn.id, amountCents: r.amountCents, reason: "Refunded in the Stripe dashboard", creditsAction: "auto", external: { stripeId: r.id, kind: "dashboard_refund" } });
      }
      return txn.gym_id;
    }

    case "dispute.created":
    case "dispute.updated":
    case "dispute.closed": {
      const txn = await txnByCharge(store, ev.chargeId, ev.paymentIntentId);
      if (!txn) return undefined;
      const ctx = await ctxFor(env, txn.gym_id);
      await store.update("transactions", txn.id, { dispute_status: ev.status as DisputeStatus, disputed_cents: ev.amountCents });
      await audit(ctx, `payment.${ev.type}`, "transactions", txn.id, { dispute_id: ev.disputeId, status: ev.status, amount_cents: ev.amountCents });
      // A lost dispute takes the money back from the platform: pull the gym's share back like a refund.
      if (ev.type === "dispute.closed" && ev.status === "lost" && txn.total_cents - txn.refunded_cents > 0) {
        await refundTransaction(ctx, { transactionId: txn.id, amountCents: ev.amountCents, reason: "Chargeback lost", creditsAction: "auto", external: { stripeId: ev.disputeId, kind: "dispute_lost" } });
      }
      return txn.gym_id;
    }

    case "payment_method.updated": {
      const cards = await store.list("payment_methods", { where: { stripe_payment_method_id: ev.paymentMethodId } });
      for (const c of cards) {
        await store.update("payment_methods", c.id, { brand: ev.brand, last4: ev.last4, exp_month: ev.expMonth, exp_year: ev.expYear, ...(ev.fromUpdater ? { source: "updater" as const } : {}) });
      }
      return cards[0]?.gym_id ?? undefined;
    }

    case "ignored":
      return undefined;
  }
}

/** Find our transaction from Stripe metadata, and refuse it unless gym and intent agree. */
async function txnFromMetadata(store: Store, md: Record<string, string>, paymentIntentId: string | null): Promise<Transaction | null> {
  if (!md.transaction_id || !md.gym_id) return paymentIntentId ? store.first("transactions", { where: { stripe_payment_intent_id: paymentIntentId } }) : null;
  const txn = await store.get("transactions", md.transaction_id);
  if (!txn || txn.gym_id !== md.gym_id) return null;
  if (paymentIntentId && txn.stripe_payment_intent_id && txn.stripe_payment_intent_id !== paymentIntentId) return null;
  return txn;
}

async function txnByCharge(store: Store, chargeId: string, paymentIntentId: string | null) {
  return (await store.first("transactions", { where: { stripe_charge_id: chargeId } }))
    ?? (paymentIntentId ? store.first("transactions", { where: { stripe_payment_intent_id: paymentIntentId } }) : null);
}

/**
 * Card entered in the Payment Element on the public page. It becomes the
 * default only when the person has no default card yet: the public page takes
 * any email, so it must not be able to swap out a member's existing card.
 */
async function saveCard(ctx: Ctx, member: Member, customerId: string | null, paymentMethodId: string | null) {
  if (customerId && !member.stripe_customer_id) await ctx.store.update("members", member.id, { stripe_customer_id: customerId });
  if (!paymentMethodId) return;
  const cards = await ctx.store.list("payment_methods", { where: { member_id: member.id } });
  if (cards.some((c) => c.stripe_payment_method_id === paymentMethodId)) return;
  const isDefault = !cards.some((x) => x.is_default);
  await ctx.store.insert("payment_methods", { gym_id: ctx.gym.id, member_id: member.id, stripe_payment_method_id: paymentMethodId, brand: null, last4: null, exp_month: null, exp_year: null, is_default: isDefault, source: "new", created_at: ctx.now().toISOString() });
}

/** Packages bought on the public page: grant credits once. */
async function grantForPublicPurchase(ctx: Ctx, member: Member, txn: Transaction) {
  if (!txn.product_id) return;
  if (await ctx.store.first("entitlements", { where: { transaction_id: txn.id } })) return;
  const product = await ctx.store.get("products", txn.product_id);
  if (!product || product.gym_id !== ctx.gym.id || product.kind === "membership") return;
  await grantProduct(ctx, { member, product, txn, recurringCents: txn.total_cents, quantity: 1, discountBps: 0 });
}
