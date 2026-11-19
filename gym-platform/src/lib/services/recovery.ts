/**
 * Payment recovery: what staff do once a member pays (or the gym lets it go).
 *
 * - recordPayment: money collected against an issue (all or part), and how.
 *   Paying all of it resolves the issue. For this app's own failed card
 *   charges it also stops the automatic retries, so the member isn't charged
 *   twice. A Stripe subscription invoice can't be settled here: Stripe keeps
 *   retrying it, so staff mark it paid in Stripe and sync resolves it.
 * - reversePayment: a payment recorded by mistake is reversed by a new row;
 *   nothing is edited or deleted.
 * - waiveIssue: close without payment, with a reason.
 * - addManualIssue: for gyms whose billing system isn't connected.
 * - recoverySummary: what was recovered, for the Failed tab.
 * - recoveryCsv: every payment staff recorded in a date range, for the books.
 */
import type { BillingIssue, BillingIssueKind, BillingSourceName, BillingRecovery, RecoveryVia } from "@/lib/data/types";
import { centsToDecimal, toCsv } from "@/lib/domain/payouts";
import { money } from "@/lib/format";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";
import { gymLocalDate } from "./payouts";

export const VIA_LABEL: Record<RecoveryVia, string> = {
  card_on_file: "Card on file",
  card_at_desk: "Card at the desk",
  cash: "Cash",
  check: "Check",
  paid_at_source: "Paid in their billing system",
  other: "Other",
};
const VIAS = Object.keys(VIA_LABEL) as RecoveryVia[];

/** Net amount recorded against an issue (payments minus reversals). */
export async function recoveredFor(ctx: Ctx, issueId: string): Promise<{ rows: BillingRecovery[]; netCents: number }> {
  const rows = await ctx.store.list("billing_recoveries", { where: { gym_id: ctx.gym.id, issue_id: issueId }, order: { column: "created_at", ascending: false } });
  return { rows, netCents: rows.reduce((a, r) => a + r.amount_cents, 0) };
}

/** Why staff can't record a payment here, or null. */
export async function recordBlockedReason(ctx: Ctx, issue: BillingIssue): Promise<string | null> {
  if (issue.status !== "open") return "This issue is already resolved.";
  if (issue.source === "internal" && issue.transaction_id) {
    const t = await ctx.store.get("transactions", issue.transaction_id);
    if (t?.stripe_invoice_id && t.status === "failed") return "This is a Stripe subscription invoice, and Stripe keeps retrying it. Mark the invoice paid in your Stripe dashboard instead; this issue then resolves on its own.";
  }
  return null;
}

export async function recordPayment(ctx: Ctx, input: { issueId: string; amountCents: number; via: string; note?: string | null }): Promise<{ issue: BillingIssue; recovery: BillingRecovery; resolved: boolean }> {
  const issue = await mustGet(ctx, "billing_issues", input.issueId);
  const blocked = await recordBlockedReason(ctx, issue);
  if (blocked) throw new AppError(blocked, 409, "CANT_RECORD");
  const amount = Math.round(input.amountCents);
  if (!Number.isFinite(amount) || amount <= 0) throw new AppError("Enter the amount they paid.", 400, "BAD_AMOUNT");
  if (amount > issue.amount_cents) throw new AppError(`That's more than they owe (${money(issue.amount_cents)}).`, 400, "TOO_MUCH");
  if (!VIAS.includes(input.via as RecoveryVia)) throw new AppError("Pick how they paid.", 400, "BAD_VIA");
  // The automatic retry would charge the card for the whole amount again, so a charge from this app is settled in full or not at all.
  if (issue.source === "internal" && issue.transaction_id && amount !== issue.amount_cents) throw new AppError(`This card charge is retried for the full amount, so record the full ${money(issue.amount_cents)}, or "Retry now" to charge the card.`, 400, "FULL_ONLY");
  const now = ctx.now().toISOString();
  const recovery = await ctx.store.insert("billing_recoveries", {
    gym_id: ctx.gym.id, issue_id: issue.id, member_id: issue.member_id, amount_cents: amount, via: input.via as RecoveryVia, reverses_id: null,
    note: input.note?.trim().slice(0, 500) || null, recorded_by: ctx.actor.userId, recorded_by_label: ctx.actor.label, created_at: now,
  });
  const full = amount === issue.amount_cents;
  const updated = await ctx.store.update("billing_issues", issue.id, full
    ? { status: "resolved", resolved_at: now, resolved_reason: "paid", resolved_by: ctx.actor.userId, resolved_by_label: ctx.actor.label, followup_status: "resolved", promised_on: null }
    : { amount_cents: issue.amount_cents - amount });
  // This app's own failed charge, paid another way: no more automatic card retries.
  if (full && issue.source === "internal" && issue.transaction_id) {
    const t = await ctx.store.get("transactions", issue.transaction_id);
    if (t && t.status === "failed") {
      await ctx.store.update("transactions", t.id, { next_retry_at: null });
      if (t.membership_id) {
        const ms = await ctx.store.get("memberships", t.membership_id);
        if (ms?.status === "past_due") await ctx.store.update("memberships", ms.id, { status: "active", failed_payment_count: 0 });
      }
      const m = await ctx.store.get("members", issue.member_id);
      if (m?.status === "past_due") await ctx.store.update("members", m.id, { status: "active" });
    }
  }
  await audit(ctx, "billing.payment_recorded", "billing_issues", issue.id, { amount_cents: amount, via: input.via, resolved: full });
  return { issue: updated, recovery, resolved: full };
}

