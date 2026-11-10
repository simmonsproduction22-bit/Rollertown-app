import "server-only";

/** Centralized, validated env access. Secrets are read server-side only. */
export const env = {
  appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000",
  supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
  supabaseAnonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "",
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  stripeSecretKey: process.env.STRIPE_SECRET_KEY ?? "",
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET ?? "",
  stripePublishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "",
  platformFeeBps: Number.parseInt(process.env.PLATFORM_FEE_BPS ?? "300", 10),
  smsProvider: process.env.SMS_PROVIDER ?? "console",
  twilioSid: process.env.TWILIO_ACCOUNT_SID ?? "",
  twilioToken: process.env.TWILIO_AUTH_TOKEN ?? "",
  twilioFrom: process.env.TWILIO_FROM_NUMBER ?? "",
  emailProvider: process.env.EMAIL_PROVIDER ?? "console",
  resendKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "no-reply@example.com",
  webhookSigningSecret: process.env.WEBHOOK_SIGNING_SECRET ?? "",
};

export function isDemoMode(): boolean {
  if (process.env.DEMO_MODE === "true") return true;
  if (process.env.DEMO_MODE === "false") return false;
  return !env.supabaseUrl || !env.supabaseAnonKey;
}

/**
 * Stripe is used only with TEST MODE keys (sk_test_ / rk_test_). A live key is
 * refused outright (not silently stubbed, which would fake real charges).
 * Going live is a deliberate code change: see docs/STRIPE_RUNBOOK.md.
 */
export function stripeKeyMode(key: string = env.stripeSecretKey): "none" | "test" | "live" | "invalid" {
  if (!key) return "none";
  if (/^(sk|rk)_test_/.test(key)) return "test";
  if (/^(sk|rk)_live_/.test(key)) return "live";
  return "invalid";
}

export function stripeEnabled(): boolean {
  const mode = stripeKeyMode();
  if (mode === "live") throw new Error("Live Stripe keys are disabled in this build. Use sk_test_ keys (see docs/STRIPE_RUNBOOK.md).");
  if (mode === "invalid") throw new Error("STRIPE_SECRET_KEY isn't a Stripe secret key (expected sk_test_...).");
  return mode === "test";
}

/** Publishable key for the Payment Element, only when it's a test key and the secret key is set. */
export function stripePublishableKey(): string | null {
  return stripeEnabled() && env.stripePublishableKey.startsWith("pk_test_") ? env.stripePublishableKey : null;
}
