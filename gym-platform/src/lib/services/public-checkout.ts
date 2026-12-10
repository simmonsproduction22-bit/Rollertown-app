import { z } from "zod";
import { quote } from "@/lib/domain/pricing";
import type { Member } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { ensurePlanPrice, openTransaction, purchaseProduct, subscriptionMetadata } from "./checkout";
import { mustGet, type Ctx } from "./context";

/** Kinds never sold on the public page. */
const NOT_PUBLIC = new Set(["testing_fee", "mat_rent", "retail"]);

export const guestSchema = z.object({
  name: z.string().trim().min(1, "Enter your name.").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email."),
  phone: z.string().trim().max(30).optional(),
});

/**
 * Find the visitor by email, or add them as a prospect. Accounts are optional.
 *
 * An email typed into a public form proves nothing about who is typing it.
 * `created: false` means the email belongs to someone already on file, so the
 * caller must not do anything on that person's behalf that costs them money
 * or signs for them (charge a saved card, sign a waiver, replace their card).
 */
export async function findGuest(ctx: Ctx, input: z.input<typeof guestSchema>): Promise<{ member: Member; created: boolean }> {
  const g = guestSchema.parse(input);
  const name = g.name.split(/\s+/).filter(Boolean);
  const existing = await ctx.store.first("members", { where: { gym_id: ctx.gym.id, email: g.email } });
  if (existing) return { member: existing, created: false };
  const member = await ctx.store.insert("members", {
    gym_id: ctx.gym.id, first_name: name[0].slice(0, 60), last_name: name.slice(1).join(" ").slice(0, 60) || "-",
    email: g.email, phone: g.phone || null, status: "trial", created_at: ctx.now().toISOString(),
  });
  return { member, created: true };
}
export async function findOrCreateGuest(ctx: Ctx, input: z.input<typeof guestSchema>): Promise<Member> {
  return (await findGuest(ctx, input)).member;
}

/** True when this person has a card or payment account on file that a charge could land on. */
export async function hasPaymentOnFile(ctx: Ctx, member: Member): Promise<boolean> {
  return !!member.stripe_customer_id || (await ctx.store.count("payment_methods", { where: { member_id: member.id } })) > 0;
}

export const publicCheckoutSchema = guestSchema.extend({ productId: z.string().uuid() });

export type PublicCheckoutStart =
  | { mode: "stub"; transactionId: string; status: string; message: string }
  | { mode: "stripe"; transactionId: string; clientSecret: string; kind: "payment" | "subscription" };

/**
 * Start a purchase from the public gym page.
 *  - Stripe test mode: a pending transaction plus a PaymentIntent (packages) or
 *    an incomplete Stripe Billing subscription (memberships). The browser pays
 *    with the Payment Element; the webhook settles and grants.
 *  - Demo/stub: charges the stub card straight away.
 */
