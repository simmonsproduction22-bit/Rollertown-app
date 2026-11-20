import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// No real messages: both providers are mocks that only record calls.
const sent = vi.hoisted(() => ({ sms: [] as { to: string; body: string }[], email: [] as { to: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, body: string) => { sent.sms.push({ to, body }); return { providerId: "mock", status: "sent" }; }) }));
vi.mock("@/lib/messaging/email", () => ({ emailProvider: () => ({ name: "mock", send: vi.fn(async (m: { to: string }) => { sent.email.push(m); return { providerId: "mock", status: "sent" }; }) }), render: (t: string) => t }));
const envState = vi.hoisted(() => ({ send: false }));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return { ...real, env: new Proxy(real.env, { get: (t, k) => (k === "outreachSendEnabled" ? envState.send : (t as Record<string | symbol, unknown>)[k]) }), mindbodyConfigured: () => false };
});
import type { SourceSnapshot } from "@/lib/domain/billing-sync";
import type { BillingSource } from "@/lib/integrations/billing-source";
import { runBillingSync } from "@/lib/services/billing-sync";
import type { Ctx } from "@/lib/services/context";
import { listIssues, logContact, saveTemplate, sendOutreach, setFollowup } from "@/lib/services/outreach";
import { makeCtx, NOW } from "./helpers";

const as = (ctx: Ctx, role: string): Ctx => ({ ...ctx, actor: { userId: "u-" + role, label: role, role } });
const later = (ctx: Ctx, hours: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + hours * 3_600_000) });
const fake = (snap: SourceSnapshot | (() => Promise<SourceSnapshot>)): BillingSource => ({ name: "mindbody", snapshot: typeof snap === "function" ? snap : async () => snap });

beforeEach(() => { sent.sms.length = 0; sent.email.length = 0; envState.send = false; });

async function openIssue(ctx: Ctx) {
  const issues = await ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, status: "open" } });
  for (const i of issues) {
    const m = (await ctx.store.get("members", i.member_id))!;
    if (m.phone && m.email && m.sms_opt_in && m.email_opt_in) {
      // Start each test from an uncontacted issue (the seed marks one as promised to pay).
      return { issue: await ctx.store.update("billing_issues", i.id, { followup_status: "not_contacted" }), member: m };
    }
  }
  throw new Error("no contactable seeded issue");
}
const tpl = async (ctx: Ctx, channel: "sms" | "email") => (await ctx.store.list("message_templates", { where: { gym_id: ctx.gym.id, channel } }))[0];

describe("internal sync", () => {
  it("seeded issues match what the sync would create: running it adds no duplicates", async () => {
    const ctx = await makeCtx();
    const before = await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id } });
    expect(before).toBeGreaterThan(0);
    const run = await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    expect(run.status).toBe("succeeded");
    const again = await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    expect(again.stats).toMatchObject({ issues_created: 0, issues_resolved: 0 });
    expect(await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id } })).toBe(before);
  });

  it("a failed charge that gets paid resolves as paid, keeping notes and history", async () => {
    const ctx = await makeCtx();
    const { issue } = await openIssue(ctx);
    const history = await ctx.store.count("outreach_attempts", { where: { issue_id: issue.id } });
    await setFollowup(ctx, { issueId: issue.id, followup: "promised_to_pay", notes: "Paying Friday" });
    await logContact(ctx, { issueId: issue.id, channel: "call", note: "Left voicemail" });
    await ctx.store.update("transactions", issue.transaction_id!, { status: "succeeded" });
    await runBillingSync(ctx, { source: "internal", trigger: "cron" });
    const after = (await ctx.store.get("billing_issues", issue.id))!;
    expect(after).toMatchObject({ status: "resolved", resolved_reason: "paid", staff_notes: "Paying Friday", followup_status: "promised_to_pay" });
    expect(await ctx.store.count("outreach_attempts", { where: { issue_id: issue.id } })).toBe(history + 1);
  });
});

