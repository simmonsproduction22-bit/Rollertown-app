import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
// No real messages: providers are mocks that record calls.
const sent = vi.hoisted(() => ({ sms: [] as { to: string; body: string }[], email: [] as { to: string; subject: string; text: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, body: string) => { sent.sms.push({ to, body }); return { providerId: "SMmock", status: "queued" }; }) }));
vi.mock("@/lib/messaging/email", () => ({ emailProvider: () => ({ name: "mock", send: vi.fn(async (m: { to: string; subject: string; text: string }) => { sent.email.push(m); return { id: "mock", status: "sent" }; }) }), render: (t: string) => t }));
const envState = vi.hoisted(() => ({ send: true }));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return { ...real, env: new Proxy(real.env, { get: (t, k) => (k === "outreachSendEnabled" ? envState.send : k === "appUrl" ? "https://gym.example.com" : (t as Record<string | symbol, unknown>)[k]) }) };
});
import { DEFAULT_STAFF_ALERTS } from "@/lib/domain/settings";
import { logMissedCall, recordCall } from "@/lib/services/calls";
import { createLead, receiveSms } from "@/lib/services/comms";
import { logLeadContact, remindWaitingLeads } from "@/lib/services/leads";
import type { Ctx } from "@/lib/services/context";
import { makeCtx, NOW } from "./helpers";

const DESK_EMAIL = "desk@example.com", DESK_PHONE = "+15550009999";
/** The gym with alerts on, acting as the outside world (form, webhook). */
async function gymCtx(over: Partial<typeof DEFAULT_STAFF_ALERTS> = {}, now = NOW): Promise<Ctx> {
  const ctx = await makeCtx(now);
  const settings = { ...ctx.gym.settings, staff_alerts: { ...DEFAULT_STAFF_ALERTS, email: DESK_EMAIL, phone: DESK_PHONE, ...over } };
  return { ...ctx, gym: { ...ctx.gym, settings }, actor: { userId: null, label: "public", role: "public" } };
}
const toDesk = () => ({ sms: sent.sms.filter((m) => m.to === DESK_PHONE), email: sent.email.filter((m) => m.to === DESK_EMAIL) });
beforeEach(() => { sent.sms.length = 0; sent.email.length = 0; envState.send = true; });

