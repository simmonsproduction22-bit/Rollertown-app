import { z } from "zod";
import { quote } from "@/lib/domain/pricing";
import { computeSplits } from "@/lib/domain/splits";
import type { Coach, Entitlement, Member, Membership, Product, Transaction } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";
import { markLeadJoined } from "./leads";
import { emitWebhook } from "./webhooks";

export const checkoutSchema = z.object({
  productId: z.string().uuid(),
  memberId: z.string().uuid(),
  quantity: z.number().int().min(1).max(20).default(1),
  siblingIndex: z.number().int().min(0).max(10).default(0),
});

export interface CheckoutResult {
  readonly transaction: Transaction;
  readonly entitlement: Entitlement | null;
  readonly membership: Membership | null;
}

function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 86_400_000);
}

/** Charge a member's saved card for a product and grant what they bought. */
export async function purchaseProduct(ctx: Ctx, input: z.input<typeof checkoutSchema>): Promise<CheckoutResult> {
  const args = checkoutSchema.parse(input);
  const product = await mustGet(ctx, "products", args.productId);
  if (!product.is_active) throw new AppError("This product is no longer available.");
  const member = await mustGet(ctx, "members", args.memberId);
  if (product.max_per_member) {
    const prior = await ctx.store.count("transactions", { where: { member_id: member.id, product_id: product.id, status: { in: ["succeeded", "partially_refunded"] } } });
    if (prior >= product.max_per_member) throw new AppError(`${product.name} is limited to ${product.max_per_member} per person.`);
  }
  const coach = product.coach_id ? await mustGet(ctx, "coaches", product.coach_id) : null;
  const q = quote({
    unitPriceCents: product.price_cents, quantity: args.quantity, siblingIndex: product.family_eligible ? args.siblingIndex : 0,
    siblingDiscountBps: product.sibling_discount_bps, platformFeeBps: ctx.gym.platform_fee_bps, feePaidBy: ctx.gym.settings.fee_paid_by,
  });
  // Membership signup fee: once per member per plan, on the first charge only.
  const signupFee = product.kind === "membership" && product.signup_fee_cents > 0
    && (await ctx.store.count("memberships", { where: { member_id: member.id, product_id: product.id } })) === 0 ? product.signup_fee_cents : 0;
  const feeQ = signupFee ? quote({ unitPriceCents: signupFee, platformFeeBps: ctx.gym.platform_fee_bps, feePaidBy: ctx.gym.settings.fee_paid_by }) : null;
  const items = [{ name: product.name, quantity: args.quantity, unit_price_cents: product.price_cents, product_id: product.id }];
  if (feeQ) items.push({ name: `${product.name}: signup fee`, quantity: 1, unit_price_cents: signupFee, product_id: product.id });
  const discountBps = product.family_eligible && args.siblingIndex > 0 ? product.sibling_discount_bps : 0;
  // Real Stripe: memberships are Stripe Billing subscriptions. Demo/stub keeps the one-charge path below.
  if (product.kind === "membership" && ctx.payments.mode === "stripe") {
    return subscribeSavedCard(ctx, { member, product, items, recurringCents: q.totalCents, signupFeeCents: feeQ?.totalCents ?? 0, subtotalCents: q.subtotalCents + (feeQ?.subtotalCents ?? 0), discountCents: q.discountCents, discountBps });
  }
  const txn = await chargeAndSplit(ctx, {
    member, coach, product, totalCents: q.totalCents + (feeQ?.totalCents ?? 0), subtotalCents: q.subtotalCents + (feeQ?.subtotalCents ?? 0),
    discountCents: q.discountCents, description: feeQ ? `${product.name} + signup fee` : product.name, items,
  });
  if (txn.status !== "succeeded") return { transaction: txn, entitlement: null, membership: null };
  const granted = await grantProduct(ctx, { member, product, txn, recurringCents: q.totalCents, quantity: args.quantity, discountBps });
  return { transaction: txn, ...granted };
}

