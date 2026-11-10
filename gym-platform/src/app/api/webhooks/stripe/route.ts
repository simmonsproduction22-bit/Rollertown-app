import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { normalizeStripeEvent, payments, stripeClient } from "@/lib/payments/stripe";
import { serviceStore } from "@/lib/data";
import { processStripeEvent } from "@/lib/services/stripe-sync";
import { log } from "@/lib/log";

/**
 * Stripe webhook (test mode). Verifies the signature against
 * STRIPE_WEBHOOK_SECRET, then reconciles idempotently (each event id is
 * processed once; see src/lib/services/stripe-sync.ts):
 *  - account.updated → gym charges/payouts enabled
 *  - payment_intent.succeeded / payment_failed → public-page purchases settle
 *  - invoice.paid / invoice.payment_failed → membership renewals and dunning
 *  - customer.subscription.updated / deleted → membership status
 *  - charge.refunded → dashboard refunds recorded, gym transfer reversed
 *  - charge.dispute.* → dispute status; a lost dispute is treated as a refund
 *  - payment_method.automatically_updated / updated → card updater
 * Returns 500 on a processing error so Stripe retries the delivery.
 */
export async function POST(req: NextRequest) {
  const stripe = stripeClient();
  if (!stripe || !env.stripeWebhookSecret) return NextResponse.json({ success: false, error: "Stripe not configured" }, { status: 501 });
  const sig = req.headers.get("stripe-signature") ?? "";
  let event;
  try {
    event = stripe.webhooks.constructEvent(await req.text(), sig, env.stripeWebhookSecret);
  } catch {
    return NextResponse.json({ success: false, error: "Bad signature" }, { status: 400 });
  }
  if (event.livemode) {
    log.warn("stripe.webhook_livemode_refused", { id: event.id, type: event.type });
    return NextResponse.json({ success: false, error: "Live-mode events are not accepted by this build" }, { status: 400 });
  }
  try {
    const store = await serviceStore();
    const result = await processStripeEvent(store, payments(), await normalizeStripeEvent(event), new Date(), env.appUrl);
    if (result === "ignored") log.info("stripe.webhook_ignored", { type: event.type });
    return NextResponse.json({ received: true, result });
  } catch (e) {
    log.error("stripe.webhook_failed", { id: event.id, type: event.type, error: String((e as Error).message ?? e) });
    return NextResponse.json({ success: false, error: "Processing failed" }, { status: 500 });
  }
}
