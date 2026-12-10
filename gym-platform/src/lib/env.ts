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
  /** Optional Twilio API key (SK...) and secret, used instead of the auth token to fetch voicemail audio. */
  twilioApiKeySid: process.env.TWILIO_API_KEY_SID ?? "",
  twilioApiKeySecret: process.env.TWILIO_API_KEY_SECRET ?? "",
  emailProvider: process.env.EMAIL_PROVIDER ?? "console",
  resendKey: process.env.RESEND_API_KEY ?? "",
  emailFrom: process.env.EMAIL_FROM ?? "no-reply@example.com",
  webhookSigningSecret: process.env.WEBHOOK_SIGNING_SECRET ?? "",
  // Mindbody (server only). Blank = not connected. See docs/MINDBODY_SETUP.md.
  mindbodyApiKey: process.env.MINDBODY_API_KEY ?? "",
  mindbodySiteId: process.env.MINDBODY_SITE_ID ?? "",
  mindbodyStaffUsername: process.env.MINDBODY_STAFF_USERNAME ?? "",
  mindbodyStaffPassword: process.env.MINDBODY_STAFF_PASSWORD ?? "",
  mindbodyBaseUrl: process.env.MINDBODY_BASE_URL ?? "https://api.mindbodyonline.com/public/v6",
  // Payment-recovery outreach. Anything but "true" records messages without sending them.
  outreachSendEnabled: process.env.OUTREACH_SEND_ENABLED === "true",
};

/** Mindbody credentials are present (says nothing about whether they work). */
export function mindbodyConfigured(): boolean {
  return Boolean(env.mindbodyApiKey && env.mindbodySiteId && env.mindbodyStaffUsername && env.mindbodyStaffPassword);
}

/**
 * Demo mode: sample data in memory, pick-a-role sign-in, nothing real is sent.
 * A production server is in demo mode ONLY when DEMO_MODE=true is set on
 * purpose. Missing database settings must never quietly turn a real
 * deployment into one where anyone can sign in as the owner, so there the
 * answer is "not demo" and pages fail with a configuration error instead.
 * Local development and tests still fall back to demo with blank keys.
 */
export function isDemoMode(): boolean {
  if (process.env.DEMO_MODE === "true") return true;
  if (process.env.DEMO_MODE === "false") return false;
  if (process.env.NODE_ENV === "production") return false;
  return !env.supabaseUrl || !env.supabaseAnonKey;
}

/**
 * Key for signed links (email unsubscribe, member QR codes). Demo mode falls
 * back to a fixed value so it runs with blank keys; anywhere else a missing
 * WEBHOOK_SIGNING_SECRET is an error, since links signed with a value that's
 * in the source code could be forged.
 */
export function signingSecret(purpose: string): string {
  if (env.webhookSigningSecret) return env.webhookSigningSecret;
  if (isDemoMode()) return `dev-only-${purpose}-secret`;
  throw new Error("WEBHOOK_SIGNING_SECRET is not set on the server, so signed links are turned off.");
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