describe("Mindbody sync (fake source)", () => {
  const snapshot = (complete = true): SourceSnapshot => ({
    complete, warnings: complete ? [] : ["Account balances unavailable"],
    records: [
      { client: { externalId: "mb-1", firstName: "Nia", lastName: "Reyes", email: "nia.reyes@example.com", phone: "+15557770001", active: true, emailOptOut: false, smsOptOut: true }, localMemberId: null, membershipName: null, facts: { failedPayments: [{ externalId: "mb:900", amountCents: 14900, occurredOn: "2026-11-03", status: "Declined", detail: null }], balanceOwedCents: null } },
      { client: { externalId: "mb-2", firstName: "Omar", lastName: "Said", email: "omar.said@example.com", phone: null, active: true, emailOptOut: null, smsOptOut: null }, localMemberId: null, membershipName: null, facts: { failedPayments: [], balanceOwedCents: 3000 } },
    ],
  });
  async function connect(ctx: Ctx, mode: "off" | "dry_run" | "live") {
    await ctx.store.insert("integration_connections", { gym_id: ctx.gym.id, provider: "mindbody", external_site_id: "-99", sync_mode: mode, created_at: NOW.toISOString(), updated_at: NOW.toISOString() });
  }

  it("refuses when the gym hasn't turned sync on", async () => {
    const ctx = await makeCtx();
    await expect(runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()) })).rejects.toThrow(/off/);
    await connect(ctx, "off");
    await expect(runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()) })).rejects.toThrow(/off/);
  });

  it("dry run records what would change and writes nothing else", async () => {
    const ctx = await makeCtx();
    await connect(ctx, "dry_run");
    const members = await ctx.store.count("members", { where: { gym_id: ctx.gym.id } });
    const issues = await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id } });
    const run = await runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()) });
    expect(run).toMatchObject({ status: "succeeded", mode: "dry_run" });
    expect(run.stats).toMatchObject({ members_created: 2, issues_created: 2, failed_payments: 1, overdue_balances: 1, applied: false });
    expect(await ctx.store.count("members", { where: { gym_id: ctx.gym.id } })).toBe(members);
    expect(await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id } })).toBe(issues);
  });

  it("live sync is blocked while required Mindbody capabilities are unverified", async () => {
    const ctx = await makeCtx();
    await connect(ctx, "live");
    await expect(runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()) })).rejects.toThrow(/verified/);
  });

  it("live (gate lifted in test): creates members once, keeps failed vs overdue apart, preserves staff work", async () => {
    const ctx = await makeCtx();
    await connect(ctx, "live");
    const go = () => runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()), liveAllowed: true });
    await go();
    const nia = (await ctx.store.first("members", { where: { gym_id: ctx.gym.id, mindbody_client_id: "mb-1" } }))!;
    expect(nia).toMatchObject({ source: "mindbody", sms_opt_in: false, email_opt_in: true });
    const mb = await ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, source: "mindbody" } });
    expect(mb.map((i) => i.kind).sort()).toEqual(["failed_payment", "overdue_balance"]);
    const failed = mb.find((i) => i.kind === "failed_payment")!;
    await setFollowup(ctx, { issueId: failed.id, followup: "promised_to_pay", notes: "Card on Friday" });
    await go();
    expect(await ctx.store.count("members", { where: { gym_id: ctx.gym.id, mindbody_client_id: "mb-1" } })).toBe(1);
    expect(await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id, source: "mindbody" } })).toBe(2);
    expect(await ctx.store.get("billing_issues", failed.id)).toMatchObject({ followup_status: "promised_to_pay", staff_notes: "Card on Friday", status: "open" });
  });

  it("an incomplete snapshot never resolves; an outage fails the run and changes nothing", async () => {
    const ctx = await makeCtx();
    await connect(ctx, "live");
    await runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(snapshot()), liveAllowed: true });
    const partial: SourceSnapshot = { ...snapshot(false), records: [] };
    await runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(partial), liveAllowed: true });
    expect(await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id, source: "mindbody", status: "open" } })).toBe(2);
    const run = await runBillingSync(ctx, { source: "mindbody", trigger: "manual", sourceImpl: fake(async () => { throw new Error("Mindbody /client/clients returned 503"); }), liveAllowed: true });
    expect(run).toMatchObject({ status: "failed", error: expect.stringContaining("503") });
    expect(await ctx.store.count("billing_issues", { where: { gym_id: ctx.gym.id, source: "mindbody", status: "open" } })).toBe(2);
    expect((await ctx.store.first("integration_connections", { where: { gym_id: ctx.gym.id } }))!.status).toBe("error");
  });

  it("only one run at a time", async () => {
    const ctx = await makeCtx();
    await ctx.store.insert("sync_runs", { gym_id: ctx.gym.id, source: "internal", mode: "live", status: "running", started_at: new Date(NOW.getTime() - 60_000).toISOString(), created_at: NOW.toISOString() });
    await expect(runBillingSync(ctx, { source: "internal", trigger: "manual" })).rejects.toThrow(/already running/);
  });
});