describe("staff alerts", () => {
  it("a web form lead texts and emails the desk with a link to the lead", async () => {
    const ctx = await gymCtx();
    const lead = await createLead(ctx, { firstName: "Rae", lastName: "Kim", email: "rae@example.com", source: "web_form", interest: "Kids BJJ" });
    const { sms, email } = toDesk();
    expect(sms).toHaveLength(1);
    expect(sms[0].body).toContain("New lead: Rae Kim - web form, Kids BJJ");
    expect(email[0].text).toContain(`https://gym.example.com/app/leads/${lead.id}`);
  });

  it("staff adding a lead themselves don't alert anyone", async () => {
    const ctx = await gymCtx();
    await createLead({ ...ctx, actor: { userId: "u1", label: "Desk", role: "front_desk" } }, { firstName: "Sam", phone: "(555) 222-0001", source: "manual" });
    expect(toDesk().sms.length + toDesk().email.length).toBe(0);
  });

  it("a missed call from the phone system alerts once; a hand-logged one doesn't", async () => {
    const ctx = await gymCtx();
    await recordCall(ctx, { provider: "twilio", callSid: "CAalert1", from: "+15553331111", to: "+15555550100", outcome: "missed", dialStatus: "no-answer" });
    await recordCall(ctx, { provider: "twilio", callSid: "CAalert1", from: "+15553331111", to: "+15555550100", outcome: "missed", dialStatus: "no-answer" }); // retry
    expect(toDesk().sms).toHaveLength(1);
    expect(toDesk().sms[0].body).toContain("Missed call: Unknown caller (555) 333-1111");
    await logMissedCall({ ...ctx, actor: { userId: "u1", label: "Desk", role: "front_desk" } }, { phone: "(555) 333-2222" });
    expect(toDesk().sms).toHaveLength(1);
  });

  it("texts into the gym alert once per conversation every 30 minutes; STOP doesn't alert", async () => {
    const ctx = await gymCtx();
    await receiveSms(ctx, "+15554440001", "Hi, do you have kids classes?");
    await receiveSms(ctx, "+15554440001", "Ages 6 and 9");
    expect(toDesk().sms).toHaveLength(1);
    expect(toDesk().sms[0].body).toContain("New text: Unknown caller (555) 444-0001 - Hi, do you have kids classes?");
    await receiveSms({ ...ctx, now: () => new Date(NOW.getTime() + 31 * 60_000) }, "+15554440001", "Thanks!");
    expect(toDesk().sms).toHaveLength(2);
    await receiveSms({ ...ctx, now: () => new Date(NOW.getTime() + 2 * 3_600_000) }, "+15554440002", "STOP");
    expect(toDesk().sms).toHaveLength(2);
  });

  it("respects the per-event switches, quiet hours for texts, and the send switch", async () => {
    const off = await gymCtx({ new_lead: false });
    await createLead(off, { firstName: "Off", email: "off@example.com", source: "web_form" });
    expect(toDesk().email).toHaveLength(0);
    // 2am in New York: email goes, text waits for the morning.
    const night = await gymCtx({}, new Date("2026-11-10T07:00:00Z"));
    await createLead(night, { firstName: "Late", email: "late@example.com", source: "web_form" });
    expect(toDesk()).toMatchObject({ sms: [], email: [expect.objectContaining({ subject: expect.stringContaining("New lead: Late") })] });
    // Sending off: recorded, nothing leaves.
    envState.send = false; sent.email.length = 0;
    const ctx = await gymCtx();
    const lead = await createLead(ctx, { firstName: "Quiet", email: "quiet@example.com", source: "web_form" });
    expect(toDesk().sms.length + toDesk().email.length).toBe(0);
    const rows = await ctx.store.list("notifications_outbox", { where: { ref_id: lead.id, category: "alert" } });
    expect(rows.map((r) => r.status).sort()).toEqual(["cancelled", "cancelled"]);
  });

  it("no addresses means no alerts", async () => {
    const ctx = await gymCtx({ email: null, phone: null });
    await createLead(ctx, { firstName: "Nobody", email: "n@example.com", source: "web_form" });
    expect(await ctx.store.count("notifications_outbox", { where: { category: "alert" } })).toBe(0);
  });

  it("the person a lead is assigned to also gets the email when that lead texts or calls", async () => {
    const { DEMO_USERS } = await import("@/lib/seed/constants");
    const ctx = await gymCtx({ email: null, phone: null });
    const lead = await createLead(ctx, { firstName: "Tess", phone: "(555) 300-8000", source: "web_form" }, { trigger: null });
    await ctx.store.update("leads", lead.id, { assigned_user_id: DEMO_USERS.manager.id, assigned_label: DEMO_USERS.manager.name });
    sent.email.length = 0;
    await receiveSms(ctx, "+15553008000", "Is Saturday ok?", { messageSid: "SMassign1" });
    expect(sent.email.map((m) => [m.to, m.subject])).toEqual([[DEMO_USERS.manager.email, expect.stringContaining("Your lead: New text: Tess")]]);
    await recordCall(ctx, { provider: "twilio", callSid: "CAassign1", from: "+15553008000", outcome: "missed" });
    expect(sent.email.at(-1)?.to).toBe(DEMO_USERS.manager.email);
    // Switched off for that event: nobody gets it.
    const off = await gymCtx({ email: null, phone: null, missed_call: false });
    sent.email.length = 0;
    await recordCall(off, { provider: "twilio", callSid: "CAassign2", from: "+15553008000", outcome: "missed" });
    expect(sent.email).toHaveLength(0);
  });

  it("handing a lead to someone emails them; taking it yourself doesn't", async () => {
    const { DEMO_USERS } = await import("@/lib/seed/constants");
    const { assignLead } = await import("@/lib/services/leads");
    const base = await gymCtx({ email: null, phone: null });
    const desk: Ctx = { ...base, actor: { userId: DEMO_USERS.front_desk.id, label: DEMO_USERS.front_desk.name, role: "front_desk" } };
    const lead = await createLead(desk, { firstName: "Han", email: "han@example.com", source: "manual" }, { trigger: null });
    sent.email.length = 0;
    await assignLead(desk, { leadId: lead.id, userId: DEMO_USERS.front_desk.id });
    expect(sent.email).toHaveLength(0);
    await assignLead(desk, { leadId: lead.id, userId: DEMO_USERS.manager.id });
    expect(sent.email).toEqual([expect.objectContaining({ to: DEMO_USERS.manager.email, subject: expect.stringContaining("Lead assigned to you: Han"), text: expect.stringContaining(`${DEMO_USERS.front_desk.name} gave you a lead`) })]);
  });
});

