import "server-only";
import Stripe from "stripe";
import { env, isDemoMode, stripeEnabled } from "@/lib/env";
import { AppError } from "@/lib/result";
import type { SyncEvent } from "./events";
import type { PaymentsProvider, SubscriptionResult } from "./provider";
import { stubPayments } from "./stub";

let client: Stripe | null = null;
function stripe(): Stripe {
  if (!client) client = new Stripe(env.stripeSecretKey);
  return client;
}

export const stripePayments: PaymentsProvider = {
  mode: "stripe",
  async onboardingLink({ accountId, email, returnUrl, refreshUrl }) {
    const acct = accountId ?? (await stripe().accounts.create({
      type: "express", email: email ?? undefined,
      capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    })).id;
    const link = await stripe().accountLinks.create({ account: acct, type: "account_onboarding", return_url: returnUrl, refresh_url: refreshUrl });
    return { accountId: acct, url: link.url };
  },
  async chargeSavedCard({ customerId, paymentMethodId, amountCents, currency, description, transferGroup, metadata }) {
    if (!customerId || !paymentMethodId) return { paymentIntentId: "", chargeId: null, status: "failed", failureReason: "No card on file" };
    try {
      const pi = await stripe().paymentIntents.create({
        amount: amountCents, currency, customer: customerId, payment_method: paymentMethodId, off_session: true, confirm: true,
        description, transfer_group: transferGroup, metadata,
      });
      return { paymentIntentId: pi.id, chargeId: typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null, status: pi.status === "succeeded" ? "succeeded" : "requires_action" };
    } catch (e) {
      const err = e as Stripe.errors.StripeError;
      return { paymentIntentId: (err.payment_intent as { id?: string } | undefined)?.id ?? "", chargeId: null, status: "failed", failureReason: `${err.code ?? "error"}: ${err.decline_code ?? err.message}` };
    }
  },
  async createPaymentIntent({ amountCents, currency, email, description, transferGroup, metadata, customerId }) {
    const pi = await stripe().paymentIntents.create({
      amount: amountCents, currency, receipt_email: email, description, transfer_group: transferGroup, metadata, ...(customerId ? { customer: customerId } : {}),
      automatic_payment_methods: { enabled: true }, setup_future_usage: "off_session",
    });
    return { paymentIntentId: pi.id, chargeId: null, status: "requires_action", clientSecret: pi.client_secret ?? undefined };
  },
  async ensureCustomer({ customerId, email, name, metadata }) {
    if (customerId) return { customerId };
    const c = await stripe().customers.create({ email: email ?? undefined, name, metadata });
    return { customerId: c.id };
  },
  async ensurePlanPrice({ priceId, name, amountCents, currency, interval, metadata }) {
    let productId: string | null = null;
    if (priceId) {
      const p = await stripe().prices.retrieve(priceId);
      productId = typeof p.product === "string" ? p.product : p.product.id;
      if (p.active && p.unit_amount === amountCents && p.currency === currency && p.recurring?.interval === interval) return { priceId, productId };
    }
    productId ??= (await stripe().products.create({ name, metadata })).id;
    const price = await stripe().prices.create({ product: productId, unit_amount: amountCents, currency, recurring: { interval }, metadata });
    return { priceId: price.id, productId };
  },
  async createSubscription(a) {
    const sub = await stripe().subscriptions.create({
      customer: a.customerId,
      items: [a.priceId ? { price: a.priceId } : { price_data: { currency: a.currency, product: a.productId, unit_amount: a.amountCents, recurring: { interval: a.interval } } }],
      ...(a.signupFeeCents > 0 ? { add_invoice_items: [{ price_data: { currency: a.currency, product: a.productId, unit_amount: a.signupFeeCents }, metadata: { kind: "signup_fee" } }] } : {}),
      metadata: a.metadata,
      ...(a.paymentMethodId
        ? { default_payment_method: a.paymentMethodId, payment_behavior: "allow_incomplete" as const, off_session: true }
        : { payment_behavior: "default_incomplete" as const, payment_settings: { save_default_payment_method: "on_subscription" as const } }),
      expand: ["latest_invoice.confirmation_secret"],
    });
    const inv = sub.latest_invoice && typeof sub.latest_invoice !== "string" ? sub.latest_invoice : null;
    const refs = inv?.id ? await invoiceRefs(inv.id) : { paymentIntentId: null, chargeId: null, paymentMethodId: null, message: null };
    const periodEnd = toDay(sub.items.data[0]?.current_period_end);
    const base = { subscriptionId: sub.id, invoiceId: inv?.id ?? null, paymentIntentId: refs.paymentIntentId, chargeId: refs.chargeId, currentPeriodEnd: periodEnd };
    if (sub.status === "active" || sub.status === "trialing") return { ...base, status: "active" } satisfies SubscriptionResult;
    if (!a.paymentMethodId) return { ...base, status: "incomplete", clientSecret: inv?.confirmation_secret?.client_secret ?? undefined };
    return { ...base, status: "failed", failureReason: refs.message ?? `Subscription ${sub.status}` };
  },
  async cancelSubscription({ subscriptionId, atPeriodEnd }) {
    if (atPeriodEnd) await stripe().subscriptions.update(subscriptionId, { cancel_at_period_end: true });
    else await stripe().subscriptions.cancel(subscriptionId);
  },
  async pauseSubscription({ subscriptionId, resumesAt }) {
    await stripe().subscriptions.update(subscriptionId, { pause_collection: { behavior: "void", resumes_at: Math.floor(Date.parse(resumesAt) / 1000) } });
  },
  async transferToGym({ amountCents, currency, gymAccountId, transferGroup, sourceCharge }) {
    const t = await stripe().transfers.create({ amount: amountCents, currency, destination: gymAccountId, transfer_group: transferGroup, ...(sourceCharge ? { source_transaction: sourceCharge } : {}) },
      // One transfer per sale. If the same sale is settled twice (two webhooks, a retry), Stripe returns the first transfer instead of sending the money again.
      { idempotencyKey: `transfer_${transferGroup}_${amountCents}` });
    return { transferId: t.id };
  },
  async refund({ paymentIntentId, amountCents, reason }) {
    // source=app lets the webhook skip refunds this app already recorded.
    const r = await stripe().refunds.create({ payment_intent: paymentIntentId, amount: amountCents, metadata: { reason: reason.slice(0, 450), source: "app" } });
    return { refundId: r.id };
  },
  async reverseTransfer({ transferId, amountCents }) {
    const r = await stripe().transfers.createReversal(transferId, { amount: amountCents });
    return { reversalId: r.id };
  },
  async cardUpdateLink({ customerId, returnUrl }) {
    if (!customerId) return { url: returnUrl };
    const s = await stripe().billingPortal.sessions.create({ customer: customerId, return_url: returnUrl });
    return { url: s.url };
  },
};