/** Undo a payment recorded by mistake: a reversing row, and the issue opens again with the amount owed restored. */
export async function reversePayment(ctx: Ctx, input: { recoveryId: string; reason: string }): Promise<BillingIssue> {
  const r = await mustGet(ctx, "billing_recoveries", input.recoveryId);
  const reason = input.reason.trim().slice(0, 300);
  if (!reason) throw new AppError("Say why it's being reversed.", 400, "NO_REASON");
  if (r.amount_cents < 0) throw new AppError("That's already a reversal.", 400, "BAD_REQUEST");
  const all = await ctx.store.list("billing_recoveries", { where: { gym_id: ctx.gym.id, issue_id: r.issue_id } });
  const reversed = new Set(all.map((x) => x.reverses_id).filter(Boolean));
  if (reversed.has(r.id)) throw new AppError("That payment was already reversed.", 409, "ALREADY_REVERSED");
  const issue = await mustGet(ctx, "billing_issues", r.issue_id);
  // Open: a part payment lowered what's owed, so put it back. Resolved by staff
  // recording payment: it opens again. If the reversed row was the payment
  // that settled it, they owe what was left then; if it was an earlier part
  // payment, they owe that part.
  let patch: Partial<BillingIssue>;
  if (issue.status === "open") patch = { amount_cents: issue.amount_cents + r.amount_cents };
  else if (issue.resolved_reason === "paid" && issue.resolved_by) {
    const live = all.filter((x) => x.amount_cents > 0 && !reversed.has(x.id)).sort((x, y) => y.created_at.localeCompare(x.created_at));
    const settling = live[0]?.id === r.id;
    patch = { status: "open", resolved_at: null, resolved_reason: null, resolved_by: null, resolved_by_label: null, followup_status: "contacted", ...(settling ? {} : { amount_cents: r.amount_cents }) };
  } else throw new AppError("This issue was closed another way, so the payment can't be reversed here.", 409, "BAD_STATE");
  await ctx.store.insert("billing_recoveries", {
    gym_id: ctx.gym.id, issue_id: issue.id, member_id: issue.member_id, amount_cents: -r.amount_cents, via: r.via, reverses_id: r.id,
    note: `Reversed: ${reason}`, recorded_by: ctx.actor.userId, recorded_by_label: ctx.actor.label, created_at: ctx.now().toISOString(),
  });
  const updated = await ctx.store.update("billing_issues", issue.id, patch);
  await audit(ctx, "billing.payment_reversed", "billing_issues", issue.id, { amount_cents: r.amount_cents, reason });
  return updated;
}

