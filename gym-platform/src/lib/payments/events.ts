/**
 * Stripe webhook events, normalized to just what reconciliation needs. The
 * Stripe adapter (stripe.ts) builds these from verified Stripe.Event objects,
 * so the reconciliation logic can be tested without the Stripe SDK.
 */
type Meta = Record<string, string>;

export type SyncEvent = { id: string } & (
  | { type: "account.updated"; accountId: string; chargesEnabled: boolean; payoutsEnabled: boolean }
  | { type: "payment_intent.succeeded"; paymentIntentId: string; chargeId: string | null; customerId: string | null; paymentMethodId: string | null; amountCents: number; metadata: Meta }
  | { type: "payment_intent.payment_failed"; paymentIntentId: string; message: string; metadata: Meta }
  | { type: "invoice.paid"; invoiceId: string; subscriptionId: string; billingReason: string; amountCents: number; periodEnd: string; paymentIntentId: string | null; chargeId: string | null; paymentMethodId: string | null; customerId: string | null; metadata: Meta }
  | { type: "invoice.payment_failed"; invoiceId: string; subscriptionId: string; amountCents: number; attemptCount: number; nextAttemptAt: string | null; message: string; metadata: Meta }
  | { type: "subscription.updated"; subscriptionId: string; status: string; cancelAtPeriodEnd: boolean; periodEnd: string | null }
  | { type: "subscription.deleted"; subscriptionId: string; endedOn: string }
  | { type: "charge.refunded"; chargeId: string; paymentIntentId: string | null; refunds: { id: string; amountCents: number; fromApp: boolean }[] }
  | { type: "dispute.created" | "dispute.updated" | "dispute.closed"; disputeId: string; chargeId: string; paymentIntentId: string | null; amountCents: number; status: string }
  | { type: "payment_method.updated"; paymentMethodId: string; brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; fromUpdater: boolean }
  | { type: "ignored"; stripeType: string }
);

export type SyncEventType = SyncEvent["type"];
