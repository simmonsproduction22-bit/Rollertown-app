import { z } from "zod";
import { formatCents } from "./money";

/**
 * Membership plans (products of kind "membership"). One schema for the
 * Settings → Memberships editor, its live preview and the service.
 */
export const planSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(2, "Give the plan a name").max(80),
  description: z.string().trim().max(300).optional().default(""),
  priceCents: z.number().int().min(0).max(10_000_000),
  interval: z.enum(["week", "month", "year"]),
  access: z.enum(["unlimited", "capped"]),
  classCredits: z.number().int().min(1).max(100).nullable().default(null),
  contract: z.enum(["month_to_month", "contract"]),
  contractMonths: z.number().int().min(1).max(60).nullable().default(null),
  signupFeeCents: z.number().int().min(0).max(1_000_000).default(0),
  freezeAllowed: z.boolean().default(true),
  freezeMaxDaysYear: z.number().int().min(0).max(365).default(90),
  freezeFeeCents: z.number().int().min(0).max(100_000).default(0),
  familyEligible: z.boolean().default(false),
  siblingDiscountPct: z.number().min(0).max(100).default(0),
  isPublic: z.boolean().default(true),
}).superRefine((p, c) => {
  if (p.access === "capped" && !p.classCredits) c.addIssue({ code: "custom", path: ["classCredits"], message: "Set how many classes the plan includes" });
  if (p.contract === "contract" && !p.contractMonths) c.addIssue({ code: "custom", path: ["contractMonths"], message: "Set the contract length in months" });
});
export type PlanInput = z.input<typeof planSchema>;
export type Plan = z.output<typeof planSchema>;

const per = { week: "week", month: "month", year: "year" } as const;

/** What a member sees: plain lines, used by the live preview and the plan list. */
export function planSummary(p: Pick<Plan, "priceCents" | "interval" | "access" | "classCredits" | "contract" | "contractMonths" | "signupFeeCents" | "freezeAllowed" | "freezeMaxDaysYear" | "freezeFeeCents">): string[] {
  const lines = [`${formatCents(p.priceCents)} every ${per[p.interval]}`];
  lines.push(p.access === "unlimited" ? "Unlimited classes" : `${p.classCredits ?? 0} classes per ${per[p.interval]}`);
  lines.push(p.contract === "contract" && p.contractMonths ? `${p.contractMonths}-month commitment` : "Month to month: cancel any time");
  lines.push(p.signupFeeCents > 0 ? `${formatCents(p.signupFeeCents)} signup fee on the first charge` : "No signup fee");
  lines.push(!p.freezeAllowed ? "No holds" : `Holds up to ${p.freezeMaxDaysYear} days a year${p.freezeFeeCents ? `, ${formatCents(p.freezeFeeCents)} per hold` : ", free"}`);
  return lines;
}

/** First charge when someone signs up: price + signup fee. */
export function firstChargeCents(p: { priceCents: number; signupFeeCents: number }): number {
  return p.priceCents + p.signupFeeCents;
}

/** Product row → editor values. */
export function planFromProduct(pr: { id: string; name: string; description: string | null; price_cents: number; interval: "week" | "month" | "year" | null; unlimited_classes: boolean; class_credits: number | null; contract_months: number | null; signup_fee_cents: number; freeze_allowed: boolean; freeze_max_days_year: number; freeze_fee_cents: number; family_eligible: boolean; sibling_discount_bps: number; is_public: boolean }): Plan {
  return {
    id: pr.id, name: pr.name, description: pr.description ?? "", priceCents: pr.price_cents, interval: pr.interval ?? "month",
    access: pr.unlimited_classes || !pr.class_credits ? "unlimited" : "capped", classCredits: pr.class_credits,
    contract: pr.contract_months ? "contract" : "month_to_month", contractMonths: pr.contract_months, signupFeeCents: pr.signup_fee_cents,
    freezeAllowed: pr.freeze_allowed, freezeMaxDaysYear: pr.freeze_max_days_year, freezeFeeCents: pr.freeze_fee_cents,
    familyEligible: pr.family_eligible, siblingDiscountPct: pr.sibling_discount_bps / 100, isPublic: pr.is_public,
  };
}

/** Under a minimum-term contract until this date (YYYY-MM-DD), or null. */
export function contractEndsOn(startedOn: string, contractMonths: number | null): string | null {
  if (!contractMonths) return null;
  const d = new Date(`${startedOn}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + contractMonths);
  return d.toISOString().slice(0, 10);
}