describe("still-waiting reminders", () => {
  const at = (ctx: Ctx, minutes: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + minutes * 60_000) });
  const reminders = (name: string) => toDesk().sms.filter((m) => m.body.includes("Still waiting") && m.body.includes(name));

  it("reminds the desk once when a new lead goes untouched past the reminder time", async () => {
    const ctx = await gymCtx({ waiting_minutes: 30 });
    const lead = await createLead(ctx, { firstName: "Wren", lastName: "Hale", phone: "(555) 300-8001", source: "web_form" });
    await remindWaitingLeads(at(ctx, 20));
    expect(reminders("Wren Hale")).toHaveLength(0);
    await remindWaitingLeads(at(ctx, 35));
    expect(reminders("Wren Hale")).toHaveLength(1);
    expect(reminders("Wren Hale")[0].body).toContain("is a new lead 35 min ago, nobody has been in touch yet");
    // Noted on the lead, and only once.
    await remindWaitingLeads(at(ctx, 50));
    expect(reminders("Wren Hale")).toHaveLength(1);
    expect((await ctx.store.list("lead_activities", { where: { lead_id: lead.id, outcome: "waiting_reminder" } }))).toHaveLength(1);
  });

  it("no reminder once someone has been in touch, when switched off, or during quiet hours", async () => {
    const ctx = await gymCtx({ waiting_minutes: 30 });
    const lead = await createLead(ctx, { firstName: "Ash", lastName: "Moss", phone: "(555) 300-8002", source: "web_form" });
    const desk: Ctx = { ...at(ctx, 10), actor: { userId: "d0000000-0000-4000-8000-0000000000a3", label: "Jordan Lee", role: "front_desk" } };
    await logLeadContact(desk, { leadId: lead.id, kind: "call", outcome: "reached", body: "Talked" });
    await remindWaitingLeads(at(ctx, 40));
    expect(reminders("Ash Moss")).toHaveLength(0);

    const off = await gymCtx({ waiting_minutes: null });
    await createLead(off, { firstName: "Bo", lastName: "Lind", phone: "(555) 300-8003", source: "web_form" });
    expect(await remindWaitingLeads(at(off, 60))).toBe(0);

    // 9:30pm in Dallas: quiet hours.
    const night = await gymCtx({ waiting_minutes: 15 }, new Date("2026-11-11T03:30:00Z"));
    await createLead(night, { firstName: "Kit", lastName: "Noor", phone: "(555) 300-8004", source: "web_form" });
    const later = (m: number): Ctx => ({ ...night, now: () => new Date(Date.parse("2026-11-11T03:30:00Z") + m * 60_000) });
    expect(await remindWaitingLeads(later(30))).toBe(0);
    // 8:30am in Dallas: quiet hours over, still waiting, reminded.
    await remindWaitingLeads(later(11 * 60));
    expect(reminders("Kit Noor")).toHaveLength(1);
  });
});

