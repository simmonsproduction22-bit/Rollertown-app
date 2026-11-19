import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { bookClass } from "@/lib/services/bookings";
import { checkIn } from "@/lib/services/checkin";
import { grantProduct } from "@/lib/services/checkout";
import { createLead, moveLead } from "@/lib/services/comms";
import { bookLeadTrial, followUpQueue, markTrialAttended, trialClassOptions } from "@/lib/services/leads";
import { recordLeadContact } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { makeCtx, NOW } from "./helpers";

const runs = async (ctx: Ctx, leadId: string) => {
  const autos = await ctx.store.list("automations", { where: { gym_id: ctx.gym.id } });
  const name = (id: string) => autos.find((a) => a.id === id)!.trigger;
  return (await ctx.store.list("automation_runs", { where: { lead_id: leadId } })).map((r) => `${name(r.automation_id)}:${r.status}`).sort();
};

describe("trial flow", () => {
  it("booking a trial ends the 'come try a class' sequence and starts the trial one", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Noa", email: "noa@example.com", source: "web_form" });
    expect(await runs(ctx, lead.id)).toEqual(["lead_created:running"]);
    await moveLead(ctx, { leadId: lead.id, stage: "trial_booked" });
    expect(await runs(ctx, lead.id)).toEqual(["lead_created:stopped", "trial_booked:completed"]);
  });

  it("checking in to a booked trial moves the lead to trial done and starts the after-trial sequence", async () => {
    const base = await makeCtx();
    // Waivers are covered elsewhere; this is about the lead.
    const ctx: Ctx = { ...base, gym: { ...base.gym, settings: { ...base.gym.settings, booking: { ...base.gym.settings.booking, require_waiver: false } } } };
    const types = await ctx.store.list("class_types");
    const adult = new Set(types.filter((t) => !t.is_kids && t.allow_trial).map((t) => t.id));
    const s = (await ctx.store.list("class_sessions", { order: { column: "starts_at" } })).find((x) => adult.has(x.class_type_id) && new Date(x.starts_at) > NOW)!;
    const m = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Ira", last_name: "Bell", email: "ira@example.com", status: "lead", created_at: NOW.toISOString() });
    await bookClass(ctx, { sessionId: s.id, memberId: m.id, trial: true, source: "public_page" });
    const lead = await createLead(ctx, { firstName: "Ira", lastName: "Bell", email: "ira@example.com", source: "public_page" }, { trigger: null });
    await ctx.store.update("leads", lead.id, { member_id: m.id });
    await moveLead(ctx, { leadId: lead.id, stage: "trial_booked" });

    const atClass = { ...ctx, now: () => new Date(new Date(s.starts_at).getTime() - 10 * 60_000) };
    const r = await checkIn(atClass, { memberId: m.id, method: "staff" });
    expect(r.trialAttended).toBe(true);
    await markTrialAttended(atClass, m.id);
    expect((await ctx.store.get("leads", lead.id))!.stage).toBe("trial_done");
    expect(await runs(ctx, lead.id)).toContain("trial_attended:running");
    // A second visit isn't a trial any more.
    expect(await markTrialAttended(atClass, m.id)).toBeNull();
  });

  it("buying a membership marks their lead joined and ends the sequence", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Joy", email: "joy@example.com", phone: "(555) 610-0001", source: "web_form" });
    // They walk in and are set up as a member by email, without anyone linking the lead.
    const m = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Joy", last_name: "Park", email: "Joy@Example.com", status: "lead", created_at: NOW.toISOString() });
    const product = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "membership" } }))[0];
    const txn = (await ctx.store.list("transactions", { where: { gym_id: ctx.gym.id } })).find((t) => !t.membership_id)!;
    await grantProduct(ctx, { member: m, product, txn, recurringCents: product.price_cents, quantity: 1, discountBps: 0 });
    const after = (await ctx.store.get("leads", lead.id))!;
    expect(after).toMatchObject({ stage: "joined", member_id: m.id });
    expect(await runs(ctx, lead.id)).toEqual(["lead_created:stopped"]);
  });

  it("a parent buying a membership doesn't close their child's lead on the same phone", async () => {
    const ctx = await makeCtx();
    const kid = await createLead(ctx, { firstName: "Milo", phone: "(555) 610-0002", source: "web_form", interest: "Kids BJJ" }, { trigger: null });
    const parent = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Dana", last_name: "Ruiz", email: "dana.r@example.com", phone: "+15556100002", status: "lead", created_at: NOW.toISOString() });
    const product = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "membership" } }))[0];
    const txn = (await ctx.store.list("transactions", { where: { gym_id: ctx.gym.id } })).find((t) => !t.membership_id)!;
    await grantProduct(ctx, { member: parent, product, txn, recurringCents: product.price_cents, quantity: 1, discountBps: 0 });
    expect((await ctx.store.get("leads", kid.id))!.stage).toBe("new");
  });
});

