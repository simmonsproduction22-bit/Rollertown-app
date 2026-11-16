/**
 * The app's own payments as a billing source: every transaction still marked
 * "failed" is a confirmed failed payment. The internal ledger has no separate
 * account balance, so this source never reports overdue balances.
 */
import type { Store } from "@/lib/data/store";
import type { SourceRecord } from "@/lib/domain/billing-sync";
import type { BillingSource } from "./billing-source";

export function internalSource(store: Store, gymId: string): BillingSource & { paidTransactionIds(ids: string[]): Promise<Set<string>> } {
  return {
    name: "internal",
    async snapshot() {
      const failed = await store.list("transactions", { where: { gym_id: gymId, status: "failed" } });
      const memberships = await store.list("memberships", { where: { gym_id: gymId } });
      const products = await store.list("products", { where: { gym_id: gymId } });
      const productName = new Map(products.map((p) => [p.id, p.name]));
      const msProduct = new Map(memberships.map((m) => [m.id, m.product_id]));
      const byMember = new Map<string, SourceRecord>();
      for (const t of failed) {
        if (!t.member_id) continue;
        const rec = byMember.get(t.member_id) ?? { client: null, localMemberId: t.member_id, membershipName: null, facts: { failedPayments: [], balanceOwedCents: null }, transactionIds: {} };
        const pid = t.membership_id ? msProduct.get(t.membership_id) : t.product_id;
        rec.membershipName ??= (pid && productName.get(pid)) || t.description;
        rec.facts.failedPayments.push({
          externalId: t.id, amountCents: t.total_cents, occurredOn: t.created_at.slice(0, 10),
          status: t.attempt_count > 1 ? `Declined (${t.attempt_count} attempts)` : "Declined",
          detail: t.failure_reason,
        });
        rec.transactionIds![t.id] = t.id;
        byMember.set(t.member_id, rec);
      }
      return { complete: true, records: [...byMember.values()], warnings: [] };
    },
    async paidTransactionIds(ids) {
      if (!ids.length) return new Set();
      const rows = await store.list("transactions", { where: { gym_id: gymId, id: { in: ids } } });
      return new Set(rows.filter((t) => t.status === "succeeded").map((t) => t.id));
    },
  };
}
