import { z } from "zod";
import { creditsForRefund, quotePackageRefund } from "@/lib/domain/policy";
import { computeRefundReversal } from "@/lib/domain/refunds";
import type { Refund } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";
import { emitWebhook } from "./webhooks";
import { reconcileLedgerAfterRefund } from "./payouts";

export const refundSchema = z.object({
  transactionId: z.string().uuid(),
  amountCents: z.number().int().positive().optional(),
  reason: z.string().trim().min(3, "Add a short reason").max(300),
  creditsAction: z.enum(["auto", "restore", "remove", "none"]).default("auto"),
  override: z.boolean().default(false),
  /**
   * Money already returned outside the app (refund in the Stripe dashboard, or a
   * lost dispute). Records it and reverses the gym transfer without calling
   * Stripe to refund again. Only the webhook sets this.
   */
  external: z.object({ stripeId: z.string().min(3), kind: z.enum(["dashboard_refund", "dispute_lost"]) }).optional(),
});

/** Policy quote shown before a refund: what the gym's rules allow. */
export async function refundQuote(ctx: Ctx, transactionId: string) {
  const txn = await mustGet(ctx, "transactions", transactionId);
  const refundable = txn.total_cents - txn.refunded_cents;
  const ent = await ctx.store.first("entitlements", { where: { transaction_id: txn.id } });
  if (!ent) return { refundable, policyAmount: refundable, rule: "Full refund (no package attached)", creditsUnused: 0 };
  const mode = ctx.gym.settings.refunds.package_refund_mode;
  const q = quotePackageRefund({ creditsTotal: ent.credits_total, creditsUsed: ent.credits_used, amountPaidCents: ent.amount_paid_cents, refundedCents: txn.refunded_cents }, mode);
  const rule = mode === "unused_prorated" ? "Unused sessions refunded pro-rata" : mode === "full_if_unused" ? "Full refund only if no sessions used" : "Packages are non-refundable";
  return { refundable, policyAmount: q.amountCents, rule, creditsUnused: ent.credits_total - ent.credits_used };
}

/**
 * One-tap refund (full or partial). Reverses coach + gym (+ fee) splits
 * proportionally, adjusts lesson credits, and writes an audit entry.
 * Amounts above the policy quote require `override` (managers only).
 */
