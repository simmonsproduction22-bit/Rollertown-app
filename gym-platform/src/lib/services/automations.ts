/**
 * Create and edit automated sequences. Only triggers the app actually fires
 * can be chosen; templates are checked for unknown placeholders, and the
 * first text in a sequence must tell people how to opt out.
 */
import { z } from "zod";
import type { Automation, AutomationStep } from "@/lib/data/types";
import { checkSteps, isWiredTrigger, type Trigger } from "@/lib/domain/automation-rules";
export { AUTOMATION_VARS, checkSteps, isWiredTrigger, TRIGGERS, type Trigger } from "@/lib/domain/automation-rules";
import { AppError } from "@/lib/result";
import { setAutomationActive, stopAutomationRuns } from "./comms";
import { audit, mustGet, type Ctx } from "./context";

const stepSchema = z.object({
  delay_hours: z.number().int().min(0).max(24 * 120),
  channel: z.enum(["sms", "email"]),
  template: z.string().trim().min(1, "A step has no message").max(640),
});
const schema = z.object({
  id: z.string().uuid().nullable(),
  name: z.string().trim().min(1, "Name the sequence").max(80),
  trigger: z.string().refine(isWiredTrigger, "Pick when it starts"),
  isActive: z.boolean(),
  steps: z.array(stepSchema).min(1, "Add at least one step").max(6),
});

export async function saveAutomation(ctx: Ctx, input: z.input<typeof schema>): Promise<Automation> {
  const a = schema.parse(input);
  const steps = [...a.steps];
  const problem = checkSteps(steps);
  if (problem) throw new AppError(problem, 400, "BAD_STEPS");
  const row = { name: a.name, trigger: a.trigger, is_active: a.isActive, steps };
  if (a.id) {
    const cur = await mustGet(ctx, "automations", a.id);
    const saved = await ctx.store.update("automations", cur.id, row);
    if (cur.is_active && !a.isActive) await stopAutomationRuns(ctx, cur.id, "Sequence paused");
    // Running sequences continue with the new steps; one past its last step finishes.
    for (const run of await ctx.store.list("automation_runs", { where: { automation_id: cur.id, status: "running" } })) {
      if (run.step_index >= steps.length) await ctx.store.update("automation_runs", run.id, { status: "completed", next_run_at: null });
    }
    await audit(ctx, "automation.updated", "automations", cur.id, { name: a.name, steps: steps.length, active: a.isActive });
    return saved;
  }
  const created = await ctx.store.insert("automations", { gym_id: ctx.gym.id, ...row, created_at: ctx.now().toISOString() });
  await audit(ctx, "automation.created", "automations", created.id, { name: a.name });
  return created;
}

/** A sequence that has never run can be deleted; one with history is paused instead. */
export async function deleteAutomation(ctx: Ctx, id: string): Promise<"deleted" | "paused"> {
  const a = await mustGet(ctx, "automations", id);
  const runs = await ctx.store.count("automation_runs", { where: { automation_id: a.id } });
  if (runs) { await setAutomationActive(ctx, a.id, false); return "paused"; }
  await ctx.store.remove("automations", a.id);
  await audit(ctx, "automation.deleted", "automations", a.id, { name: a.name });
  return "deleted";
}

/** Plain starter sequences, added paused so the gym reads them first. No offers or prices. */
export const STARTER_AUTOMATIONS: { name: string; trigger: Trigger; steps: AutomationStep[] }[] = [
  { name: "New lead follow-up", trigger: "lead_created", steps: [
    { delay_hours: 0, channel: "sms", template: "Hi {{first_name}}, thanks for reaching out to {{gym_name}}! Want to come try a free class? Pick a time here: {{link}} Reply STOP to opt out." },
    { delay_hours: 48, channel: "email", template: "Hi {{first_name}}, just checking in. Our beginner classes are a great place to start, and you can book a free trial here: {{link}}" },
    { delay_hours: 120, channel: "sms", template: "Hi {{first_name}}, it's {{gym_name}}. Still want to try a class? Book here: {{link}}" },
  ] },
  { name: "Trial booked", trigger: "trial_booked", steps: [
    { delay_hours: 0, channel: "sms", template: "You're booked, {{first_name}}! Wear comfortable workout clothes and arrive 10 minutes early. Questions? Just reply. {{gym_name}}. Reply STOP to opt out." },
  ] },
  { name: "After the trial", trigger: "trial_attended", steps: [
    { delay_hours: 3, channel: "sms", template: "Great to have you on the mats today, {{first_name}}! Want help picking a membership? Just reply here. {{gym_name}}. Reply STOP to opt out." },
  ] },
];

export async function addStarterAutomations(ctx: Ctx): Promise<number> {
  const existing = await ctx.store.list("automations", { where: { gym_id: ctx.gym.id } });
  let added = 0;
  for (const s of STARTER_AUTOMATIONS) {
    if (existing.some((e) => e.name === s.name)) continue;
    await ctx.store.insert("automations", { gym_id: ctx.gym.id, name: s.name, trigger: s.trigger, steps: s.steps, is_active: false, created_at: ctx.now().toISOString() });
    added++;
  }
  return added;
}
