import { allocate, assertCents } from "./money";
import { computeSplits } from "./splits";

/**
 * Gym-managed coach payouts: pure rules.
 *
 * The gym receives all card money (minus the platform fee). A coach earns
 * their split only when a private lesson is marked done; the gym then pays
 * coaches on a weekly or biweekly schedule and records it.
 */
export type PayoutSchedule = "weekly" | "biweekly";

/** Periods start on Mondays. Biweekly periods are anchored to Mon 2024-01-01. */
const ANCHOR_UTC = Date.UTC(2024, 0, 1);
const DAY = 86_400_000;

function toDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The payout period (inclusive local dates) that contains `localDate` (YYYY-MM-DD). */
export function payoutPeriodFor(localDate: string, schedule: PayoutSchedule): { start: string; end: string } {
  const ms = Date.parse(`${localDate}T00:00:00Z`);
  if (Number.isNaN(ms)) throw new Error(`Bad date ${localDate}`);
  const len = schedule === "biweekly" ? 14 : 7;
  const days = Math.floor((ms - ANCHOR_UTC) / DAY);
  const startDays = Math.floor(days / len) * len;
  const start = ANCHOR_UTC + startDays * DAY;
  return { start: toDate(start), end: toDate(start + (len - 1) * DAY) };
}

/** The period just before the one containing `localDate`. */
export function previousPeriod(localDate: string, schedule: PayoutSchedule): { start: string; end: string } {
  const cur = payoutPeriodFor(localDate, schedule);
  return payoutPeriodFor(toDate(Date.parse(`${cur.start}T00:00:00Z`) - DAY), schedule);
}

/**
 * One lesson's slice of a package's coach pool. The pool is split evenly over
 * the package's original credits with largest-remainder rounding, so after
 * every credit is used the slices add up to the pool exactly.
 */
export function packageLessonShare(poolCents: number, originalCredits: number, lessonIndex: number): number {
  assertCents(poolCents, "poolCents");
  if (originalCredits <= 0 || lessonIndex < 0 || lessonIndex >= originalCredits) return 0;
  return allocate(poolCents, Array.from({ length: originalCredits }, () => 1))[lessonIndex];
}

/**
 * Coach share of one session paid from a gym-wide package (no coach split was
 * recorded at sale time): the session's slice of what was paid, split like a
 * card sale with this coach's terms.
 */
export function sessionShareFromPrice(a: { paidCents: number; originalCredits: number; lessonIndex: number; platformFeeBps: number; coachId: string; coachSplitBps: number }): number {
  const price = packageLessonShare(a.paidCents, a.originalCredits, a.lessonIndex);
  if (price === 0) return 0;
  return computeSplits({ totalCents: price, platformFeeBps: a.platformFeeBps, coachId: a.coachId, coachSplitBps: a.coachSplitBps })[1].amountCents;
}

/**
 * What a coach accrues for one participant of a completed lesson:
 * share − per-session rent, never below 0 and never more than what's left of
 * the payment's coach pool (net of refunds) after earlier accruals.
 */
export function lessonAccrual(a: { shareCents: number; rentCents?: number; remainingPoolCents?: number | null }): number {
  const afterRent = Math.max(0, a.shareCents - (a.rentCents ?? 0));
  if (a.remainingPoolCents == null) return afterRent;
  return Math.max(0, Math.min(afterRent, a.remainingPoolCents));
}

/**
 * After a refund, how much of what was already accrued against a payment must
 * come back. Returns 0 when the coach pool still covers the accruals.
 */
export function refundClawback(a: { accruedCents: number; poolNetCents: number }): number {
  return Math.max(0, a.accruedCents - Math.max(0, a.poolNetCents));
}

/** CSV with RFC 4180 quoting. Cells that start with = + - @ are prefixed with ' so spreadsheets don't run them. */
export function toCsv(rows: readonly (readonly (string | number | null | undefined)[])[]): string {
  const cell = (v: string | number | null | undefined) => {
    if (v == null) return "";
    let s = String(v);
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function centsToDecimal(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}