/**
 * Stripe when keys are set. The pretend card processor is for demo mode only:
 * a real gym with no payment keys must not "sell" things without taking money,
 * so there every payment call is refused with a plain message.
 */
const NOT_SET_UP = "Card payments aren't set up for this gym yet.";
const unconfiguredPayments = new Proxy(stubPayments, {
  get(target, prop, receiver) {
    if (prop === "mode") return "stripe";
    const v = Reflect.get(target, prop, receiver);
    return typeof v === "function" ? async () => { throw new AppError(NOT_SET_UP, 503, "PAYMENTS_NOT_CONFIGURED"); } : v;
  },
}) as PaymentsProvider;

export function payments(): PaymentsProvider {
  if (stripeEnabled()) return stripePayments;
  return isDemoMode() ? stubPayments : unconfiguredPayments;
}

export function stripeClient(): Stripe | null {
  return stripeEnabled() ? stripe() : null;
}

const toDay = (unix: number | null | undefined) => new Date((unix ?? Date.now() / 1000) * 1000).toISOString().slice(0, 10);
const idOf = (x: string | { id: string } | null | undefined) => (x == null ? null : typeof x === "string" ? x : x.id);

/** The PaymentIntent, charge and card behind an invoice (basil API: via invoice payments). */
async function invoiceRefs(invoiceId: string) {
  const list = await stripe().invoicePayments.list({ invoice: invoiceId, expand: ["data.payment.payment_intent"] });
  const pay = list.data.find((p) => p.status === "paid") ?? list.data[0];
  const pi = pay?.payment.payment_intent && typeof pay.payment.payment_intent !== "string" ? pay.payment.payment_intent : null;
  return {
    paymentIntentId: pi?.id ?? idOf(pay?.payment.payment_intent),
    chargeId: idOf(pi?.latest_charge) ?? idOf(pay?.payment.charge),
    paymentMethodId: idOf(pi?.payment_method),
    message: pi?.last_payment_error?.message ?? null,
  };
}

