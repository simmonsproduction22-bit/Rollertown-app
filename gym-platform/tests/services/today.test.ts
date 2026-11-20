import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { Ctx } from "@/lib/services/context";
import { logCallback } from "@/lib/services/calls";
import { bookLeadTrial, logLeadContact } from "@/lib/services/leads";
import { recordPayment } from "@/lib/services/recovery";
import { buildToday } from "@/lib/services/today";
import { makeCtx, NOW } from "./helpers";

const desk = (ctx: Ctx): Ctx => ({ ...ctx, actor: { userId: "d0000000-0000-4000-8000-0000000000a3", label: "Jordan Lee", role: "front_desk" } });
const later = (ctx: Ctx, minutes: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + minutes * 60_000) });

describe("Today screen", () => {
  it("lists calls, money and leads from the sample data, with recovered money", async () => {
    const ctx = desk(await makeCtx());
    const t = await buildToday(ctx, "front_desk");
    expect(t.can).toEqual({ calls: true, money: true, leads: true });
    expect(t.calls.length).toBeGreaterThan(0);
    expect(t.debts.length).toBeGreaterThan(1);
    expect(t.leads.length).toBeGreaterThan(0);
    expect(t.stats.recoveredCents).toBeGreaterThan(0);
    expect(t.stats.owedCents).toBe(t.debts.reduce((a, d) => a + d.issue.amount_cents, 0));
    // Biggest amount first (no promise is due in the sample data at this time).
    const amounts = t.debts.filter((d) => !(d.issue.promised_on && d.issue.promised_on <= "2026-11-10")).map((d) => d.issue.amount_cents);
    expect(amounts).toEqual([...amounts].sort((a, b) => b - a));
  });

  it("each button's action takes the item off its list", async () => {
    const ctx = desk(await makeCtx());
    const t = await buildToday(ctx, "front_desk");

    // Call back, reached: the call leaves the list.
    const call = t.calls[0].call;
    await logCallback(ctx, { callId: call.id, outcome: "reached" });
    // They paid in full: the debt leaves the list and recovered goes up.
    const debt = t.debts.find((d) => !d.payBlocked)!;
    await recordPayment(ctx, { issueId: debt.issue.id, amountCents: debt.issue.amount_cents, via: "cash" });
    // Logging a call with a new lead: they're no longer waiting on us.
    const waiting = t.leads.find((l) => l.reason === "new" || l.reason === "replied")!;
    await logLeadContact(ctx, { leadId: waiting.lead.id, kind: "call", outcome: "reached" });

    const after = await buildToday(later(ctx, 1), "front_desk");
    expect(after.calls.some((c) => c.call.id === call.id)).toBe(false);
    expect(after.debts.some((d) => d.issue.id === debt.issue.id)).toBe(false);
    expect(after.stats.recoveredCents).toBe(t.stats.recoveredCents + debt.issue.amount_cents);
    expect(after.leads.some((l) => l.lead.id === waiting.lead.id)).toBe(false);
  });

  it("booking a trial from Today moves the lead to Trial booked", async () => {
    const ctx = desk(await makeCtx());
    const t = await buildToday(ctx, "front_desk");
    // A lead who replied: booking them answers them.
    const lead = (t.leads.find((l) => l.reason === "replied") ?? t.leads.find((l) => l.lead.first_name !== "Unknown"))!.lead;
    const r = await bookLeadTrial(ctx, { leadId: lead.id, sessionId: t.trialClasses[0].id });
    expect(r.lead.stage).toBe("trial_booked");
    expect((await buildToday(later(ctx, 1), "front_desk")).leads.some((l) => l.lead.id === lead.id)).toBe(false);
  });

  it("a coach sees no call, money or lead lists", async () => {
    const ctx = await makeCtx();
    const t = await buildToday(ctx, "coach");
    expect(t.can).toEqual({ calls: false, money: false, leads: false });
    expect(t.calls).toEqual([]);
    expect(t.debts).toEqual([]);
    expect(t.leads).toEqual([]);
    expect(t.stats.recoveredCents).toBe(0);
  });
});
