import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { bookClass } from "@/lib/services/bookings";
import { checkIn } from "@/lib/services/checkin";
import { createLead, moveLead } from "@/lib/services/comms";
import { markTrialAttended } from "@/lib/services/leads";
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
});
