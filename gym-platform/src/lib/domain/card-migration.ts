/**
 * Card-on-file migration: pure rules. Card numbers never touch this app; the old
 * processor sends them straight to Stripe and Stripe sends back a mapping file
 * of old customer ids → new Stripe customer and payment method ids.
 */

export type MigrationSource = "mindbody" | "zen_planner" | "booksy" | "gymdesk" | "other";
export type MigrationStatus = "not_started" | "requested" | "export_in_progress" | "received" | "mapping" | "completed" | "failed";

export const MIGRATION_STEPS: readonly MigrationStatus[] = ["not_started", "requested", "export_in_progress", "received", "mapping", "completed"];

export const STATUS_LABEL: Record<MigrationStatus, string> = {
  not_started: "Not started", requested: "Requested", export_in_progress: "Export in progress", received: "Received by Stripe",
  mapping: "Matching cards", completed: "Completed", failed: "Failed",
};

/** Who to ask, and what they usually call the processor. Honest guidance, not guarantees. */
export const SOURCES: Record<MigrationSource, { label: string; processor: string; contact: string; typicalDays: string }> = {
  mindbody: { label: "Mindbody", processor: "Mindbody Payments", contact: "Mindbody support (open a case asking for a \"card data export to Stripe\")", typicalDays: "2 to 6 weeks" },
  zen_planner: { label: "Zen Planner", processor: "Zen Planner Payments", contact: "Zen Planner support (ask for a \"secure card data transfer\")", typicalDays: "2 to 6 weeks" },
  booksy: { label: "Booksy", processor: "Booksy Card Payments", contact: "Booksy support (ask for a \"PCI card data export\")", typicalDays: "2 to 8 weeks" },
  gymdesk: { label: "Gymdesk", processor: "Gymdesk's payment processor (usually Stripe)", contact: "Gymdesk support (ask which processor holds your cards)", typicalDays: "1 to 4 weeks" },
  other: { label: "Other", processor: "your current card processor", contact: "your current software's support team, or the card processor directly", typicalDays: "2 to 8 weeks" },
};

/** Forward-only steps, plus failed from anywhere and a restart from failed. Re-running matching keeps you in mapping. */
export function canMoveTo(from: MigrationStatus, to: MigrationStatus): boolean {
  if (from === to) return to === "mapping";
  if (to === "failed") return from !== "completed";
  if (from === "failed") return to === "requested";
  if (from === "completed") return false;
  return MIGRATION_STEPS.indexOf(to) > MIGRATION_STEPS.indexOf(from);
}

export interface LetterInput {
  gymName: string;
  gymEmail: string | null;
  gymPhone: string | null;
  source: MigrationSource;
  processor: string | null;
  stripeAccountId: string | null;
  cardsExpected: number | null;
  date: string;
}

/** The request the owner sends to their old software/processor. Plain text, copy or download. */
export function requestLetter(a: LetterInput): string {
  const src = SOURCES[a.source];
  const processor = a.processor?.trim() || src.processor;
  return [
    `Subject: Request to transfer stored card data to Stripe for ${a.gymName}`,
    "",
    `Date: ${a.date}`,
    `To: ${src.contact}`,
    "",
    "Hello,",
    "",
    `We are ${a.gymName} and we are moving our billing to a new platform that uses Stripe. We are asking you to transfer our members' stored card data (card numbers, expiry dates, cardholder names and billing addresses) directly to Stripe through Stripe's secure data migration process.`,
    "",
    "Please:",
    `1. Export the stored cards for our account${a.cardsExpected ? ` (about ${a.cardsExpected} cards)` : ""} from ${processor}.`,
    "2. Send the encrypted file directly to Stripe's data migrations team (they will give you a PGP key and a secure upload location). Please do not send card numbers to us.",
    `3. Include each customer's ID from your system and their email address, so we can match cards to our members.`,
    `4. Our Stripe account ID is: ${a.stripeAccountId ?? "[add your Stripe account ID: Stripe Dashboard → Settings → Account details]"}`,
    "",
    "We understand this is a standard PCI DSS compliant transfer between processors. Please confirm when the export has been sent and roughly how many cards were included.",
    "",
    "Thank you,",
    a.gymName,
    ...(a.gymEmail ? [a.gymEmail] : []),
    ...(a.gymPhone ? [a.gymPhone] : []),
  ].join("\n");
}

/** The honest list of manual steps for the owner. */
export function migrationInstructions(source: MigrationSource): string[] {
  const src = SOURCES[source];
  return [
    "Finish Stripe setup in Settings first, so you have a Stripe account ID to give your old processor.",
    `Send the request letter to ${src.contact}. This step is manual: we can't contact them for you.`,
    "Email Stripe's data migrations team from your Stripe Dashboard (Support → \"Import card data\") so they expect the file and send the PGP key to your old processor.",
    `Wait for the export. ${src.label} transfers usually take ${src.typicalDays}. Mark each step here as it happens so your team can see where things stand.`,
    "When Stripe finishes, they email you a mapping file (old customer ID → new Stripe customer and card IDs). Upload it here. It has no card numbers in it.",
    "We match each row to a member by email, then by the old customer ID you imported. Fix any unmatched rows by updating the member's email and re-running matching.",
    "Keep billing in your old system until the matching is complete, then turn it off there so nobody is charged twice.",
  ];
}

