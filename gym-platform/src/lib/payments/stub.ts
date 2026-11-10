import type { PaymentsProvider } from "./provider";

const id = (p: string) => `${p}_stub_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;

/**
 * Used when STRIPE_SECRET_KEY is missing. Behaves like Stripe test mode:
 * charges succeed unless the payment method id contains "decline".
 */
export const stubPayments: PaymentsProvider = {
  mode: "stub",
  async onboardingLink({ accountId, returnUrl }) {
    return { accountId: accountId ?? id("acct"), url: `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}stripe=stub_connected` };
  },
  async chargeSavedCard({ paymentMethodId }) {
    if (paymentMethodId?.includes("decline")) return { paymentIntentId: id("pi"), chargeId: null, status: "failed", failureReason: "card_declined: insufficient_funds" };
    return { paymentIntentId: id("pi"), chargeId: id("ch"), status: "succeeded" };
  },
  async createPaymentIntent() {
    const pi = id("pi");
    return { paymentIntentId: pi, chargeId: id("ch"), status: "succeeded", clientSecret: `${pi}_secret_stub` };
  },
  async ensureCustomer({ customerId }) {
    return { customerId: customerId ?? id("cus") };
  },
  async ensurePlanPrice({ priceId }) {
    return { priceId: priceId ?? id("price"), productId: id("prod") };
  },
  async createSubscription({ paymentMethodId, interval }) {
    const days = interval === "year" ? 365 : interval === "week" ? 7 : 30;
    const end = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    if (paymentMethodId?.includes("decline")) return { subscriptionId: id("sub"), status: "failed", invoiceId: id("in"), paymentIntentId: id("pi"), chargeId: null, currentPeriodEnd: end, failureReason: "card_declined: insufficient_funds" };
    if (!paymentMethodId) { const pi = id("pi"); return { subscriptionId: id("sub"), status: "incomplete", invoiceId: id("in"), paymentIntentId: pi, chargeId: null, clientSecret: `${pi}_secret_stub`, currentPeriodEnd: end }; }
    return { subscriptionId: id("sub"), status: "active", invoiceId: id("in"), paymentIntentId: id("pi"), chargeId: id("ch"), currentPeriodEnd: end };
  },
  async cancelSubscription() {},
  async pauseSubscription() {},
  async transferToGym() {
    return { transferId: id("tr") };
  },
  async refund() {
    return { refundId: id("re") };
  },
  async reverseTransfer() {
    return { reversalId: id("trr") };
  },
  async cardUpdateLink({ returnUrl }) {
    return { url: `${returnUrl}?card=stub_updated` };
  },
};