const meta = (m: Stripe.Metadata | null | undefined): Record<string, string> => ({ ...(m ?? {}) });

/** Turn a signature-verified Stripe event into the app's SyncEvent. */
export async function normalizeStripeEvent(event: Stripe.Event): Promise<SyncEvent> {
  const id = event.id;
  switch (event.type) {
    case "account.updated": {
      const a = event.data.object;
      return { id, type: "account.updated", accountId: a.id, chargesEnabled: a.charges_enabled ?? false, payoutsEnabled: a.payouts_enabled ?? false };
    }
    case "payment_intent.succeeded": {
      const pi = event.data.object;
      return { id, type: "payment_intent.succeeded", paymentIntentId: pi.id, chargeId: idOf(pi.latest_charge), customerId: idOf(pi.customer), paymentMethodId: idOf(pi.payment_method), amountCents: pi.amount_received, metadata: meta(pi.metadata) };
    }
    case "payment_intent.payment_failed": {
      const pi = event.data.object;
      return { id, type: "payment_intent.payment_failed", paymentIntentId: pi.id, message: pi.last_payment_error?.message ?? "failed", metadata: meta(pi.metadata) };
    }
    case "invoice.paid":
    case "invoice.payment_failed": {
      const inv = event.data.object;
      const details = inv.parent?.subscription_details;
      const subscriptionId = idOf(details?.subscription);
      if (!subscriptionId || !inv.id) return { id, type: "ignored", stripeType: event.type };
      const refs = await invoiceRefs(inv.id);
      if (event.type === "invoice.payment_failed") {
        return { id, type: "invoice.payment_failed", invoiceId: inv.id, subscriptionId, amountCents: inv.amount_due, attemptCount: inv.attempt_count, nextAttemptAt: inv.next_payment_attempt ? new Date(inv.next_payment_attempt * 1000).toISOString() : null, message: refs.message ?? "Payment failed", metadata: meta(details?.metadata) };
      }
      const sub = await stripe().subscriptions.retrieve(subscriptionId);
      return { id, type: "invoice.paid", invoiceId: inv.id, subscriptionId, billingReason: inv.billing_reason ?? "", amountCents: inv.amount_paid, periodEnd: toDay(sub.items.data[0]?.current_period_end), paymentIntentId: refs.paymentIntentId, chargeId: refs.chargeId, paymentMethodId: refs.paymentMethodId, customerId: idOf(inv.customer), metadata: meta(details?.metadata) };
    }
    case "customer.subscription.updated": {
      const sub = event.data.object;
      return { id, type: "subscription.updated", subscriptionId: sub.id, status: sub.status, cancelAtPeriodEnd: sub.cancel_at_period_end, periodEnd: sub.items.data[0] ? toDay(sub.items.data[0].current_period_end) : null };
    }
    case "customer.subscription.deleted": {
      const sub = event.data.object;
      return { id, type: "subscription.deleted", subscriptionId: sub.id, endedOn: toDay(sub.ended_at ?? sub.canceled_at) };
    }
    case "charge.refunded": {
      const ch = event.data.object;
      const refunds = await stripe().refunds.list({ charge: ch.id, limit: 100 });
      return { id, type: "charge.refunded", chargeId: ch.id, paymentIntentId: idOf(ch.payment_intent), refunds: refunds.data.filter((r) => r.status === "succeeded" || r.status === "pending").map((r) => ({ id: r.id, amountCents: r.amount, fromApp: r.metadata?.source === "app" })) };
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const d = event.data.object;
      const type = event.type === "charge.dispute.created" ? "dispute.created" : event.type === "charge.dispute.updated" ? "dispute.updated" : "dispute.closed";
      return { id, type, disputeId: d.id, chargeId: idOf(d.charge)!, paymentIntentId: idOf(d.payment_intent), amountCents: d.amount, status: d.status };
    }
    case "payment_method.automatically_updated":
    case "payment_method.updated": {
      const pm = event.data.object;
      return { id, type: "payment_method.updated", paymentMethodId: pm.id, brand: pm.card?.brand ?? null, last4: pm.card?.last4 ?? null, expMonth: pm.card?.exp_month ?? null, expYear: pm.card?.exp_year ?? null, fromUpdater: event.type === "payment_method.automatically_updated" };
    }
    default:
      return { id, type: "ignored", stripeType: event.type };
  }
}