/** Close without payment (the gym let it go, membership cancelled, duplicate...). */
export async function waiveIssue(ctx: Ctx, input: { issueId: string; reason: string }): Promise<BillingIssue> {
  const issue = await mustGet(ctx, "billing_issues", input.issueId);
  if (issue.status !== "open") throw new AppError("This issue is already resolved.", 409, "RESOLVED");
  const reason = input.reason.trim().slice(0, 300);
  if (!reason) throw new AppError("Say why it's being closed without payment.", 400, "NO_REASON");
  const now = ctx.now().toISOString();
  const notes = [issue.staff_notes, `Closed without payment by ${ctx.actor.label}: ${reason}`].filter(Boolean).join("\n").slice(0, 4000);
  const updated = await ctx.store.update("billing_issues", issue.id, { status: "resolved", resolved_at: now, resolved_reason: "waived", resolved_by: ctx.actor.userId, resolved_by_label: ctx.actor.label, followup_status: "resolved", staff_notes: notes, promised_on: null });
  if (issue.source === "internal" && issue.transaction_id) await ctx.store.update("transactions", issue.transaction_id, { next_retry_at: null });
  await audit(ctx, "billing.waived", "billing_issues", issue.id, { reason });
  return updated;
}

/** Staff add a billing issue themselves (their billing system isn't connected). */
export async function addManualIssue(ctx: Ctx, input: { memberId: string; kind: string; amountCents: number; occurredOn?: string | null; membershipName?: string | null; detail?: string | null }): Promise<BillingIssue> {
  const member = await mustGet(ctx, "members", input.memberId);
  const kind = (["failed_payment", "overdue_balance"] as const).find((k) => k === input.kind);
  if (!kind) throw new AppError("Pick failed payment or overdue balance.", 400, "BAD_KIND");
  const amount = Math.round(input.amountCents);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_00) throw new AppError("Enter the amount owed.", 400, "BAD_AMOUNT");
  const on = input.occurredOn?.trim() || null;
  if (on && (!/^\d{4}-\d{2}-\d{2}$/.test(on) || on > ctx.now().toISOString().slice(0, 10))) throw new AppError("Pick a date that isn't in the future.", 400, "BAD_DATE");
  const now = ctx.now().toISOString();
  const issue = await ctx.store.insert("billing_issues", {
    gym_id: ctx.gym.id, member_id: member.id, source: "manual", external_key: `manual:${crypto.randomUUID()}`, kind: kind as BillingIssueKind,
    transaction_id: null, amount_cents: amount, membership_name: input.membershipName?.trim().slice(0, 120) || null, occurred_on: on,
    billing_status: kind === "failed_payment" ? "Declined (entered by staff)" : "Balance due (entered by staff)", detail: input.detail?.trim().slice(0, 500) || null,
    status: "open", resolved_at: null, resolved_reason: null, followup_status: "not_contacted", last_contact_at: null, staff_notes: null,
    first_seen_at: now, last_seen_at: now, created_at: now,
  });
  await audit(ctx, "billing.manual_issue", "billing_issues", issue.id, { amount_cents: amount, kind });
  return issue;
}

export interface RecoverySummary {
  days: number;
  openCents: number; openCount: number;
  recoveredCents: number; recoveredCount: number;
  byVia: { via: RecoveryVia | "card_retry"; label: string; cents: number }[];
  /** Resolved because their billing system no longer shows the debt (likely paid there). */
  clearedAtSourceCents: number; clearedAtSourceCount: number;
  waivedCents: number; waivedCount: number;
  promisesDue: number;
}

/** Recovered money in the last `days`, from recorded payments (net of reversals) and issues cleared at the source. */
export async function recoverySummary(ctx: Ctx, days = 30): Promise<RecoverySummary> {
  const since = new Date(ctx.now().getTime() - days * 86_400_000).toISOString();
  const [open, rows, resolved] = await Promise.all([
    ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, status: "open" } }),
    ctx.store.list("billing_recoveries", { where: { gym_id: ctx.gym.id, created_at: { gte: since } } }),
    ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, status: "resolved", resolved_at: { gte: since } } }),
  ]);
  const byVia = new Map<RecoveryVia, number>();
  for (const r of rows) byVia.set(r.via, (byVia.get(r.via) ?? 0) + r.amount_cents);
  // The card charge went through on a retry or the member paid online: recovered, no staff needed.
  const autoPaid = resolved.filter((i) => i.resolved_reason === "paid" && !i.resolved_by);
  const autoCents = autoPaid.reduce((a, i) => a + i.amount_cents, 0);
  // No longer owed in Mindbody / Zen Planner: probably paid there, but the app can't be sure.
  const cleared = resolved.filter((i) => i.resolved_reason === "cleared_at_source");
  const waived = resolved.filter((i) => i.resolved_reason === "waived");
  const today = ctx.now().toISOString().slice(0, 10);
  const recoveredIssues = new Set(rows.filter((r) => r.amount_cents > 0 && !rows.some((x) => x.reverses_id === r.id)).map((r) => r.issue_id));
  return {
    days,
    openCents: open.reduce((a, i) => a + i.amount_cents, 0), openCount: open.length,
    recoveredCents: rows.reduce((a, r) => a + r.amount_cents, 0) + autoCents, recoveredCount: recoveredIssues.size + autoPaid.length,
    byVia: [
      ...[...byVia.entries()].filter(([, c]) => c > 0).map(([via, cents]) => ({ via, label: VIA_LABEL[via], cents })),
      ...(autoCents ? [{ via: "card_retry" as const, label: "Card retry / paid online", cents: autoCents }] : []),
    ].sort((a, b) => b.cents - a.cents),
    clearedAtSourceCents: cleared.reduce((a, i) => a + i.amount_cents, 0), clearedAtSourceCount: cleared.length,
    waivedCents: waived.reduce((a, i) => a + i.amount_cents, 0), waivedCount: waived.length,
    promisesDue: open.filter((i) => i.followup_status === "promised_to_pay" && i.promised_on && i.promised_on <= today).length,
  };
}

