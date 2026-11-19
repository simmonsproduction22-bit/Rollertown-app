import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const sent = vi.hoisted(() => ({ sms: [] as { to: string; body: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, body: string) => { sent.sms.push({ to, body }); return { providerId: "mock", status: "sent" }; }) }));
vi.mock("@/lib/messaging/email", () => ({ emailProvider: () => ({ name: "mock", send: vi.fn(async () => ({ id: "mock", status: "sent" })) }), render: (t: string, v: Record<string, string>) => t.replace(/\{\{\s*(\w+)\s*\}\}/g, (w, k) => v[k] ?? w) }));
import { addStarterAutomations, checkSteps, deleteAutomation, saveAutomation, STARTER_AUTOMATIONS, TRIGGERS } from "@/lib/services/automations";
import { createLead, runAutomationStep, setAutomationActive } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { makeCtx } from "./helpers";

const mine = (ctx: Ctx) => ctx.store.list("automations", { where: { gym_id: ctx.gym.id } });
const sms = (template: string, delay_hours = 0) => ({ delay_hours, channel: "sms" as const, template });
beforeEach(() => { sent.sms.length = 0; });

describe("checking steps", () => {
  it("catches the mistakes a gym owner makes typing templates", () => {
    expect(checkSteps([sms("Hi {{first_name}} Reply STOP")])).toBeNull();
    expect(checkSteps([sms("Hi {{firstname}} Reply STOP")])).toMatch(/unknown placeholder \{\{firstname\}\}/);
    expect(checkSteps([sms("Hi {first_name} Reply STOP")])).toMatch(/double braces/);
    expect(checkSteps([sms("Hi {{first_name}}, come try a class!")])).toMatch(/opt out/);
    expect(checkSteps([sms("Reply STOP", 48), sms("again", 24)])).toMatch(/earlier than step 1/);
    // An email-only sequence needs no STOP line.
    expect(checkSteps([{ delay_hours: 0, channel: "email", template: "Hi {{first_name}}" }])).toBeNull();
  });
  it("starter sequences pass their own checks and only use triggers the app fires", () => {
    for (const s of STARTER_AUTOMATIONS) {
      expect(checkSteps(s.steps), s.name).toBeNull();
      expect(Object.keys(TRIGGERS)).toContain(s.trigger);
      expect(s.steps.map((x) => x.template).join(" ")).not.toMatch(/\$\d/);
    }
  });
});

describe("saving sequences", () => {
  it("creates one that new leads go through, and refuses triggers that never fire", async () => {
    const ctx = await makeCtx();
    for (const a of await mine(ctx)) await ctx.store.update("automations", a.id, { is_active: false });
    await expect(saveAutomation(ctx, { id: null, name: "Bad", trigger: "inactive", isActive: true, steps: [sms("Reply STOP")] })).rejects.toThrow(/Pick when it starts/);
    const a = await saveAutomation(ctx, { id: null, name: "Welcome", trigger: "lead_created", isActive: true, steps: [sms("Hi {{first_name}}, welcome to {{gym_name}}. Reply STOP to opt out.")] });
    const lead = await createLead(ctx, { firstName: "Tess", phone: "(555) 404-1212", source: "manual" });
    const runs = await ctx.store.list("automation_runs", { where: { automation_id: a.id, lead_id: lead.id } });
    expect(runs).toHaveLength(1);
    // Sending is off in tests, so the first text is recorded (not sent) with the names filled in.
    const msgs = await ctx.store.list("messages", { where: { gym_id: ctx.gym.id, automation_id: a.id } });
    expect(msgs.map((m) => m.body)).toEqual([`Hi Tess, welcome to ${ctx.gym.name}. Reply STOP to opt out.`]);
  });

  it("shortening a sequence finishes people already past the new last step", async () => {
    const ctx = await makeCtx();
    const a = await saveAutomation(ctx, { id: null, name: "Two step", trigger: "lead_created", isActive: false, steps: [sms("one STOP"), sms("two", 24), sms("three", 48)] });
    const lead = await createLead(ctx, { firstName: "Ann", email: "ann@example.com", source: "manual" }, { trigger: null });
    const run = await ctx.store.insert("automation_runs", { gym_id: ctx.gym.id, automation_id: a.id, lead_id: lead.id, member_id: null, step_index: 2, status: "running", next_run_at: ctx.now().toISOString(), created_at: ctx.now().toISOString() });
    await saveAutomation(ctx, { id: a.id, name: "Two step", trigger: "lead_created", isActive: true, steps: [sms("one STOP"), sms("two", 24)] });
    expect((await ctx.store.get("automation_runs", run.id))!.status).toBe("completed");
    // And a run that reaches a missing step any other way also finishes instead of hanging.
    const run2 = await ctx.store.insert("automation_runs", { gym_id: ctx.gym.id, automation_id: a.id, lead_id: lead.id, member_id: null, step_index: 5, status: "running", next_run_at: ctx.now().toISOString(), created_at: ctx.now().toISOString() });
    await runAutomationStep(ctx, run2.id);
    expect((await ctx.store.get("automation_runs", run2.id))!.status).toBe("completed");
  });

  it("deletes a sequence nobody has been through, pauses one with history", async () => {
    const ctx = await makeCtx();
    const fresh = await saveAutomation(ctx, { id: null, name: "Unused", trigger: "trial_booked", isActive: true, steps: [sms("x STOP")] });
    expect(await deleteAutomation(ctx, fresh.id)).toBe("deleted");
    expect(await ctx.store.get("automations", fresh.id)).toBeNull();
    const used = (await ctx.store.list("automation_runs", { where: { gym_id: ctx.gym.id } }))[0];
    expect(await deleteAutomation(ctx, used.automation_id)).toBe("paused");
    expect((await ctx.store.get("automations", used.automation_id))!.is_active).toBe(false);
  });

  it("adds starter sequences paused, once", async () => {
    const ctx = await makeCtx();
    const before = (await mine(ctx)).filter((a) => STARTER_AUTOMATIONS.some((s) => s.name === a.name)).length; // the demo already has "Trial booked"
    expect(await addStarterAutomations(ctx)).toBe(3 - before);
    expect(await addStarterAutomations(ctx)).toBe(0);
    const added = (await mine(ctx)).filter((a) => STARTER_AUTOMATIONS.some((s) => s.name === a.name));
    expect(added).toHaveLength(3);
    expect(added.filter((a) => a.created_at === ctx.now().toISOString()).every((a) => !a.is_active)).toBe(true);
  });

  it("pausing a sequence stops it for people already in it", async () => {
    const ctx = await makeCtx();
    const a = await saveAutomation(ctx, { id: null, name: "Nurture", trigger: "lead_created", isActive: true, steps: [sms("hi STOP", 24), sms("again", 48)] });
    const lead = await createLead(ctx, { firstName: "Pat", phone: "(555) 404-3333", source: "web_form" });
    const [run] = await ctx.store.list("automation_runs", { where: { automation_id: a.id, lead_id: lead.id } });
    await setAutomationActive(ctx, a.id, false);
    expect((await ctx.store.get("automation_runs", run.id))!).toMatchObject({ status: "stopped", last_error: "Sequence paused" });
    // Even a run that slipped through sends nothing once the sequence is off.
    const stray = await ctx.store.insert("automation_runs", { ...run, id: undefined as unknown as string, status: "running", next_run_at: ctx.now().toISOString() });
    await runAutomationStep(ctx, stray.id);
    expect(await ctx.store.count("messages", { where: { automation_id: a.id } })).toBe(0);
    expect((await ctx.store.get("automation_runs", stray.id))!.status).toBe("stopped");
  });
});