export async function startPublicCheckout(ctx: Ctx, input: z.input<typeof publicCheckoutSchema>): Promise<PublicCheckoutStart> {
  const a = publicCheckoutSchema.parse(input);
  const product = await mustGet(ctx, "products", a.productId);
  if (!product.is_active || !product.is_public || NOT_PUBLIC.has(product.kind) || product.price_cents <= 0) throw new AppError("That option isn't for sale online.", 404, "NOT_FOUND");
  const member = await findOrCreateGuest(ctx, a);

  if (ctx.payments.mode === "stub") {
    const r = await purchaseProduct(ctx, { productId: product.id, memberId: member.id });
    return { mode: "stub", transactionId: r.transaction.id, status: r.transaction.status, message: r.transaction.status === "succeeded" ? `Demo mode: ${product.name} purchased. No real card was charged.` : r.transaction.failure_reason ?? "Payment failed" };
  }

  if (product.max_per_member) {
    const prior = await ctx.store.count("transactions", { where: { member_id: member.id, product_id: product.id, status: { in: ["succeeded", "partially_refunded"] } } });
    if (prior >= product.max_per_member) throw new AppError(`${product.name} is limited to ${product.max_per_member} per person.`);
  }
  const { customerId } = await ctx.payments.ensureCustomer({ customerId: member.stripe_customer_id, email: member.email, name: `${member.first_name} ${member.last_name}`.trim(), metadata: { gym_id: ctx.gym.id, member_id: member.id } });
  if (customerId !== member.stripe_customer_id) await ctx.store.update("members", member.id, { stripe_customer_id: customerId });

  const q = quote({ unitPriceCents: product.price_cents, platformFeeBps: ctx.gym.platform_fee_bps, feePaidBy: ctx.gym.settings.fee_paid_by });
  const items = [{ name: product.name, quantity: 1, unit_price_cents: product.price_cents, product_id: product.id }];

  if (product.kind === "membership") {
    const firstTime = (await ctx.store.count("memberships", { where: { member_id: member.id, product_id: product.id } })) === 0;
    const feeQ = firstTime && product.signup_fee_cents > 0 ? quote({ unitPriceCents: product.signup_fee_cents, platformFeeBps: ctx.gym.platform_fee_bps, feePaidBy: ctx.gym.settings.fee_paid_by }) : null;
    if (feeQ) items.push({ name: `${product.name}: signup fee`, quantity: 1, unit_price_cents: product.signup_fee_cents, product_id: product.id });
    const { txn } = await openTransaction(ctx, { member, coach: null, product, totalCents: q.totalCents + (feeQ?.totalCents ?? 0), subtotalCents: q.subtotalCents + (feeQ?.subtotalCents ?? 0), description: feeQ ? `${product.name} + signup fee` : product.name, items });
    const plan = await ensurePlanPrice(ctx, product);
    const sub = await ctx.payments.createSubscription({
      customerId, priceId: plan.priceId, productId: plan.productId, amountCents: q.totalCents, interval: product.interval ?? "month", currency: ctx.gym.currency,
      paymentMethodId: null, signupFeeCents: feeQ?.totalCents ?? 0,
      metadata: { ...subscriptionMetadata(ctx, { member, product, txn, recurringCents: q.totalCents, discountBps: 0 }), purpose: "public_checkout" },
    });
    await ctx.store.update("transactions", txn.id, { stripe_invoice_id: sub.invoiceId, stripe_payment_intent_id: sub.paymentIntentId });
    if (!sub.clientSecret) throw new AppError("Couldn't start the payment. Please try again.", 502);
    return { mode: "stripe", transactionId: txn.id, clientSecret: sub.clientSecret, kind: "subscription" };
  }

  const coach = product.coach_id ? await ctx.store.get("coaches", product.coach_id) : null;
  const { txn } = await openTransaction(ctx, { member, coach, product, totalCents: q.totalCents, subtotalCents: q.subtotalCents, description: product.name, items });
  const pi = await ctx.payments.createPaymentIntent({
    amountCents: q.totalCents, currency: ctx.gym.currency, email: member.email ?? "", description: `${ctx.gym.name}: ${product.name}`, transferGroup: txn.transfer_group ?? txn.id,
    customerId, metadata: { gym_id: ctx.gym.id, transaction_id: txn.id, member_id: member.id, product_id: product.id, purpose: "public_checkout" },
  });
  await ctx.store.update("transactions", txn.id, { stripe_payment_intent_id: pi.paymentIntentId });
  if (!pi.clientSecret) throw new AppError("Couldn't start the payment. Please try again.", 502);
  return { mode: "stripe", transactionId: txn.id, clientSecret: pi.clientSecret, kind: "payment" };
}

/** What the "thanks" page may show about a public purchase: status and description only. */
export async function publicPurchaseStatus(ctx: Ctx, transactionId: string) {
  const parsed = z.string().uuid().safeParse(transactionId);
  if (!parsed.success) return null;
  const txn = await ctx.store.get("transactions", parsed.data);
  if (!txn || txn.gym_id !== ctx.gym.id) return null;
  return { status: txn.status, description: txn.description, totalCents: txn.total_cents, receipt: txn.receipt_number };
}