export async function refundTransaction(ctx: Ctx, input: z.input<typeof refundSchema>): Promise<Refund> {
  const args = refundSchema.parse(input);
  const txn = await mustGet(ctx, "transactions", args.transactionId);
  if (!["succeeded", "partially_refunded"].includes(txn.status)) throw new AppError("Only successful payments can be refunded.");
  const q = await refundQuote(ctx, txn.id);
  const ext = args.external;
  if (ext) {
    const dup = await ctx.store.first("refunds", { where: { stripe_refund_id: ext.stripeId } });
    if (dup) return dup;
  }
  const amount = ext ? Math.min(args.amountCents ?? q.refundable, q.refundable) : args.amountCents ?? (args.override ? q.refundable : q.policyAmount);
  if (amount <= 0) throw new AppError(`Policy allows no refund here (${q.rule}). Use override to refund anyway.`);
  if (amount > q.refundable) throw new AppError("Refund exceeds what's left on this payment.");
  if (!ext && amount > q.policyAmount && !args.override) throw new AppError(`Policy allows up to $${(q.policyAmount / 100).toFixed(2)} (${q.rule}). Turn on override to refund more.`);
  if (!ext && args.override && !ctx.gym.settings.refunds.allow_staff_override) throw new AppError("Refund overrides are disabled in Settings → Policies.");

  const splits = await ctx.store.list("splits", { where: { transaction_id: txn.id } });
  const reversal = computeRefundReversal({
    splits: splits.map((s) => ({ id: s.id, party: s.party, coachId: s.coach_id, amountCents: s.amount_cents, reversedCents: s.reversed_cents })),
    totalCents: txn.total_cents, refundedCents: txn.refunded_cents, refundCents: amount,
  });

  // Claim the amount before any money moves. If a second click (or a second staff member) got here
  // first, the payment no longer looks the way we read it and this refund stops, so nothing is refunded twice.
  const refunded = txn.refunded_cents + amount;
  const claimed = await ctx.store.updateIf("transactions", txn.id, { refunded_cents: txn.refunded_cents, status: txn.status }, { refunded_cents: refunded, status: refunded >= txn.total_cents ? "refunded" : "partially_refunded" });
  if (!claimed) throw new AppError("This payment was just refunded by someone else. Reload the page to see what's left.", 409);
  let stripeRefund: { refundId: string | null };
  try {
    stripeRefund = ext ? { refundId: ext.stripeId } : txn.stripe_payment_intent_id
      ? await ctx.payments.refund({ paymentIntentId: txn.stripe_payment_intent_id, amountCents: amount, reason: args.reason })
      : { refundId: null };
  } catch (e) {
    // The card refund didn't happen: put the payment back the way it was.
    await ctx.store.updateIf("transactions", txn.id, { refunded_cents: refunded }, { refunded_cents: txn.refunded_cents, status: txn.status });
    throw e;
  }
  // Gym and coach lines share one transfer (to the gym), so reverse per transfer.
  const perTransfer = new Map<string, number>();
  for (const r of reversal) {
    const split = splits.find((s) => s.id === r.splitId)!;
    if (r.reverseCents > 0 && split.stripe_transfer_id) perTransfer.set(split.stripe_transfer_id, (perTransfer.get(split.stripe_transfer_id) ?? 0) + r.reverseCents);
    await ctx.store.update("splits", split.id, { reversed_cents: split.reversed_cents + r.reverseCents });
  }
  for (const [transferId, cents] of perTransfer) await ctx.payments.reverseTransfer({ transferId, amountCents: cents });

  const credits = await adjustCredits(ctx, txn.id, amount, args.creditsAction);
  const ledger = await reconcileLedgerAfterRefund(ctx, txn.id);
  const refund = await ctx.store.insert("refunds", {
    gym_id: ctx.gym.id, transaction_id: txn.id, amount_cents: amount, reason: args.reason, credits_action: credits.action,
    credits_changed: credits.changed, policy_applied: ext ? (ext.kind === "dispute_lost" ? "Dispute lost" : "Refunded in Stripe dashboard") : q.rule, was_override: args.override || !!ext, stripe_refund_id: stripeRefund.refundId,
    created_by: ctx.actor.userId, created_at: ctx.now().toISOString(),
  });
  await audit(ctx, ext ? `refund.${ext.kind}` : args.override ? "refund.override" : "refund.created", "transactions", txn.id, {
    amount_cents: amount, reason: args.reason, policy: q.rule, credits: credits, coach_ledger_clawback_cents: ledger.clawbackCents, reversals: reversal.map((r) => ({ party: r.party, cents: r.reverseCents })),
  });
  await emitWebhook(ctx, "payment.refunded", { transaction_id: txn.id, amount_cents: amount });
  return refund;
}

async function adjustCredits(ctx: Ctx, transactionId: string, amount: number, mode: "auto" | "restore" | "remove" | "none") {
  const ent = await ctx.store.first("entitlements", { where: { transaction_id: transactionId } });
  if (!ent || mode === "none") return { action: "none" as const, changed: 0 };
  const now = ctx.now().toISOString();
  if (mode === "restore") {
    // Refunding a used session's money while giving the credit back (e.g. coach no-show).
    const restore = Math.min(1, ent.credits_used);
    await ctx.store.update("entitlements", ent.id, { credits_used: ent.credits_used - restore, status: "active" });
    await ctx.store.insert("credit_ledger", { gym_id: ctx.gym.id, entitlement_id: ent.id, delta: restore, reason: "refund_restore", ref_id: transactionId, created_at: now });
    return { action: "restore" as const, changed: restore };
  }
  const remove = creditsForRefund({ creditsTotal: ent.credits_total, creditsUsed: ent.credits_used, amountPaidCents: ent.amount_paid_cents }, amount);
  if (remove <= 0) return { action: "none" as const, changed: 0 };
  const newTotal = ent.credits_total - remove;
  await ctx.store.update("entitlements", ent.id, {
    credits_total: Math.max(newTotal, ent.credits_used, 1), amount_paid_cents: Math.max(0, ent.amount_paid_cents - amount),
    status: newTotal <= ent.credits_used ? (ent.credits_used === 0 ? "refunded" : "exhausted") : "active",
  });
  await ctx.store.insert("credit_ledger", { gym_id: ctx.gym.id, entitlement_id: ent.id, delta: -remove, reason: "refund_remove", ref_id: transactionId, created_at: now });
  return { action: "remove" as const, changed: remove };
}
