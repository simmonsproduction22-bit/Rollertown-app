/**
 * Plans a billing sync: given what the app already has and a snapshot from a
 * billing source, decide what to create, update, resolve or reopen. Pure, so
 * dry runs and live runs produce exactly the same plan.
 *
 * Rules (each one has a unit test):
 * - Members match on the stable source id, then on email (only an unambiguous
 *   match that isn't linked to another client), otherwise a new member is created.
 * - Nothing is ever deleted. Staff notes and follow-up statuses are never touched.
 * - Contact info is refreshed from the source. Consent only ever moves toward
 *   "opted out": a source can turn messaging off, never back on.
 * - Issues dedupe on (source, external key). An issue missing from a COMPLETE
 *   snapshot is resolved; a partial snapshot never resolves anything.
 * - A resolved issue that shows up again is reopened.
 */
import type { BillingIssue, BillingSourceName, Member } from "@/lib/data/types";
import { classify, type BillingFacts } from "./billing-issues";

export interface SourceClient {
  /** Stable id in the source system. Empty when the source (e.g. a CSV export without an id column) has none; matching then uses email only. */
  externalId: string;
  firstName: string; lastName: string;
  email: string | null; phone: string | null;
  /** null = the source didn't say. */
  active: boolean | null;
  emailOptOut: boolean | null; smsOptOut: boolean | null;
}

export interface SourceRecord {
  /** Set for external sources. */
  client: SourceClient | null;
  /** Set for the internal source (already a local member). */
  localMemberId: string | null;
  membershipName: string | null;
  facts: BillingFacts;
  /** Internal source only: failed transaction id per failed payment id. */
  transactionIds?: Record<string, string>;
}

export interface SourceSnapshot {
  /** True only when every client and every billing fact was read without gaps. */
  complete: boolean;
  records: SourceRecord[];
  warnings: string[];
}

type MemberLite = Pick<Member, "id" | "first_name" | "last_name" | "email" | "phone" | "mindbody_client_id" | "sms_opt_in" | "email_opt_in" | "status"> & Partial<Pick<Member, "zenplanner_person_id">>;
export type ExternalIdField = "mindbody_client_id" | "zenplanner_person_id";
const ID_FIELD: Record<BillingSourceName, ExternalIdField | null> = { internal: null, manual: null, mindbody: "mindbody_client_id", zenplanner: "zenplanner_person_id" };
type IssueLite = Pick<BillingIssue, "id" | "member_id" | "external_key" | "kind" | "status" | "amount_cents" | "billing_status" | "occurred_on" | "membership_name" | "detail" | "followup_status" | "transaction_id"> & Partial<Pick<BillingIssue, "resolved_reason" | "resolved_by">>;

export interface PlannedMemberCreate { ref: string; client: SourceClient }
export interface PlannedMemberUpdate { memberId: string; patch: Partial<Pick<Member, "first_name" | "last_name" | "email" | "phone" | "mindbody_client_id" | "zenplanner_person_id" | "sms_opt_in" | "email_opt_in">> }
export interface PlannedIssue {
  /** Local member id, or "new:<ref>" for a member created in this run. */
  member: string;
  externalKey: string; kind: BillingIssue["kind"]; amountCents: number; occurredOn: string | null; billingStatus: string; detail: string | null;
  membershipName: string | null; transactionId: string | null;
}
export interface SyncPlan {
  memberCreates: PlannedMemberCreate[];
  memberUpdates: PlannedMemberUpdate[];
  issueCreates: PlannedIssue[];
  issueUpdates: { issueId: string; issue: PlannedIssue; reopen: boolean }[];
  issueResolves: { issueId: string; reason: "paid" | "cleared_at_source" }[];
  skipped: { reason: string; ref: string }[];
  stats: Record<string, number>;
}

const norm = (e: string | null) => (e ? e.trim().toLowerCase() : null);

