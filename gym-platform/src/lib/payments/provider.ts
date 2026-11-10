/**
 * Payments abstraction over Stripe Connect.
 *
 * Money flow ("separate charges and transfers"):
 *   1. Charge the client on the PLATFORM account (transfer_group = txn id).
 *   2. Transfer everything except the platform fee to the GYM's connected
 *      account (source_transaction = charge). That includes the coach's
 *      split: coaches have no Stripe accounts. The gym pays coaches itself
 *      from the payout ledger (src/lib/services/payouts.ts).
 *   3. The platform keeps only the transparent platform fee.
 * Refunds: refund the charge, then reverse the gym transfer proportionally.
 */
export interface ChargeResult {
  readonly paymentIntentId: string;
  readonly chargeId: string | null;
  readonly status: "succeeded" | "failed" | "requires_action";
  readonly clientSecret?: string;
  readonly failureReason?: string;
}

export interface PaymentsProvider {
  readonly mode: "stripe" | "stub";
  onboardingLink(args: { accountId: string | null; email: string | null; returnUrl: string; refreshUrl: string }): Promise<{ accountId: string; url: string }>;
  chargeSavedCard(args: { customerId: string | null; paymentMethodId: string | null; amountCents: number; currency: string; description: string; transferGroup: string; metadata: Record<string, string> }): Promise<ChargeResult>;
  createPaymentIntent(args: { amountCents: number; currency: string; email: string; description: string; transferGroup: string; metadata: Record<string, string>; customerId?: string | null }): Promise<ChargeResult>;
  /** Create the Stripe customer if the member doesn't have one yet. */
  ensureCustomer(args: { customerId: string | null; email: string | null; name: string; metadata: Record<string, string> }): Promise<{ customerId: string }>;
  /** Reuse the plan's Stripe price if it still matches, else create product + price. */
  ensurePlanPrice(args: { priceId: string | null; name: string; amountCents: number; currency: string; interval: "week" | "month" | "year"; metadata: Record<string, string> }): Promise<{ priceId: string; productId: string }>;
  /**
   * Stripe Billing subscription for a membership. With a saved card it charges
   * the first invoice now; without one it returns a clientSecret for the
   * Payment Element. A one-time signup fee goes on the first invoice.
   */
  createSubscription(args: SubscriptionArgs): Promise<SubscriptionResult>;
  cancelSubscription(args: { subscriptionId: string; atPeriodEnd: boolean }): Promise<void>;
  /** Pause collection during a membership hold. */
  pauseSubscription(args: { subscriptionId: string; resumesAt: string }): Promise<void>;
  /** The only transfer the app makes: to the gym's own connected account. */
  transferToGym(args: { amountCents: number; currency: string; gymAccountId: string; transferGroup: string; sourceCharge: string | null }): Promise<{ transferId: string }>;
  refund(args: { paymentIntentId: string; amountCents: number; reason: string }): Promise<{ refundId: string }>;
  reverseTransfer(args: { transferId: string; amountCents: number }): Promise<{ reversalId: string }>;
  cardUpdateLink(args: { customerId: string | null; returnUrl: string }): Promise<{ url: string }>;
}

export interface SubscriptionArgs {
  customerId: string;
  priceId: string | null;
  productId: string;
  /** Recurring amount per period (used when it differs from the plan price, e.g. sibling discount). */
  amountCents: number;
  interval: "week" | "month" | "year";
  currency: string;
  paymentMethodId: string | null;
  signupFeeCents: number;
  metadata: Record<string, string>;
}

export interface SubscriptionResult {
  readonly subscriptionId: string;
  readonly status: "active" | "incomplete" | "past_due" | "failed";
  readonly invoiceId: string | null;
  readonly paymentIntentId: string | null;
  readonly chargeId: string | null;
  readonly clientSecret?: string;
  /** YYYY-MM-DD */
  readonly currentPeriodEnd: string;
  readonly failureReason?: string;
}