/** Give the member what they paid for: a membership, or a credit package. */
export async function grantProduct(ctx: Ctx, a: { member: Member; product: Product; txn: Transaction; recurringCents: number; quantity: number; discountBps: number; subscription?: { id: string; periodEnd: string } }) {
  const now = ctx.now();
  const p = a.product;
  // Idempotent: the webhook and the in-app flow may both try to grant the same sale.
  if (p.kind === "membership") {
    const existing = a.subscription
      ? await ctx.store.first("memberships", { where: { stripe_subscription_id: a.subscription.id } })
      : a.txn.membership_id ? await ctx.store.get("memberships", a.txn.membership_id) : null;
    if (existing) return { entitlement: null, membership: existing };
  } else {
    const existing = await ctx.store.first("entitlements", { where: { transaction_id: a.txn.id } });
    if (existing) return { entitlement: existing, membership: null };
  }
  if (p.kind === "membership") {
    const periodDays = p.interval === "year" ? 365 : p.interval === "week" ? 7 : 30;
    const membership = await ctx.store.insert("memberships", {
      gym_id: ctx.gym.id, member_id: a.member.id, product_id: p.id, family_id: a.member.family_id, status: "active",
      price_cents: a.recurringCents, discount_bps: a.discountBps, started_on: now.toISOString().slice(0, 10),
      current_period_end: a.subscription?.periodEnd ?? addDays(now, periodDays).toISOString().slice(0, 10), cancel_at_period_end: false, cancelled_on: null,
      stripe_subscription_id: a.subscription?.id ?? null, failed_payment_count: 0, created_at: now.toISOString(),
    });
    await ctx.store.update("transactions", a.txn.id, { membership_id: membership.id });
    if (a.member.status !== "active") await ctx.store.update("members", a.member.id, { status: "active" });
    await markLeadJoined(ctx, a.member);
    return { entitlement: null, membership };
  }
  const credits = (p.lesson_credits ?? p.class_credits ?? 0) * a.quantity;
  if (credits === 0) return { entitlement: null, membership: null };
  const expiryDays = p.expires_after_days ?? ctx.gym.settings.packages.default_expiration_days;
  const entitlement = await ctx.store.insert("entitlements", {
    gym_id: ctx.gym.id, member_id: a.member.id, product_id: p.id, coach_id: p.coach_id, transaction_id: a.txn.id,
    kind: p.lesson_credits ? "lesson" : "class", credits_total: credits, credits_used: 0, amount_paid_cents: a.txn.total_cents,
    purchased_at: now.toISOString(), expires_at: addDays(now, expiryDays).toISOString(), status: "active", migrated: false,
  });
  await ctx.store.insert("credit_ledger", { gym_id: ctx.gym.id, entitlement_id: entitlement.id, delta: credits, reason: "purchase", ref_id: a.txn.id, created_at: now.toISOString() });
  return { entitlement, membership: null };
}

type SaleArgs = {
  member: Member | null; coach: Coach | null; product: Product | null; totalCents: number; subtotalCents?: number; discountCents?: number;
  description: string; payerEmail?: string | null; items: { name: string; quantity: number; unit_price_cents: number; product_id?: string | null; inventory_item_id?: string | null }[];
  perSessionRentCents?: number;
};

/** Create the pending transaction (and its line items) for a sale, plus how it will split. */
export async function openTransaction(ctx: Ctx, a: SaleArgs) {
  const now = ctx.now().toISOString();
  const lines = computeSplits({
    totalCents: a.totalCents, platformFeeBps: ctx.gym.platform_fee_bps, coachId: a.coach?.id ?? null,
    coachSplitBps: a.product?.coach_split_bps ?? a.coach?.default_coach_split_bps, perSessionRentCents: a.perSessionRentCents,
  });
  const receiptCount = await ctx.store.count("transactions", { where: { gym_id: ctx.gym.id } });
  let txn = await ctx.store.insert("transactions", {
    gym_id: ctx.gym.id, member_id: a.member?.id ?? null, coach_id: a.coach?.id ?? null, product_id: a.product?.id ?? null,
    description: a.description, subtotal_cents: a.subtotalCents ?? a.totalCents, discount_cents: a.discountCents ?? 0,
    platform_fee_cents: lines[0].amountCents, total_cents: a.totalCents, status: "pending",
    payer_email: a.payerEmail ?? a.member?.email ?? null, receipt_number: `R-${2000 + receiptCount}`, created_at: now,
  });
  txn = await ctx.store.update("transactions", txn.id, { transfer_group: `txn_${txn.id}` });
  for (const it of a.items) {
    await ctx.store.insert("transaction_items", { gym_id: ctx.gym.id, transaction_id: txn.id, product_id: it.product_id ?? null, inventory_item_id: it.inventory_item_id ?? null, name: it.name, quantity: it.quantity, unit_price_cents: it.unit_price_cents });
  }
  return { txn, lines };
}

