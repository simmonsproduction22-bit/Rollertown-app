import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { createLead, moveLead, recordLeadContact } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { leadReport } from "@/lib/services/leads";
import { makeCtx, NOW } from "./helpers";

const later = (ctx: Ctx, minutes: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + minutes * 60_000) });

describe("lead results", () => {
  it("counts leads by source, trials, joins and staff response time", async () => {
    const base = await makeCtx();
    // Start from a clean slate so seeded leads don't blur the numbers.
    const ctx: Ctx = { ...base, actor: { userId: "00000000-0000-4000-8000-0000000000d1", label: "Desk", role: "front_desk" }, now: () => new Date(NOW.getTime() + 400 * 86_400_000) };
    const at = (m: number) => later(ctx, 400 * 1440 + m);
    const form1 = await createLead(at(0), { firstName: "A", email: "a@x.com", source: "web_form" }, { trigger: null });
    const form2 = await createLead(at(0), { firstName: "B", email: "b@x.com", source: "web_form" }, { trigger: null });
    const call = await createLead(at(0), { firstName: "C", phone: "(555) 700-0001", source: "missed_call" }, { trigger: null });
    await recordLeadContact(at(10), form1.id, "call", { outcome: "reached" });     // 10 minutes
    await recordLeadContact(at(180), form2.id, "text", { outcome: "sent" });       // 3 hours
    await moveLead(at(200), { leadId: form1.id, stage: "trial_booked" });
    await moveLead(at(300), { leadId: form1.id, stage: "joined" });
    await moveLead(at(300), { leadId: form2.id, stage: "trial_booked" });
    await moveLead(at(400), { leadId: form2.id, stage: "lost", lostReason: "Price" }); // booked a trial, then lost: still counts as a trial

    const r = await leadReport(at(500), 30);
    expect(r.total).toMatchObject({ leads: 3, trial: 2, joined: 1, lost: 1, open: 1 });
    expect(r.bySource.map((s) => [s.label, s.leads, s.trial, s.joined])).toEqual([["Website form", 2, 2, 1], ["Missed call", 1, 0, 0]]);
    expect(r.medianFirstContactMinutes).toBe(95);
    expect(r).toMatchObject({ contacted: 2, contactedWithinHour: 1, neverContacted: 1 });
    expect(call.id).toBeTruthy();
    // A text-back or automated text isn't a person replying.
    const auto = await createLead(at(0), { firstName: "D", email: "d@x.com", source: "web_form" }, { trigger: null });
    await recordLeadContact({ ...at(1), actor: { userId: null, label: "twilio", role: "system" } }, auto.id, "text", { outcome: "sent" });
    expect((await leadReport(at(500), 30)).contacted).toBe(2);
  });

  it("only looks at the chosen period", async () => {
    const ctx = await makeCtx();
    const r30 = await leadReport(ctx, 30), r365 = await leadReport(ctx, 365);
    expect(r365.total.leads).toBeGreaterThanOrEqual(r30.total.leads);
    expect(r30.missedCalls.total).toBeGreaterThan(0);
  });
});

describe("lead results by month", () => {
  it("lists the last six months oldest first, counting each lead in the month it came in", async () => {
    const base = await makeCtx();
    // Far from the seed's dates; gym time zone decides the month.
    const now = new Date("2028-03-10T15:00:00Z");
    const ctx: Ctx = { ...base, actor: { userId: "00000000-0000-4000-8000-0000000000d1", label: "Desk", role: "front_desk" }, now: () => now };
    const on = (iso: string): Ctx => ({ ...ctx, now: () => new Date(iso) });
    const jan = await createLead(on("2028-01-20T15:00:00Z"), { firstName: "J", email: "j@x.com", source: "web_form" }, { trigger: null });
    await recordLeadContact(on("2028-01-20T15:30:00Z"), jan.id, "call", { outcome: "reached" });
    await moveLead(on("2028-01-21T15:00:00Z"), { leadId: jan.id, stage: "joined" });
    await createLead(on("2028-03-02T15:00:00Z"), { firstName: "M", email: "m@x.com", source: "web_form" }, { trigger: null });
    await createLead(on("2027-08-15T15:00:00Z"), { firstName: "Old", email: "o@x.com", source: "web_form" }, { trigger: null });
    const r = await leadReport(ctx, 30);
    expect(r.byMonth.map((m) => m.month)).toEqual(["2027-10", "2027-11", "2027-12", "2028-01", "2028-02", "2028-03"]);
    expect(r.byMonth.find((m) => m.month === "2028-01")).toMatchObject({ leads: 1, trial: 1, joined: 1, medianFirstContactMinutes: 30, label: "Jan 2028" });
    expect(r.byMonth.find((m) => m.month === "2028-03")).toMatchObject({ leads: 1, joined: 0, medianFirstContactMinutes: null });
    expect(r.byMonth.reduce((n, m) => n + m.leads, 0)).toBe(2);
  });
});
