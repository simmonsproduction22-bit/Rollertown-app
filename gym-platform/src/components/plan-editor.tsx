"use client";
import { useState } from "react";
import { firstChargeCents, planSummary, type Plan } from "@/lib/domain/plans";
import { formatCents } from "@/lib/domain/money";

const toCents = (v: string) => Math.max(0, Math.round(Number(v.replace(/[$,]/g, "") || "0") * 100));
const dollars = (c: number) => (c / 100).toFixed(2);

/** Create / edit a membership plan with a live preview of what members will see. */
export function PlanEditor({ initial, action }: { initial: Plan | null; action: (f: FormData) => void | Promise<void> }) {
  const [p, setP] = useState<Plan>(initial ?? {
    name: "", description: "", priceCents: 15000, interval: "month", access: "unlimited", classCredits: 8, contract: "month_to_month", contractMonths: 12,
    signupFeeCents: 0, freezeAllowed: true, freezeMaxDaysYear: 90, freezeFeeCents: 0, familyEligible: false, siblingDiscountPct: 0, isPublic: true,
  });
  const set = <K extends keyof Plan>(k: K, v: Plan[K]) => setP((x) => ({ ...x, [k]: v }));
  const lines = planSummary({ ...p, classCredits: p.classCredits ?? 0 });

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <form action={action} className="grid gap-3 sm:grid-cols-2 lg:col-span-3">
        {p.id && <input type="hidden" name="id" value={p.id} />}
        <label className="label sm:col-span-2">Plan name<input name="name" required minLength={2} maxLength={80} className="input mt-1" value={p.name} onChange={(e) => set("name", e.target.value)} placeholder="Unlimited Adult" /></label>
        <label className="label">Price ($)<input name="price" inputMode="decimal" required className="input mt-1" value={dollars(p.priceCents)} onChange={(e) => set("priceCents", toCents(e.target.value))} /></label>
        <label className="label">Billed every<select name="interval" className="input mt-1" value={p.interval} onChange={(e) => set("interval", e.target.value as Plan["interval"])}><option value="week">Week</option><option value="month">Month</option><option value="year">Year</option></select></label>

        <fieldset className="sm:col-span-2"><legend className="label">Class access</legend>
          <div className="mt-1 flex flex-wrap gap-4 text-sm">
            <label className="flex min-h-11 items-center gap-2"><input type="radio" name="access" value="unlimited" checked={p.access === "unlimited"} onChange={() => set("access", "unlimited")} /> Unlimited</label>
            <label className="flex min-h-11 items-center gap-2"><input type="radio" name="access" value="capped" checked={p.access === "capped"} onChange={() => set("access", "capped")} /> Limited to
              <input name="classCredits" type="number" min={1} max={100} className="input w-20" value={p.classCredits ?? ""} disabled={p.access !== "capped"} onChange={(e) => set("classCredits", e.target.value ? Number(e.target.value) : null)} aria-label="Classes per period" /> classes per {p.interval}</label>
          </div>
        </fieldset>

        <fieldset className="sm:col-span-2"><legend className="label">Commitment</legend>
          <div className="mt-1 flex flex-wrap gap-4 text-sm">
            <label className="flex min-h-11 items-center gap-2"><input type="radio" name="contract" value="month_to_month" checked={p.contract === "month_to_month"} onChange={() => set("contract", "month_to_month")} /> Month to month</label>
            <label className="flex min-h-11 items-center gap-2"><input type="radio" name="contract" value="contract" checked={p.contract === "contract"} onChange={() => set("contract", "contract")} /> Contract for
              <input name="contractMonths" type="number" min={1} max={60} className="input w-20" value={p.contractMonths ?? ""} disabled={p.contract !== "contract"} onChange={(e) => set("contractMonths", e.target.value ? Number(e.target.value) : null)} aria-label="Contract months" /> months</label>
          </div>
        </fieldset>

        <label className="label">Signup fee ($)<input name="signupFee" inputMode="decimal" className="input mt-1" value={dollars(p.signupFeeCents)} onChange={(e) => set("signupFeeCents", toCents(e.target.value))} /></label>
        <label className="flex min-h-11 items-center gap-2 self-end text-sm"><input type="checkbox" name="isPublic" checked={p.isPublic} onChange={(e) => set("isPublic", e.target.checked)} /> Show on public page</label>

        <fieldset className="rounded-lg border border-line p-3 sm:col-span-2"><legend className="label px-1">Holds (freeze)</legend>
          <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" name="freezeAllowed" checked={p.freezeAllowed} onChange={(e) => set("freezeAllowed", e.target.checked)} /> Members can put this plan on hold</label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="label">Most hold days per year<input name="freezeMaxDaysYear" type="number" min={0} max={365} className="input mt-1" value={p.freezeMaxDaysYear} disabled={!p.freezeAllowed} onChange={(e) => set("freezeMaxDaysYear", Number(e.target.value))} /></label>
            <label className="label">Fee per hold ($)<input name="freezeFee" inputMode="decimal" className="input mt-1" value={dollars(p.freezeFeeCents)} disabled={!p.freezeAllowed} onChange={(e) => set("freezeFeeCents", toCents(e.target.value))} /></label>
          </div>
        </fieldset>

        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" name="familyEligible" checked={p.familyEligible} onChange={(e) => set("familyEligible", e.target.checked)} /> Family plan (sibling discount)</label>
        <label className="label">Sibling discount (%)<input name="siblingDiscountPct" type="number" min={0} max={100} className="input mt-1" value={p.siblingDiscountPct} disabled={!p.familyEligible} onChange={(e) => set("siblingDiscountPct", Number(e.target.value))} /></label>
        <label className="label sm:col-span-2">Description (optional)<input name="description" maxLength={300} className="input mt-1" value={p.description} onChange={(e) => set("description", e.target.value)} /></label>
        <div className="sm:col-span-2"><button className="min-h-11 rounded-lg bg-brand px-5 text-sm font-semibold text-brand-fg">{p.id ? "Save changes" : "Create plan"}</button></div>
      </form>

      <aside className="lg:col-span-2" aria-live="polite">
        <div className="label mb-2">Preview: what members see</div>
        <div className="rounded-2xl border border-line bg-surface p-5">
          <div className="text-lg font-bold">{p.name || "Plan name"}</div>
          <div className="mt-1 text-3xl font-black tabular-nums">{formatCents(p.priceCents)}<span className="text-base font-medium text-muted">/{p.interval}</span></div>
          {p.description && <p className="mt-2 text-sm text-muted">{p.description}</p>}
          <ul className="mt-3 space-y-1 text-sm">{lines.map((l) => <li key={l}>• {l}</li>)}</ul>
          <div className="mt-4 rounded-lg bg-raised p-3 text-sm">First charge today: <strong className="tabular-nums">{formatCents(firstChargeCents(p))}</strong></div>
        </div>
      </aside>
    </div>
  );
}
