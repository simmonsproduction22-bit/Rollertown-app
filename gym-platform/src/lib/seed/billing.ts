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
}
