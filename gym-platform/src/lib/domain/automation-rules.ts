/**
 * Rules for automated sequences, shared by the server and the editor in the
 * browser (no server imports here).
 */
import type { AutomationStep } from "@/lib/data/types";

/** Triggers wired to startAutomations() somewhere in the app. */
export const TRIGGERS = {
  lead_created: "A new lead comes in (form, manual, API)",
  missed_call: "Someone new calls and nobody answers",
  trial_booked: "A lead books a trial",
  trial_attended: "A lead is marked trial done",
  alumni_created: "A member becomes alumni (cancelled)",
} as const;
export type Trigger = keyof typeof TRIGGERS;
export const isWiredTrigger = (t: string): t is Trigger => t in TRIGGERS;
export const AUTOMATION_VARS = ["first_name", "gym_name", "link"] as const;

export function checkSteps(steps: AutomationStep[]): string | null {
  for (const [i, st] of steps.entries()) {
    const bad = [...st.template.matchAll(/\{\{\s*([a-z_]+)\s*\}\}|\{\s*([a-z_]+)\s*\}/gi)].map((m) => (m[1] ?? m[2]).toLowerCase()).filter((v) => !(AUTOMATION_VARS as readonly string[]).includes(v));
    if (bad.length) return `Step ${i + 1}: unknown placeholder {{${bad[0]}}}. Use {{first_name}}, {{gym_name}} or {{link}}.`;
    if (/\{(?!\{)\s*(first_name|gym_name|link)\s*\}(?!\})/i.test(st.template)) return `Step ${i + 1}: use double braces, e.g. {{first_name}}.`;
  }
  const firstSms = steps.find((s) => s.channel === "sms");
  if (firstSms && !/\bstop\b/i.test(firstSms.template)) return 'The first text in a sequence must say how to opt out, e.g. "Reply STOP to opt out."';
  for (let i = 1; i < steps.length; i++) if (steps[i].delay_hours < steps[i - 1].delay_hours) return `Step ${i + 1} is set earlier than step ${i}. Delays count from the start.`;
  return null;
}
