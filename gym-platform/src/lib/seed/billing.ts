import { DEFAULT_TEMPLATES } from "@/lib/domain/billing-issues";
import type { SeedBuilder } from "./builder";
import { DEMO_GYM_ID, DEMO_USERS } from "./constants";

/**
 * Payment recovery demo data: the default billing templates, and one open
 * billing issue per failed transaction (the same keys the internal sync uses,
 * so a sync refreshes these instead of duplicating them). One issue carries an
 * example contact history.
 */
export function seedBilling(b: SeedBuilder): void {
  const g = DEMO_GYM_ID;
  const created = b.iso(120);
  DEFAULT_TEMPLATES.forEach((t) => b.add("message_templates", { id: b.id(), gym_id: g, purpose: "billing", ...t, is_active: true, created_at: created, updated_at: created }));
  const products = new Map(b.data.products.map((p) => [p.id, p.name]));
  const msProduct = new Map(b.data.memberships.map((m) => [m.id, m.product_id]));
  const failed = b.data.transactions.filter((t) => t.gym_id === g && t.status === "failed" && t.member_id);
  failed.forEach((t, i) => {
    const pid = t.membership_id ? msProduct.get(t.membership_id) : t.product_id;
    const issue = b.add("billing_issues", {
      id: b.id(), gym_id: g, member_id: t.member_id!, source: "internal", external_key: `failed:${t.id}`, kind: "failed_payment", transaction_id: t.id,
      amount_cents: t.total_cents, membership_name: (pid && products.get(pid)) || t.description, occurred_on: t.created_at.slice(0, 10),
      billing_status: t.attempt_count > 1 ? `Declined (${t.attempt_count} attempts)` : "Declined", detail: t.failure_reason,
      status: "open", resolved_at: null, resolved_reason: null, followup_status: i === 0 ? "promised_to_pay" : "not_contacted",
      last_contact_at: i === 0 ? b.iso(1, 15) : null, staff_notes: i === 0 ? "Said they'd update the card after payday." : null,
      first_seen_at: t.created_at, last_seen_at: b.iso(0, 6), created_at: t.created_at,
    });
    if (i === 0) {
      b.add("outreach_attempts", {
        id: b.id(), gym_id: g, issue_id: issue.id, member_id: issue.member_id, channel: "call", template_id: null, to_address: null, subject: null,
        body: "Called, they'll update the card Friday.", status: "logged", error: null, idempotency_key: null,
        sent_by: DEMO_USERS.front_desk.id, sent_by_label: DEMO_USERS.front_desk.name, created_at: b.iso(1, 15),
      });
    }
  });

  // Balances staff entered by hand, and payments recovered in the last month,
  // so the Today screen and the Failed tab have something to work and show.
  const owing = new Set(b.data.billing_issues.map((x) => x.member_id));
  const active = b.data.members.filter((m) => m.gym_id === g && m.status === "active" && !owing.has(m.id));
  const manual = [
    { cents: 17900, plan: "Unlimited Adult", days: 9, detail: "November dues, card declined at the desk", follow: "contacted" as const },
    { cents: 12900, plan: "Kids Program", days: 5, detail: "Paid by cash monthly, November is late", follow: "not_contacted" as const },
    { cents: 6500, plan: "Private lesson pack", days: 3, detail: "Balance left on a 5-pack", follow: "not_contacted" as const },
  ];
  manual.forEach((x, i) => {
    const m = active[i * 3 + 1];
    if (!m) return;
    const id = b.id();
    b.add("billing_issues", {
      id, gym_id: g, member_id: m.id, source: "manual", external_key: `manual:${id}`, kind: "overdue_balance", transaction_id: null,
      amount_cents: x.cents, membership_name: x.plan, occurred_on: b.date(x.days), billing_status: "Balance due (entered by staff)", detail: x.detail,
      status: "open", resolved_at: null, resolved_reason: null, followup_status: x.follow, last_contact_at: x.follow === "contacted" ? b.iso(2, 16) : null,
      staff_notes: null, first_seen_at: b.iso(x.days), last_seen_at: b.iso(x.days), created_at: b.iso(x.days),
    });
  });
  const paid = [
    { cents: 14900, via: "card_at_desk" as const, days: 3 },
    { cents: 17900, via: "cash" as const, days: 8 },
    { cents: 12900, via: "check" as const, days: 15 },
    { cents: 14900, via: "card_on_file" as const, days: 22 },
  ];
  paid.forEach((x, i) => {
    const m = active[i * 3 + 11];
    if (!m) return;
    const id = b.id();
    const at = b.iso(x.days, 17);
    b.add("billing_issues", {
      id, gym_id: g, member_id: m.id, source: "manual", external_key: `manual:${id}`, kind: "overdue_balance", transaction_id: null,
      amount_cents: x.cents, membership_name: "Membership dues", occurred_on: b.date(x.days + 6), billing_status: "Balance due (entered by staff)", detail: null,
      status: "resolved", resolved_at: at, resolved_reason: "paid", resolved_by: DEMO_USERS.front_desk.id, resolved_by_label: DEMO_USERS.front_desk.name,
      followup_status: "resolved", last_contact_at: at, staff_notes: null, first_seen_at: b.iso(x.days + 6), last_seen_at: at, created_at: b.iso(x.days + 6),
    });
    b.add("billing_recoveries", {
      id: b.id(), gym_id: g, issue_id: id, member_id: m.id, amount_cents: x.cents, via: x.via, reverses_id: null, note: null,
      recorded_by: DEMO_USERS.front_desk.id, recorded_by_label: DEMO_USERS.front_desk.name, created_at: at,
    });
  });
}
