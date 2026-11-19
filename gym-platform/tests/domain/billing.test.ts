import { describe, expect, it } from "vitest";
import { classify, cooldownBlocks, maskContact, renderTemplate, unknownVars } from "@/lib/domain/billing-issues";
import { planSync, type SourceClient, type SourceSnapshot } from "@/lib/domain/billing-sync";

const fp = (id: string, cents: number) => ({ externalId: id, amountCents: cents, occurredOn: "2026-11-01", status: "Declined", detail: null });

describe("classification keeps failed payments and overdue balances apart", () => {
  it("a balance with no failed payment is an overdue balance, never a failed payment", () => {
    const out = classify("c1", { failedPayments: [], balanceOwedCents: 4500 });
    expect(out).toEqual([expect.objectContaining({ kind: "overdue_balance", amountCents: 4500, externalKey: "balance:c1" })]);
  });
  it("each declined payment is its own failed-payment issue", () => {
    const out = classify("c1", { failedPayments: [fp("t1", 15000), fp("t2", 15000)], balanceOwedCents: null });
    expect(out.map((i) => i.kind)).toEqual(["failed_payment", "failed_payment"]);
    expect(out.map((i) => i.externalKey)).toEqual(["failed:t1", "failed:t2"]);
  });
  it("a balance already explained by failed payments isn't counted twice", () => {
    expect(classify("c1", { failedPayments: [fp("t1", 15000)], balanceOwedCents: 15000 })).toHaveLength(1);
    const extra = classify("c1", { failedPayments: [fp("t1", 15000)], balanceOwedCents: 20000 });
    expect(extra[1]).toMatchObject({ kind: "overdue_balance", amountCents: 5000 });
  });
  it("unknown balance (null) and zero amounts create nothing", () => {
    expect(classify("c1", { failedPayments: [fp("t1", 0)], balanceOwedCents: null })).toEqual([]);
    expect(classify("c1", { failedPayments: [], balanceOwedCents: 0 })).toEqual([]);
  });
});

describe("templates", () => {
  it("fills known placeholders and leaves unknown ones visible", () => {
    const vars = { first_name: "Ana", gym_name: "Demo", amount: "$150.00", membership: "Unlimited", failed_date: "Nov 1", update_link: "https://x/pay" };
    expect(renderTemplate("Hi {first_name}, {amount} for {membership}. {oops}", vars)).toBe("Hi Ana, $150.00 for Unlimited. {oops}");
    expect(unknownVars("Hi {first_name} {oops} {Oops} {amount}")).toEqual(["oops"]);
  });
});

describe("duplicate-send protection", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  it("blocks a second send within 24 hours", () => {
    expect(cooldownBlocks(null, now).blocked).toBe(false);
    expect(cooldownBlocks("2026-11-10T01:00:00Z", now).blocked).toBe(true);
    expect(cooldownBlocks("2026-11-09T11:00:00Z", now).blocked).toBe(false);
  });
  it("masks contact details", () => {
    expect(maskContact("ana@example.com")).toBe("a***@example.com");
    expect(maskContact("+15551234567")).toBe("********4567");
  });
});

// ------------------------------------------------------------------ sync planner
const client = (id: string, over: Partial<SourceClient> = {}): SourceClient => ({ externalId: id, firstName: "Ana", lastName: "Lopez", email: `${id}@example.com`, phone: "+15550000001", active: true, emailOptOut: false, smsOptOut: false, ...over });
const member = (id: string, over: Record<string, unknown> = {}) => ({ id, first_name: "Ana", last_name: "Lopez", email: `${id}@example.com`, phone: "+15550000001", mindbody_client_id: null as string | null, sms_opt_in: true, email_opt_in: true, status: "active" as const, ...over });
const issue = (id: string, key: string, over: Record<string, unknown> = {}) => ({ id, member_id: "m1", external_key: key, kind: "failed_payment" as const, status: "open" as const, amount_cents: 15000, billing_status: "Declined", occurred_on: "2026-11-01", membership_name: null, detail: null, followup_status: "contacted" as const, transaction_id: null, ...over });
const snap = (records: SourceSnapshot["records"], complete = true): SourceSnapshot => ({ complete, records, warnings: [] });
const rec = (c: SourceClient, failed: ReturnType<typeof fp>[] = [], bal: number | null = null) => ({ client: c, localMemberId: null, membershipName: null, facts: { failedPayments: failed, balanceOwedCents: bal } });