/** Splits for a transaction created earlier (webhook settlement, retries). */
export async function linesForTransaction(ctx: Ctx, txn: Transaction) {
  const product = txn.product_id ? await ctx.store.get("products", txn.product_id) : null;
  const coach = txn.coach_id ? await ctx.store.get("coaches", txn.coach_id) : null;
  return computeSplits({ totalCents: txn.total_cents, platformFeeBps: ctx.gym.platform_fee_bps, coachId: coach?.id ?? null, coachSplitBps: product?.coach_split_bps ?? coach?.default_coach_split_bps });
}

/** Mark a pending transaction paid, record splits and move the gym's money. Idempotent. */
export async function settleTransaction(ctx: Ctx, txnId: string, lines: ReturnType<typeof computeSplits>, paid: { paymentIntentId: string | null; chargeId: string | null; invoiceId?: string | null }): Promise<Transaction> {
  const cur = await mustGet(ctx, "transactions", txnId);
  if (cur.status !== "pending" && cur.status !== "failed") return cur;
  const txn = await ctx.store.update("transactions", cur.id, {
    status: "succeeded", stripe_payment_intent_id: paid.paymentIntentId ?? cur.stripe_payment_intent_id, stripe_charge_id: paid.chargeId,
    stripe_invoice_id: paid.invoiceId ?? cur.stripe_invoice_id, failure_reason: null, next_retry_at: null,
  });
  await recordSplits(ctx, txn, lines);
  await emitWebhook(ctx, "payment.succeeded", { transaction_id: txn.id, amount_cents: txn.total_cents, member_id: txn.member_id });
  await audit(ctx, "payment.succeeded", "transactions", txn.id, { amount_cents: txn.total_cents });
  return txn;
}

/** Mark a transaction failed and schedule the first retry (saved-card charges only). */
export async function failTransaction(ctx: Ctx, txnId: string, a: { paymentIntentId: string | null; reason: string; retry: boolean; invoiceId?: string | null }): Promise<Transaction> {
  const failed = await ctx.store.update("transactions", txnId, {
    status: "failed", stripe_payment_intent_id: a.paymentIntentId || null, failure_reason: a.reason, stripe_invoice_id: a.invoiceId ?? null,
    next_retry_at: a.retry ? new Date(ctx.now().getTime() + (ctx.gym.settings.dunning.retry_days[0] ?? 1) * 86_400_000).toISOString() : null,
  });
  await emitWebhook(ctx, "payment.failed", { transaction_id: failed.id, amount_cents: failed.total_cents });
  return failed;
}

/**
 * Core money path used by every sale (products, privates, POS, fees):
 * creates the transaction, charges the saved card, records splits and
 * transfers the gym's money (including any coach share) to the gym.
 */
export async function chargeAndSplit(ctx: Ctx, a: SaleArgs & { paymentMethodId?: string | null }): Promise<Transaction> {
  const { txn, lines } = await openTransaction(ctx, a);
  if (a.totalCents === 0) return ctx.store.update("transactions", txn.id, { status: "succeeded" });

  const pm = a.member ? await ctx.store.first("payment_methods", { where: { member_id: a.member.id, is_default: true } }) : null;
  const charge = await ctx.payments.chargeSavedCard({
    customerId: a.member?.stripe_customer_id ?? (ctx.payments.mode === "stub" ? "cus_stub" : null),
    paymentMethodId: a.paymentMethodId ?? pm?.stripe_payment_method_id ?? (ctx.payments.mode === "stub" ? "pm_stub" : null),
    amountCents: a.totalCents, currency: ctx.gym.currency, description: a.description, transferGroup: txn.transfer_group ?? txn.id,
    metadata: { gym_id: ctx.gym.id, transaction_id: txn.id },
  });
  if (charge.status !== "succeeded") return failTransaction(ctx, txn.id, { paymentIntentId: charge.paymentIntentId, reason: charge.failureReason ?? "Payment failed", retry: true });
  return settleTransaction(ctx, txn.id, lines, { paymentIntentId: charge.paymentIntentId, chargeId: charge.chargeId });
}