const KIND_LABEL: Record<BillingIssueKind, string> = { failed_payment: "Failed payment", overdue_balance: "Overdue balance", other: "Other" };
const SOURCE_LABEL: Record<BillingSourceName, string> = { internal: "This app", mindbody: "Mindbody", zenplanner: "Zen Planner", manual: "Entered by staff" };
const CSV_HEAD = ["date", "member", "amount", "type", "how_paid", "owed_for", "membership", "billing_system", "note", "recorded_by", "recovery_id", "reverses_id"];
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Every payment staff recorded between two gym-local dates (inclusive), with
 * reversals as negative rows, so the total matches what was really collected.
 * Card retries that went through on their own are not here: they are already
 * in the processor's payout reports.
 */
export async function recoveryCsv(ctx: Ctx, range: { from: string; to: string }): Promise<{ fileName: string; csv: string; rowCount: number; totalCents: number }> {
  if (!ISO_DAY.test(range.from) || !ISO_DAY.test(range.to)) throw new AppError("Pick a start and end date.");
  if (range.from > range.to) throw new AppError("The start date is after the end date.");
  // Widen by a day each side in UTC, then filter on the gym-local date.
  const pad = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * 86_400_000).toISOString();
  const rows = await ctx.store.list("billing_recoveries", { where: { gym_id: ctx.gym.id, created_at: { gte: pad(range.from, -1) } }, order: { column: "created_at", ascending: true } });
  const inRange = rows.filter((r) => r.created_at < pad(range.to, 2)).map((r) => ({ r, day: gymLocalDate(ctx, new Date(r.created_at)) })).filter((x) => x.day >= range.from && x.day <= range.to);
  const issueIds = [...new Set(inRange.map((x) => x.r.issue_id))];
  const memberIds = [...new Set(inRange.map((x) => x.r.member_id))];
  const [issues, members] = await Promise.all([
    issueIds.length ? ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, id: { in: issueIds } } }) : [],
    memberIds.length ? ctx.store.list("members", { where: { gym_id: ctx.gym.id, id: { in: memberIds } } }) : [],
  ]);
  const out = inRange.map(({ r, day }) => {
    const i = issues.find((x) => x.id === r.issue_id);
    const m = members.find((x) => x.id === r.member_id);
    return [
      day, m ? `${m.first_name} ${m.last_name}` : "", centsToDecimal(r.amount_cents), r.reverses_id ? "Reversal" : "Payment", VIA_LABEL[r.via] ?? r.via,
      i ? (KIND_LABEL[i.kind] ?? i.kind) : "", i?.membership_name ?? "", i ? (SOURCE_LABEL[i.source] ?? i.source) : "", r.note ?? "", r.recorded_by_label ?? "", r.id, r.reverses_id ?? "",
    ];
  });
  const totalCents = inRange.reduce((a, x) => a + x.r.amount_cents, 0);
  await audit(ctx, "billing.recoveries_exported", "gym", ctx.gym.id, { from: range.from, to: range.to, rows: out.length });
  return { fileName: `recovered-payments-${range.from}-to-${range.to}.csv`, csv: toCsv([CSV_HEAD, ...out]), rowCount: out.length, totalCents };
}