describe("sync planning", () => {
  it("matches by stable id first, so a changed email doesn't create a duplicate", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1", email: "old@example.com" })], issues: [], snapshot: snap([rec(client("c1", { email: "new@example.com" }))]) });
    expect(p.memberCreates).toEqual([]);
    expect(p.memberUpdates).toEqual([{ memberId: "m1", patch: { email: "new@example.com" } }]);
  });
  it("links an unlinked member by email, creates the rest, and never deletes", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { email: "C1@Example.com" }), member("m2")], issues: [], snapshot: snap([rec(client("c1")), rec(client("c9"))]) });
    expect(p.memberUpdates[0]).toMatchObject({ memberId: "m1", patch: { mindbody_client_id: "c1" } });
    expect(p.memberCreates.map((c) => c.ref)).toEqual(["c9"]);
    expect(p.stats.members_linked_by_email).toBe(1);
  });
  it("skips an ambiguous email match instead of guessing", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { email: "x@example.com" }), member("m2", { email: "x@example.com" })], issues: [], snapshot: snap([rec(client("c1", { email: "x@example.com" }))]) });
    expect(p.memberCreates).toEqual([]);
    expect(p.skipped[0].reason).toMatch(/more than one/);
  });
  it("a client listed twice is processed once", () => {
    const p = planSync({ source: "mindbody", members: [], issues: [], snapshot: snap([rec(client("c1")), rec(client("c1"))]) });
    expect(p.memberCreates).toHaveLength(1);
  });
  it("consent only moves toward opted out", () => {
    const out = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1", email: "c1@example.com" })], issues: [], snapshot: snap([rec(client("c1", { smsOptOut: true }))]) });
    expect(out.memberUpdates[0].patch).toEqual({ sms_opt_in: false });
    const back = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1", email: "c1@example.com", sms_opt_in: false })], issues: [], snapshot: snap([rec(client("c1", { smsOptOut: false }))]) });
    expect(back.memberUpdates).toEqual([]);
  });
  it("a blank email or phone in the source never wipes ours", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1", email: "c1@example.com" })], issues: [], snapshot: snap([rec(client("c1", { email: null, phone: null }))]) });
    expect(p.memberUpdates).toEqual([]);
  });
  it("dedupes issues on their key and leaves notes and follow-up alone", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1" })], issues: [issue("i1", "failed:t1")], snapshot: snap([rec(client("c1"), [fp("t1", 16000)])]) });
    expect(p.issueCreates).toEqual([]);
    expect(p.issueUpdates).toEqual([expect.objectContaining({ issueId: "i1", reopen: false })]);
    expect(Object.keys(p.issueUpdates[0].issue)).not.toContain("followup_status");
  });
  it("resolves missing issues only from a complete snapshot", () => {
    const args = { source: "mindbody" as const, members: [member("m1", { mindbody_client_id: "c1" })], issues: [issue("i1", "failed:t1")] };
    expect(planSync({ ...args, snapshot: snap([rec(client("c1"))], true) }).issueResolves).toEqual([{ issueId: "i1", reason: "cleared_at_source" }]);
    expect(planSync({ ...args, snapshot: snap([rec(client("c1"))], false) }).issueResolves).toEqual([]);
  });
  it("reopens a resolved issue that shows up again", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1" })], issues: [issue("i1", "failed:t1", { status: "resolved" })], snapshot: snap([rec(client("c1"), [fp("t1", 15000)])]) });
    expect(p.issueUpdates[0].reopen).toBe(true);
    expect(p.stats.issues_reopened).toBe(1);
  });
  it("Mindbody stays the truth: an issue staff marked paid here reopens if Mindbody still shows it owed", () => {
    const p = planSync({ source: "mindbody", members: [member("m1", { mindbody_client_id: "c1" })], issues: [issue("i1", "failed:t1", { status: "resolved", resolved_reason: "paid", resolved_by: "u1" })], snapshot: snap([rec(client("c1"), [fp("t1", 15000)])]) });
    expect(p.issueUpdates[0]).toMatchObject({ issueId: "i1", reopen: true });
  });
  it("internal source: a failed charge that was later paid resolves as paid", () => {
    const p = planSync({ source: "internal", members: [member("m1")], issues: [issue("i1", "failed:t1", { transaction_id: "t1" })], snapshot: snap([]), paidTransactionIds: new Set(["t1"]) });
    expect(p.issueResolves).toEqual([{ issueId: "i1", reason: "paid" }]);
  });
});