/** Stripe mode: start a membership as a Stripe Billing subscription on the member's saved card. */
async function subscribeSavedCard(ctx: Ctx, a: { member: Member; product: Product; items: SaleArgs["items"]; recurringCents: number; signupFeeCents: number; subtotalCents: number; discountCents: number; discountBps: number }): Promise<CheckoutResult> {
  const pm = await ctx.store.first("payment_methods", { where: { member_id: a.member.id, is_default: true } });
  if (!pm?.stripe_payment_method_id || !a.member.stripe_customer_id) throw new AppError(`${a.member.first_name} has no card on file. They can add one in the member app, or sign up on your public page.`, 402, "NO_CARD");
  const { txn, lines } = await openTransaction(ctx, { member: a.member, coach: null, product: a.product, totalCents: a.recurringCents + a.signupFeeCents, subtotalCents: a.subtotalCents, discountCents: a.discountCents, description: a.signupFeeCents ? `${a.product.name} + signup fee` : a.product.name, items: a.items });
  const plan = await ensurePlanPrice(ctx, a.product);
  const sub = await ctx.payments.createSubscription({
    customerId: a.member.stripe_customer_id, priceId: a.recurringCents === plan.amountCents ? plan.priceId : null, productId: plan.productId,
    amountCents: a.recurringCents, interval: a.product.interval ?? "month", currency: ctx.gym.currency, paymentMethodId: pm.stripe_payment_method_id,
    signupFeeCents: a.signupFeeCents, metadata: subscriptionMetadata(ctx, { member: a.member, product: a.product, txn, recurringCents: a.recurringCents, discountBps: a.discountBps }),
  });
  if (sub.status !== "active") {
    await ctx.payments.cancelSubscription({ subscriptionId: sub.subscriptionId, atPeriodEnd: false }).catch(() => undefined);
    return { transaction: await failTransaction(ctx, txn.id, { paymentIntentId: sub.paymentIntentId, reason: sub.failureReason ?? "Payment failed", retry: false, invoiceId: sub.invoiceId }), entitlement: null, membership: null };
  }
  const paid = await settleTransaction(ctx, txn.id, lines, { paymentIntentId: sub.paymentIntentId, chargeId: sub.chargeId, invoiceId: sub.invoiceId });
  const granted = await grantProduct(ctx, { member: a.member, product: a.product, txn: paid, recurringCents: a.recurringCents, quantity: 1, discountBps: a.discountBps, subscription: { id: sub.subscriptionId, periodEnd: sub.currentPeriodEnd } });
  return { transaction: paid, ...granted };
}

/** What the webhook needs to rebuild a membership from a subscription. */
export function subscriptionMetadata(ctx: Ctx, a: { member: Member; product: Product; txn: Transaction; recurringCents: number; discountBps: number }): Record<string, string> {
  return { gym_id: ctx.gym.id, member_id: a.member.id, product_id: a.product.id, transaction_id: a.txn.id, recurring_cents: String(a.recurringCents), discount_bps: String(a.discountBps) };
}

/** Reuse the plan's Stripe price while it still matches; a changed price makes a new one (existing subscribers keep theirs). */
export async function ensurePlanPrice(ctx: Ctx, product: Product) {
  const amountCents = quote({ unitPriceCents: product.price_cents, platformFeeBps: ctx.gym.platform_fee_bps, feePaidBy: ctx.gym.settings.fee_paid_by }).totalCents;
  const r = await ctx.payments.ensurePlanPrice({ priceId: product.stripe_price_id, name: `${ctx.gym.name}: ${product.name}`, amountCents, currency: ctx.gym.currency, interval: product.interval ?? "month", metadata: { gym_id: ctx.gym.id, product_id: product.id } });
  if (r.priceId !== product.stripe_price_id) await ctx.store.update("products", product.id, { stripe_price_id: r.priceId });
  return { ...r, amountCents };
}

/**
 * Records who earned what and moves the money. Exactly one transfer per sale:
 * gym line + coach line go to the gym's connected account (the coach's share
 * is held by the gym until it pays the coach from the ledger). Both split
 * rows carry that transfer id so a refund can reverse it.
 */
export async function recordSplits(ctx: Ctx, txn: Transaction, lines: ReturnType<typeof computeSplits>): Promise<void> {
  const toGym = lines.filter((l) => l.party !== "platform").reduce((a, l) => a + l.amountCents, 0);
  let transferId: string | null = null;
  if (ctx.gym.stripe_account_id && toGym > 0) {
    transferId = (await ctx.payments.transferToGym({ amountCents: toGym, currency: ctx.gym.currency, gymAccountId: ctx.gym.stripe_account_id, transferGroup: txn.transfer_group ?? txn.id, sourceCharge: txn.stripe_charge_id })).transferId;
  }
  for (const l of lines) {
    await ctx.store.insert("splits", { gym_id: ctx.gym.id, transaction_id: txn.id, party: l.party, coach_id: l.coachId, amount_cents: l.amountCents, reversed_cents: 0, stripe_transfer_id: l.party === "platform" ? null : transferId, payout_id: null, created_at: txn.created_at });
  }
}