// ---------------------------------------------------------------- mapping file
const ALIASES: Record<"source_customer_id" | "stripe_customer_id" | "stripe_payment_method_id" | "email", string[]> = {
  source_customer_id: ["source_customer_id", "old_customer_id", "customer_id_old", "old_id", "client_id", "clientid", "source_id", "legacy_id", "customer_id"],
  stripe_customer_id: ["stripe_customer_id", "new_customer_id", "customer_id_new", "stripe_customer"],
  stripe_payment_method_id: ["stripe_payment_method_id", "payment_method_id", "new_payment_method_id", "card_id_new", "new_card_id", "stripe_card_id", "source_id_new"],
  email: ["email", "email_address", "customer_email", "e-mail"],
};

const norm = (h: string) => h.trim().toLowerCase().replace(/[\s.]+/g, "_");
const PAN_HEADER = /(^|_)(card_?(number|num|no)|pan|cc_?(number|num)|ccnum|cvv|cvc|cvv2|security_code)($|_)/;

/** Luhn check for 13–19 digit strings (spaces/dashes allowed). */
export function looksLikePan(v: string): boolean {
  const d = v.replace(/[\s-]/g, "");
  if (!/^\d{13,19}$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

/** True when a CSV looks like it holds card numbers or security codes (by header or by Luhn-valid values). */
export function containsCardData(headers: readonly string[], raw: readonly Record<string, string>[]): boolean {
  return headers.some((h) => PAN_HEADER.test(norm(h))) || raw.some((r) => Object.values(r).some((v) => typeof v === "string" && looksLikePan(v)));
}

export interface MappingRow { row: number; source_customer_id: string; stripe_customer_id: string | null; stripe_payment_method_id: string | null; email: string | null }
export interface MappingResult { rows: MappingRow[]; errors: { row: number; message: string }[]; containsCardData: boolean }

/**
 * Validate a Stripe mapping file. Refuses the whole file if it appears to hold
 * card numbers, so they are never stored. Needs an old-customer-id column and
 * at least a Stripe customer or payment method id per row.
 */
export function parseMappingFile(headers: readonly string[], raw: readonly Record<string, string>[]): MappingResult {
  if (headers.some((h) => PAN_HEADER.test(norm(h))) || raw.some((r) => Object.values(r).some((v) => typeof v === "string" && looksLikePan(v)))) {
    return { rows: [], errors: [{ row: 0, message: "This file looks like it contains card numbers. Don't upload card numbers here. Your old processor sends them to Stripe directly; upload only the mapping file Stripe sends back." }], containsCardData: true };
  }
  const col = (k: keyof typeof ALIASES) => headers.find((h) => ALIASES[k].includes(norm(h)));
  const cols = { source_customer_id: col("source_customer_id"), stripe_customer_id: col("stripe_customer_id"), stripe_payment_method_id: col("stripe_payment_method_id"), email: col("email") };
  if (!cols.source_customer_id) return { rows: [], errors: [{ row: 0, message: `Missing the old customer ID column. Expected one of: ${ALIASES.source_customer_id.join(", ")}.` }], containsCardData: false };
  if (!cols.stripe_customer_id && !cols.stripe_payment_method_id) return { rows: [], errors: [{ row: 0, message: "Missing the new Stripe ID columns (stripe_customer_id and/or stripe_payment_method_id)." }], containsCardData: false };

  const rows: MappingRow[] = [];
  const errors: MappingResult["errors"] = [];
  const seen = new Set<string>();
  raw.forEach((r, i) => {
    const row = i + 2; // header is row 1
    const get = (c: string | undefined) => (c ? (r[c] ?? "").trim() : "") || null;
    const src = get(cols.source_customer_id);
    const cus = get(cols.stripe_customer_id);
    const pm = get(cols.stripe_payment_method_id);
    const email = get(cols.email)?.toLowerCase() ?? null;
    if (!src) return void errors.push({ row, message: "Missing old customer ID." });
    if (seen.has(src)) return void errors.push({ row, message: `Duplicate old customer ID ${src}.` });
    if (cus && !/^cus_[A-Za-z0-9]+$/.test(cus)) return void errors.push({ row, message: `"${cus}" isn't a Stripe customer ID (cus_…).` });
    if (pm && !/^(pm|card|src)_[A-Za-z0-9]+$/.test(pm)) return void errors.push({ row, message: `"${pm}" isn't a Stripe payment method ID (pm_… or card_…).` });
    if (!cus && !pm) return void errors.push({ row, message: "No Stripe customer or payment method ID." });
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return void errors.push({ row, message: `"${email}" isn't a valid email.` });
    seen.add(src);
    rows.push({ row, source_customer_id: src.slice(0, 120), stripe_customer_id: cus, stripe_payment_method_id: pm, email });
  });
  return { rows, errors, containsCardData: false };
}
