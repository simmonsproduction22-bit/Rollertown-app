/**
 * Mindbody as a billing source. Read-only. Field names are UNVERIFIED
 * assumptions (see capabilities.ts) and are all mapped in this one file, so
 * fixing a wrong name after sandbox testing is a one-line change here.
 *
 * Data minimisation: only ids, names, contact fields, consent flags, amounts,
 * dates and statuses are read. Card numbers, card types, last-four digits and
 * any other payment credentials are never read or stored.
 *
 * If any part can't be read (missing permission, endpoint not enabled, outage)
 * the snapshot is marked incomplete. An incomplete snapshot still updates what
 * it saw but never resolves an issue just because it wasn't seen.
 */
import type { SourceClient, SourceRecord, SourceSnapshot } from "@/lib/domain/billing-sync";
import type { BillingSource } from "../billing-source";
import { MindbodyError, type MindbodyClient } from "./client";

// ----------------------------------------------------------------- mapping (UNVERIFIED field names)
type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
const bool = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);

/** Dollars (decimal) to integer cents. */
export function toCents(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

export function mapClient(r: Raw): SourceClient | null {
  // UniqueId is assumed to be the stable id; Id can be edited by staff in some sites. Verify.
  const externalId = str(r.UniqueId) ?? str(r.Id);
  if (!externalId) return null;
  const sendEmails = bool(r.SendAccountEmails);
  const sendTexts = bool(r.SendAccountTexts);
  return {
    externalId,
    firstName: str(r.FirstName) ?? "",
    lastName: str(r.LastName) ?? "",
    email: str(r.Email),
    phone: normalizePhone(str(r.MobilePhone) ?? str(r.HomePhone)),
    active: bool(r.Active),
    emailOptOut: sendEmails === null ? null : !sendEmails,
    smsOptOut: sendTexts === null ? null : !sendTexts,
  };
}

/** Statuses treated as a confirmed failed payment. Anything else is ignored, never guessed. */
export const FAILED_STATUS = /^(declined|failed|error|voided due to decline)$/i;

export interface MappedTxn { id: string; clientId: string; amountCents: number; on: string | null; status: string; failed: boolean }
export function mapTransaction(r: Raw): MappedTxn | null {
  const id = str(r.TransactionId) ?? str(r.Id);
  const clientId = str(r.ClientId);
  const amountCents = toCents(r.Amount);
  const status = str(r.Status);
  if (!id || !clientId || amountCents === null || !status) return null;
  const on = str(r.TransactionTime) ?? str(r.SaleDateTime);
  return { id, clientId, amountCents: Math.abs(amountCents), on: on ? on.slice(0, 10) : null, status, failed: FAILED_STATUS.test(status) };
}

/** UNVERIFIED: assumes a negative AccountBalance means the client owes money. */
export const OWED_WHEN_NEGATIVE = true;
export function owedCents(r: Raw): number | null {
  const c = toCents(r.AccountBalance);
  if (c === null) return null;
  const owed = OWED_WHEN_NEGATIVE ? -c : c;
  return owed > 0 ? owed : 0;
}

function normalizePhone(p: string | null): string | null {
  if (!p) return null;
  const d = p.replace(/[^\d+]/g, "");
  if (/^\+[1-9]\d{7,14}$/.test(d)) return d;
  const digits = d.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return p; // keep as given; outreach validates before sending
}

// ----------------------------------------------------------------- source
export function mindbodySource(client: MindbodyClient, opts: { now: Date; lookbackDays?: number; balanceBatch?: number }): BillingSource {
  return {
    name: "mindbody",
    async snapshot(): Promise<SourceSnapshot> {
      const warnings: string[] = [];
      let complete = true;
      // Clients are essential: if this fails, the whole sync fails and nothing changes.
      const rawClients = await client.paged<Raw>("/client/clients", "Clients");
      const clients = new Map<string, SourceClient>();
      for (const r of rawClients) {
        const c = mapClient(r);
        if (c) clients.set(c.externalId, c);
        else { complete = false; warnings.push("A client without an id was skipped."); }
      }
      // Mindbody transactions reference the client by Id; map both ids to the stable key.
      const idToKey = new Map<string, string>();
      for (const r of rawClients) { const k = str(r.UniqueId) ?? str(r.Id); if (k) { idToKey.set(k, k); const id = str(r.Id); if (id) idToKey.set(id, k); } }

      const failedBy = new Map<string, MappedTxn[]>();
      const lastPaid = new Map<string, string>();
      try {
        const end = opts.now;
        const start = new Date(end.getTime() - (opts.lookbackDays ?? 90) * 86_400_000);
        const txns = await client.paged<Raw>("/sale/transactions", "Transactions", { StartSaleDateTime: start.toISOString(), EndSaleDateTime: end.toISOString() });
        for (const r of txns) {
          const t = mapTransaction(r);
          if (!t) continue;
          const key = idToKey.get(t.clientId) ?? t.clientId;
          if (t.failed) failedBy.set(key, [...(failedBy.get(key) ?? []), t]);
          else if (t.on && (!lastPaid.get(key) || t.on > lastPaid.get(key)!)) lastPaid.set(key, t.on);
        }
      } catch (e) {
        if (!(e instanceof MindbodyError) || !["forbidden", "not_found"].includes(e.code)) throw e;
        complete = false;
        warnings.push(`Failed payments unavailable: ${e.message}. Check the staff login's permissions and that sales data is enabled for this site.`);
      }
      // A failed charge that was later paid (a successful payment after it) is no longer an open failure.
      for (const [k, list] of failedBy) {
        const paid = lastPaid.get(k);
        failedBy.set(k, list.filter((t) => !paid || !t.on || t.on > paid));
      }

      const owed = new Map<string, number | null>();
      try {
        const ids = [...clients.keys()];
        const size = opts.balanceBatch ?? 100;
        for (let i = 0; i < ids.length; i += size) {
          const rows = await client.paged<Raw>("/client/clientaccountbalances", "Clients", { ClientIds: ids.slice(i, i + size) });
          for (const r of rows) { const k = idToKey.get(str(r.UniqueId) ?? str(r.Id) ?? "") ; if (k) owed.set(k, owedCents(r)); }
        }
      } catch (e) {
        if (!(e instanceof MindbodyError) || !["forbidden", "not_found", "bad_response"].includes(e.code)) throw e;
        complete = false;
        owed.clear();
        warnings.push(`Account balances unavailable: ${e.message}. Overdue balances won't be shown; failed payments still are.`);
      }

      const records: SourceRecord[] = [...clients.values()].map((c) => ({
        client: c, localMemberId: null, membershipName: null,
        facts: {
          failedPayments: (failedBy.get(c.externalId) ?? []).map((t) => ({ externalId: `mb:${t.id}`, amountCents: t.amountCents, occurredOn: t.on, status: t.status, detail: lastPaid.get(c.externalId) ? `Last successful payment ${lastPaid.get(c.externalId)}` : null })),
          balanceOwedCents: owed.has(c.externalId) ? owed.get(c.externalId)! : null,
        },
      }));
      return { complete, records, warnings };
    },
  };
}
