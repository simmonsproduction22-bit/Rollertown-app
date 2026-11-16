/**
 * Billing issues and payment-recovery outreach: pure rules.
 *
 * Classification is deliberately strict. Only an explicit failed or declined
 * payment record from the source counts as a "failed payment". A positive
 * balance with no such record is an "overdue balance", never a failed payment.
 */
import type { BillingIssueKind, FollowupStatus } from "@/lib/data/types";

export const KIND_LABEL: Record<BillingIssueKind, string> = {
  failed_payment: "Failed payment",
  overdue_balance: "Overdue balance",
  other: "Other account issue",
};

export const FOLLOWUP_LABEL: Record<FollowupStatus, string> = {
  not_contacted: "Not contacted",
  contacted: "Contacted",
  promised_to_pay: "Promised to pay",
  no_response: "No response",
  resolved: "Resolved",
};

/** Facts a billing source reports about one member. Absent facts are null, not guessed. */
export interface BillingFacts {
  /** Explicit failed/declined payments reported by the source. */
  failedPayments: { externalId: string; amountCents: number; occurredOn: string | null; status: string; detail: string | null }[];
  /** Account balance owed (positive = owes money), or null when the source doesn't report it. */
  balanceOwedCents: number | null;
}

export interface ClassifiedIssue { externalKey: string; kind: BillingIssueKind; amountCents: number; occurredOn: string | null; billingStatus: string; detail: string | null }

/**
 * Turn source facts into issues. Every confirmed failed payment is its own
 * issue (dedupe by its id). A balance becomes an "overdue balance" issue only
 * when it isn't already explained by the failed payments listed.
 */
export function classify(memberKey: string, f: BillingFacts): ClassifiedIssue[] {
  const out: ClassifiedIssue[] = f.failedPayments
    .filter((p) => p.amountCents > 0)
    .map((p) => ({ externalKey: `failed:${p.externalId}`, kind: "failed_payment", amountCents: p.amountCents, occurredOn: p.occurredOn, billingStatus: p.status, detail: p.detail }));
  const explained = out.reduce((s, i) => s + i.amountCents, 0);
  if (f.balanceOwedCents !== null && f.balanceOwedCents > explained) {
    out.push({ externalKey: `balance:${memberKey}`, kind: "overdue_balance", amountCents: f.balanceOwedCents - explained, occurredOn: null, billingStatus: "Balance due", detail: explained > 0 ? "Balance beyond the failed payments listed" : null });
  }
  return out;
}

// ---------------------------------------------------------------- templates
export const TEMPLATE_VARS = ["first_name", "gym_name", "amount", "membership", "failed_date", "update_link"] as const;
export type TemplateVar = (typeof TEMPLATE_VARS)[number];

/** Unknown {placeholders} in a template, so staff can fix typos before saving. */
export function unknownVars(body: string): string[] {
  const found = [...body.matchAll(/\{\s*([a-z_]+)\s*\}/gi)].map((m) => m[1].toLowerCase());
  return [...new Set(found.filter((v) => !(TEMPLATE_VARS as readonly string[]).includes(v)))];
}

export function renderTemplate(body: string, vars: Record<TemplateVar, string>): string {
  return body.replace(/\{\s*([a-z_]+)\s*\}/gi, (whole, k: string) => (k.toLowerCase() in vars ? vars[k.toLowerCase() as TemplateVar] : whole));
}

export const DEFAULT_TEMPLATES: { name: string; channel: "sms" | "email"; subject: string | null; body: string }[] = [
  { name: "Failed payment (text)", channel: "sms", subject: null, body: "Hi {first_name}, this is {gym_name}. Your {membership} payment of {amount} on {failed_date} didn't go through. You can update your card here: {update_link}. Reply STOP to opt out." },
  { name: "Failed payment (email)", channel: "email", subject: "{gym_name}: your payment didn't go through", body: "Hi {first_name},\n\nYour {membership} payment of {amount} on {failed_date} didn't go through. You can update your card here: {update_link}\n\nIf you have questions, just reply to this email.\n\n{gym_name}" },
  { name: "Balance reminder (text)", channel: "sms", subject: null, body: "Hi {first_name}, a friendly note from {gym_name}: your account shows {amount} due. Questions? Just reply. Reply STOP to opt out." },
];

// ---------------------------------------------------------------- duplicate protection
/** Hours before the same member can be messaged again on the same channel for the same issue. */
export const RESEND_COOLDOWN_HOURS = 24;

export function cooldownBlocks(lastSentAt: string | null, now: Date, hours = RESEND_COOLDOWN_HOURS): { blocked: boolean; until: Date | null } {
  if (!lastSentAt) return { blocked: false, until: null };
  const until = new Date(Date.parse(lastSentAt) + hours * 3_600_000);
  return { blocked: until > now, until };
}

/** Show enough of a phone/email to recognise it in logs without exposing it in full. */
export function maskContact(v: string | null): string | null {
  if (!v) return null;
  if (v.includes("@")) { const [u, d] = v.split("@"); return `${u.slice(0, 1)}***@${d}`; }
  return v.length > 4 ? `${"*".repeat(Math.max(0, v.length - 4))}${v.slice(-4)}` : "****";
}
