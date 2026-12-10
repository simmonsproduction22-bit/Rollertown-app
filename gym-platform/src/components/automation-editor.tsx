"use client";
import Link from "next/link";
import { useActionState, useEffect, useState } from "react";
import type { Automation, AutomationStep } from "@/lib/data/types";
import { checkSteps, isWiredTrigger, TRIGGERS } from "@/lib/domain/automation-rules";

type Row = { wait: string; unit: "hours" | "days"; channel: "sms" | "email"; template: string };
const toRow = (s: AutomationStep): Row => {
  const days = s.delay_hours > 0 && s.delay_hours % 24 === 0;
  return { wait: String(days ? s.delay_hours / 24 : s.delay_hours), unit: days ? "days" : "hours", channel: s.channel, template: s.template };
};
const blank: Row = { wait: "", unit: "hours", channel: "sms", template: "" };
const toSteps = (rows: Row[]): AutomationStep[] => rows.filter((r) => r.template.trim()).map((r) => ({ delay_hours: Math.round(Number(r.wait || 0) * (r.unit === "days" ? 24 : 1)), channel: r.channel, template: r.template.trim() }));

/**
 * Edit a sequence. Checks run as you type; the server checks again on save and
 * an error keeps everything you typed.
 */
export function AutomationEditor({ a, action, deleteAction }: { a: Automation | null; action: (prev: { error?: string }, f: FormData) => Promise<{ error?: string }>; deleteAction: (f: FormData) => void | Promise<void> }) {
  const [state, formAction, pending] = useActionState(action, {});
  // The server's error shows until the next edit.
  const [serverErr, setServerErr] = useState<string | null>(null);
  useEffect(() => setServerErr(state.error ?? null), [state]);
  const start = a?.steps.length ? a.steps.map(toRow) : [{ ...blank, wait: "0", template: "Hi {{first_name}}, thanks for reaching out to {{gym_name}}! Reply STOP to opt out." }];
  const [rows, setRows] = useState<Row[]>(Array.from({ length: 6 }, (_, i) => start[i] ?? blank));
  // Controlled, because React resets uncontrolled fields after a form action, and a failed save must keep them.
  const [name, setName] = useState(a?.name ?? "");
  const [trigger, setTrigger] = useState<string>(a && isWiredTrigger(a.trigger) ? a.trigger : "lead_created");
  const [active, setActive] = useState(a?.is_active ?? false);
  const set = (i: number, patch: Partial<Row>) => { setServerErr(null); setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x))); };
  const steps = toSteps(rows);
  const live = steps.length ? checkSteps(steps) : "Add at least one step.";

  return (
    <section className="mb-4 rounded-xl border border-line bg-surface p-4 sm:p-5">
      <div className="mb-3 flex items-center justify-between gap-2"><h2 className="text-base font-semibold">{a ? `Edit: ${a.name}` : "New sequence"}</h2><Link href="/app/messages?tab=automations" className="text-sm underline">Close</Link></div>
      <form data-noguard action={formAction} className="space-y-3 text-sm" id="automation-editor">
        <input type="hidden" name="id" value={a?.id ?? ""} />
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="block"><span className="label">Name</span><input name="name" value={name} onChange={(e) => { setServerErr(null); setName(e.target.value); }} required maxLength={80} className="input" /></label>
          <label className="block"><span className="label">Starts when</span>
            <select name="trigger" value={trigger} onChange={(e) => setTrigger(e.target.value)} className="input">{Object.entries(TRIGGERS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          </label>
        </div>
        {trigger === "missed_call" && <p className="text-xs text-warn">If missed-call text-back is on, the caller already gets a text right away. Start this sequence later (for example day 1) so they don&apos;t get two at once.</p>}
        <p className="text-xs text-muted">Waits count from when the sequence starts. Use {"{{first_name}}"}, {"{{gym_name}}"} and {"{{link}}"} (your public gym page). The first text must say how to opt out. Leave a message empty to drop that step.</p>
        {rows.map((r, i) => (
          <fieldset key={i} className="rounded-lg border border-line p-2">
            <legend className="px-1 text-xs font-semibold text-muted">Step {i + 1}</legend>
            <div className="mb-2 flex flex-wrap items-end gap-2">
              <label className="block"><span className="label">Wait</span><input type="number" min={0} step="any" name={`step_${i}_delay`} value={r.wait} onChange={(e) => set(i, { wait: e.target.value })} className="input w-24" /></label>
              <select name={`step_${i}_unit`} value={r.unit} onChange={(e) => set(i, { unit: e.target.value as Row["unit"] })} className="input w-28" aria-label={`Step ${i + 1} wait unit`}><option value="hours">hours</option><option value="days">days</option></select>
              <select name={`step_${i}_channel`} value={r.channel} onChange={(e) => set(i, { channel: e.target.value as Row["channel"] })} className="input w-28" aria-label={`Step ${i + 1} channel`}><option value="sms">Text</option><option value="email">Email</option></select>
              {r.channel === "sms" && r.template && <span className="text-xs text-muted">{r.template.length} characters{r.template.length > 160 ? " (sends as more than one text)" : ""}</span>}
            </div>
            <textarea name={`step_${i}_template`} rows={2} maxLength={640} value={r.template} onChange={(e) => set(i, { template: e.target.value })} className="input py-2" aria-label={`Step ${i + 1} message`} />
          </fieldset>
        ))}
        <label className="flex items-center gap-2"><input type="checkbox" name="is_active" checked={active} onChange={(e) => setActive(e.target.checked)} /> Turn on now (new leads start it right away)</label>
        <p className="text-xs text-muted">Editing a sequence changes it for people already in it from their next step on. Pausing ends it for everyone in it now.</p>
        {(serverErr || live) && <p role="alert" className="text-sm text-bad" data-editor-error>{serverErr ?? live}</p>}
        <button disabled={pending} className="min-h-11 rounded-lg bg-brand px-4 text-sm font-semibold text-brand-fg disabled:opacity-60">{pending ? "Saving…" : "Save sequence"}</button>
      </form>
      {a && <form data-noguard action={deleteAction} className="mt-3"><input type="hidden" name="id" value={a.id} /><button className="text-xs text-bad underline">Delete (pauses it instead if anyone has been through it)</button></form>}
    </section>
  );
}