describe("staff book a trial from the lead page", () => {
  it("makes their member record, books without a waiver yet, moves the lead, and can move the trial to another class", async () => {
    const ctx = await makeCtx();
    expect(ctx.gym.settings.booking.require_waiver).toBe(true);
    const lead = await createLead(ctx, { firstName: "Ivo", lastName: "Kern", phone: "(555) 300-7000", source: "missed_call" }, { trigger: null });
    const options = await trialClassOptions(ctx);
    expect(options.length).toBeGreaterThan(1);
    const r = await bookLeadTrial(ctx, { leadId: lead.id, sessionId: options[0].id });
    expect(r.lead).toMatchObject({ stage: "trial_booked", trial_session_id: options[0].id });
    const member = (await ctx.store.get("members", r.lead.member_id!))!;
    expect(member).toMatchObject({ first_name: "Ivo", last_name: "Kern", phone: "+15553007000", email: null, status: "trial" });
    const first = await ctx.store.first("class_bookings", { where: { member_id: member.id, session_id: options[0].id } });
    expect(first).toMatchObject({ is_trial: true, source: "front_desk" });
    await expect(bookLeadTrial(ctx, { leadId: lead.id, sessionId: options[0].id })).rejects.toThrow(/already booked into that class/);
    // Moving it: the first booking is cancelled, the new one is the trial.
    await bookLeadTrial(ctx, { leadId: lead.id, sessionId: options[1].id });
    const bookings = await ctx.store.list("class_bookings", { where: { member_id: member.id } });
    expect(bookings.map((b) => `${b.session_id === options[0].id ? "first" : "second"}:${b.status}`).sort()).toEqual(["first:cancelled", "second:" + (options[1].full ? "waitlisted" : "booked")]);
    expect((await ctx.store.get("leads", lead.id))?.trial_session_id).toBe(options[1].id);
    const notes = (await ctx.store.list("lead_activities", { where: { lead_id: lead.id, kind: "note" } })).map((a) => a.body);
    expect(notes.some((n) => n?.startsWith("Booked a trial:"))).toBe(true);
    expect(notes.some((n) => n?.startsWith("Moved their trial to"))).toBe(true);
    // One member record, however many times they're booked.
    expect(await ctx.store.count("members", { where: { gym_id: ctx.gym.id, phone: "+15553007000" } })).toBe(1);
  });
  it("needs a name, and an open lead", async () => {
    const ctx = await makeCtx();
    const [opt] = await trialClassOptions(ctx);
    const unknown = await createLead(ctx, { firstName: "Unknown", phone: "(555) 300-7001", source: "missed_call" }, { trigger: null });
    await expect(bookLeadTrial(ctx, { leadId: unknown.id, sessionId: opt.id })).rejects.toThrow(/first name/);
    const lost = await createLead(ctx, { firstName: "Pat", email: "pat.l@example.com", source: "manual" }, { trigger: null });
    await moveLead(ctx, { leadId: lost.id, stage: "lost", lostReason: "Price" });
    await expect(bookLeadTrial(ctx, { leadId: lost.id, sessionId: opt.id })).rejects.toThrow(/closed/);
  });
});

describe("trial no-shows", () => {
  it("a trial lead still 'booked' an hour after their class comes back on the to-do list until someone contacts them", async () => {
    const ctx = await makeCtx();
    const lead = await createLead(ctx, { firstName: "Rae", email: "rae@example.com", source: "manual" }, { trigger: null });
    await recordLeadContact(ctx, lead.id, "call", { outcome: "reached" });
    const [opt] = await trialClassOptions(ctx);
    await bookLeadTrial(ctx, { leadId: lead.id, sessionId: opt.id });
    const start = (await ctx.store.get("class_sessions", opt.id))!.starts_at;
    const at = (ms: number): Ctx => ({ ...ctx, now: () => new Date(new Date(start).getTime() + ms) });
    const reason = async (c: Ctx) => (await followUpQueue(c)).find((i) => i.lead.id === lead.id)?.reason;
    expect(await reason(at(-60_000))).toBeUndefined();
    expect(await reason(at(30 * 60_000))).toBeUndefined();
    expect(await reason(at(2 * 3_600_000))).toBe("missed_trial");
    await recordLeadContact(at(3 * 3_600_000), lead.id, "call", { outcome: "no_answer" });
    expect(await reason(at(4 * 3_600_000))).toBeUndefined();
  });
});