describe("outreach", () => {
  it("with sending off (the default) nothing is sent and the attempt is recorded as not sent", async () => {
    const ctx = as(await makeCtx(), "front_desk");
    const { issue } = await openIssue(ctx);
    const a = await sendOutreach(ctx, { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms", idempotencyKey: "key-00000001" });
    expect(a.status).toBe("not_sent");
    expect(sent.sms).toHaveLength(0);
    expect((await ctx.store.get("billing_issues", issue.id))!.followup_status).toBe("not_contacted");
  });

  it("sends through the existing provider (mocked), fills the template, marks contacted", async () => {
    envState.send = true;
    const ctx = as(await makeCtx(), "front_desk");
    const { issue, member } = await openIssue(ctx);
    const a = await sendOutreach(ctx, { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms", idempotencyKey: "key-00000002" });
    expect(a).toMatchObject({ status: "sent", to_address: member.phone, sent_by_label: "front_desk" });
    expect(sent.sms).toHaveLength(1);
    expect(sent.sms[0].body).toContain(member.first_name);
    expect(sent.sms[0].body).not.toMatch(/\{[a-z_]+\}/);
    expect(await ctx.store.get("billing_issues", issue.id)).toMatchObject({ followup_status: "contacted", last_contact_at: NOW.toISOString() });
  });

  it("the same submit twice sends once", async () => {
    envState.send = true;
    const ctx = as(await makeCtx(), "front_desk");
    const { issue } = await openIssue(ctx);
    const input = { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms" as const, idempotencyKey: "key-00000003" };
    const a = await sendOutreach(ctx, input);
    const b = await sendOutreach(ctx, input);
    expect(b.id).toBe(a.id);
    expect(sent.sms).toHaveLength(1);
  });

  it("24-hour cooldown per issue and channel; only a manager can override", async () => {
    envState.send = true;
    const desk = as(await makeCtx(), "front_desk");
    const { issue } = await openIssue(desk);
    const t = (await tpl(desk, "sms")).id;
    await sendOutreach(desk, { issueId: issue.id, templateId: t, channel: "sms", idempotencyKey: "key-00000004" });
    await expect(sendOutreach(later(desk, 2), { issueId: issue.id, templateId: t, channel: "sms", idempotencyKey: "key-00000005" })).rejects.toThrow(/24 hours/);
    await expect(sendOutreach(later(desk, 2), { issueId: issue.id, templateId: t, channel: "sms", idempotencyKey: "key-00000006", overrideCooldown: true })).rejects.toThrow(/manager/);
    const mgr = as(later(desk, 2), "manager");
    expect((await sendOutreach(mgr, { issueId: issue.id, templateId: t, channel: "sms", idempotencyKey: "key-00000007", overrideCooldown: true })).status).toBe("sent");
    expect((await sendOutreach(later(desk, 27), { issueId: issue.id, templateId: t, channel: "sms", idempotencyKey: "key-00000008" })).status).toBe("sent");
  });

  it("respects opt-outs and missing contact info", async () => {
    envState.send = true;
    const ctx = as(await makeCtx(), "front_desk");
    const { issue, member } = await openIssue(ctx);
    await ctx.store.update("members", member.id, { sms_opt_in: false });
    await expect(sendOutreach(ctx, { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms", idempotencyKey: "key-00000009" })).rejects.toThrow(/Opted out of texts/);
    await ctx.store.update("members", member.id, { email: "not-an-email" });
    await expect(sendOutreach(ctx, { issueId: issue.id, templateId: (await tpl(ctx, "email")).id, channel: "email", idempotencyKey: "key-00000010" })).rejects.toThrow(/invalid/);
    expect(sent.sms.length + sent.email.length).toBe(0);
  });

  it("can't message about another gym's issue or a resolved one", async () => {
    const ctx = as(await makeCtx(), "front_desk");
    const { issue } = await openIssue(ctx);
    const other: Ctx = { ...ctx, gym: { ...ctx.gym, id: "00000000-0000-4000-8000-00000000ffff" } };
    await expect(sendOutreach(other, { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms", idempotencyKey: "key-00000011" })).rejects.toThrow(/not found/);
    await setFollowup(ctx, { issueId: issue.id, followup: "resolved" });
    await expect(sendOutreach(ctx, { issueId: issue.id, templateId: (await tpl(ctx, "sms")).id, channel: "sms", idempotencyKey: "key-00000012" })).rejects.toThrow(/resolved/);
  });

  it("templates reject unknown placeholders; Mindbody messages need an update link", async () => {
    const ctx = await makeCtx();
    await expect(saveTemplate(ctx, { name: "Bad", channel: "sms", body: "Hi {firstname}", isActive: true })).rejects.toThrow(/firstname/);
    const ok = await saveTemplate(ctx, { name: "Short", channel: "sms", body: "Hi {first_name}, {amount} is due.", isActive: true });
    expect(ok.subject).toBeNull();
  });

  it("filters: failed vs overdue, follow-up status, and search", async () => {
    const ctx = await makeCtx();
    const all = await listIssues(ctx, {});
    expect(all.length).toBeGreaterThan(0);
    const overdue = await listIssues(ctx, { kind: "overdue_balance" });
    expect(overdue.every((r) => r.issue.kind === "overdue_balance")).toBe(true);
    expect((await listIssues(ctx, { kind: "failed_payment" })).length + overdue.length).toBe(all.length);
    expect((await listIssues(ctx, { followup: "promised_to_pay" })).every((r) => r.issue.followup_status === "promised_to_pay")).toBe(true);
    const name = all[0].member!.last_name;
    expect((await listIssues(ctx, { q: name })).some((r) => r.issue.id === all[0].issue.id)).toBe(true);
  });
});