export function planSync(args: {
  source: BillingSourceName;
  members: readonly MemberLite[];
  issues: readonly IssueLite[];
  snapshot: SourceSnapshot;
  /** Internal source: which failed transactions have since been paid. */
  paidTransactionIds?: ReadonlySet<string>;
  /** Only resolve open issues of these kinds (e.g. a file that lists declined payments says nothing about balances). Default: all. */
  resolveKinds?: readonly BillingIssue["kind"][];
}): SyncPlan {
  const { source, members, issues, snapshot } = args;
  const idf = ID_FIELD[source] ?? "mindbody_client_id";
  const extOf = (m: MemberLite) => (m[idf] as string | null | undefined) ?? null;
  const plan: SyncPlan = { memberCreates: [], memberUpdates: [], issueCreates: [], issueUpdates: [], issueResolves: [], skipped: [], stats: {} };
  const byExt = new Map(members.filter((m) => extOf(m)).map((m) => [extOf(m)!, m]));
  const byEmail = new Map<string, MemberLite[]>();
  for (const m of members) { const e = norm(m.email); if (e) byEmail.set(e, [...(byEmail.get(e) ?? []), m]); }
  const byId = new Map(members.map((m) => [m.id, m]));
  const issueByKey = new Map(issues.map((i) => [i.external_key, i]));
  const seenKeys = new Set<string>();
  const seenClients = new Set<string>();
  const claimed = new Set<string>();
  let linked = 0, matchedById = 0, unchanged = 0;

  for (const rec of snapshot.records) {
    let memberRef: string | null = null;
    if (rec.client) {
      const c = rec.client;
      const key = c.externalId || (norm(c.email) ? `email:${norm(c.email)}` : "");
      if (!key) { plan.skipped.push({ reason: "no id and no email, so it can't be matched safely", ref: `${c.firstName} ${c.lastName}`.trim() || "?" }); continue; }
      if (seenClients.has(key)) { plan.skipped.push({ reason: "client listed twice", ref: key }); continue; }
      seenClients.add(key);
      let local = c.externalId ? byExt.get(c.externalId) ?? null : null;
      if (local) matchedById++;
      else {
        // Without an id, a member already linked to another person in the source can still match by email.
        const cands = (byEmail.get(norm(c.email) ?? "") ?? []).filter((m) => (c.externalId ? !extOf(m) : true) && !claimed.has(m.id));
        if (cands.length === 1) { local = cands[0]; linked++; }
        else if (cands.length > 1) { plan.skipped.push({ reason: "email matches more than one member; link by hand", ref: key }); continue; }
      }
      if (local) {
        claimed.add(local.id);
        const patch = contactPatch(local, c, idf, extOf(local));
        if (Object.keys(patch).length) plan.memberUpdates.push({ memberId: local.id, patch });
        else unchanged++;
        memberRef = local.id;
      } else if (!c.firstName && !c.lastName) {
        plan.skipped.push({ reason: "new person without a name", ref: key });
        continue;
      } else {
        plan.memberCreates.push({ ref: key, client: c });
        memberRef = `new:${key}`;
      }
    } else if (rec.localMemberId && byId.has(rec.localMemberId)) {
      memberRef = rec.localMemberId;
    } else {
      plan.skipped.push({ reason: "record without a member", ref: rec.localMemberId ?? "?" });
      continue;
    }

    const memberKey = rec.client ? rec.client.externalId || `email:${norm(rec.client.email)}` : memberRef;
    for (const ci of classify(memberKey, rec.facts)) {
      seenKeys.add(ci.externalKey);
      const failedId = ci.externalKey.startsWith("failed:") ? ci.externalKey.slice(7) : null;
      const planned: PlannedIssue = {
        member: memberRef, externalKey: ci.externalKey, kind: ci.kind, amountCents: ci.amountCents, occurredOn: ci.occurredOn,
        billingStatus: ci.billingStatus, detail: ci.detail, membershipName: rec.membershipName,
        transactionId: failedId ? rec.transactionIds?.[failedId] ?? null : null,
      };
      const existing = issueByKey.get(ci.externalKey);
      if (!existing) plan.issueCreates.push(planned);
      else {
        // This app's own charge that staff closed (paid at the desk, or waived) stays closed; the failed charge is still on record.
        const staffClosed = source === "internal" && existing.status === "resolved" && !!existing.resolved_by;
        if (staffClosed) continue;
        const reopen = existing.status === "resolved";
        const changed = reopen || existing.amount_cents !== planned.amountCents || existing.billing_status !== planned.billingStatus
          || existing.occurred_on !== planned.occurredOn || existing.membership_name !== planned.membershipName || existing.detail !== planned.detail;
        // Always refresh last_seen_at, even when nothing else changed.
        plan.issueUpdates.push({ issueId: existing.id, issue: planned, reopen });
        if (!changed) unchanged++;
      }
    }
  }

  if (snapshot.complete) {
    for (const i of issues) {
      if (i.status !== "open" || seenKeys.has(i.external_key)) continue;
      if (args.resolveKinds && !args.resolveKinds.includes(i.kind)) continue;
      const paid = source === "internal" && i.transaction_id && args.paidTransactionIds?.has(i.transaction_id);
      plan.issueResolves.push({ issueId: i.id, reason: paid ? "paid" : "cleared_at_source" });
    }
  }

  plan.stats = {
    records: snapshot.records.length,
    members_created: plan.memberCreates.length, members_updated: plan.memberUpdates.length,
    members_linked_by_email: linked, members_matched_by_id: matchedById,
    issues_created: plan.issueCreates.length, issues_reopened: plan.issueUpdates.filter((u) => u.reopen).length,
    issues_refreshed: plan.issueUpdates.length, issues_resolved: plan.issueResolves.length,
    failed_payments: [...plan.issueCreates, ...plan.issueUpdates.map((u) => u.issue)].filter((i) => i.kind === "failed_payment").length,
    overdue_balances: [...plan.issueCreates, ...plan.issueUpdates.map((u) => u.issue)].filter((i) => i.kind === "overdue_balance").length,
    skipped: plan.skipped.length, unchanged,
  };
  return plan;
}

function contactPatch(m: MemberLite, c: SourceClient, idf: ExternalIdField, current: string | null): PlannedMemberUpdate["patch"] {
  const p: PlannedMemberUpdate["patch"] = {};
  if (c.externalId && !current) p[idf] = c.externalId;
  if (c.firstName && c.firstName !== m.first_name) p.first_name = c.firstName;
  if (c.lastName && c.lastName !== m.last_name) p.last_name = c.lastName;
  // A blank value in the source never wipes contact info we already have.
  if (c.email && norm(c.email) !== norm(m.email)) p.email = c.email.trim();
  if (c.phone && c.phone !== m.phone) p.phone = c.phone;
  if (c.emailOptOut === true && m.email_opt_in) p.email_opt_in = false;
  if (c.smsOptOut === true && m.sms_opt_in) p.sms_opt_in = false;
  return p;
}
