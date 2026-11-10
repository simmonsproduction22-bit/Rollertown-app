import { planSchema, type PlanInput } from "@/lib/domain/plans";
import type { Product } from "@/lib/data/types";
import { AppError } from "@/lib/result";
import { audit, mustGet, type Ctx } from "./context";

/**
 * Settings → Memberships: the one place membership plans are created and
 * edited. Selling stays the one-tap Charge on the member profile and /m/pay
 * (purchaseProduct). CSV import creates the same kind of row.
 * Editing a plan changes it for new signups; existing memberships keep the
 * price they signed up at (memberships.price_cents).
 */
export async function savePlan(ctx: Ctx, input: PlanInput): Promise<Product> {
  const p = planSchema.parse(input);
  const row = {
    kind: "membership" as const, name: p.name, description: p.description || null, price_cents: p.priceCents, interval: p.interval,
    unlimited_classes: p.access === "unlimited", class_credits: p.access === "capped" ? p.classCredits : null,
    contract_months: p.contract === "contract" ? p.contractMonths : null, signup_fee_cents: p.signupFeeCents,
    freeze_allowed: p.freezeAllowed, freeze_max_days_year: p.freezeAllowed ? p.freezeMaxDaysYear : 0, freeze_fee_cents: p.freezeAllowed ? p.freezeFeeCents : 0,
    family_eligible: p.familyEligible, sibling_discount_bps: p.familyEligible ? Math.round(p.siblingDiscountPct * 100) : 0, is_public: p.isPublic,
  };
  const dupe = (await ctx.store.list("products", { where: { gym_id: ctx.gym.id, kind: "membership" } })).find((x) => x.is_active && x.name.toLowerCase() === p.name.toLowerCase() && x.id !== p.id);
  if (dupe) throw new AppError(`There's already a plan called ${dupe.name}.`);
  if (p.id) {
    const cur = await mustGet(ctx, "products", p.id);
    if (cur.kind !== "membership") throw new AppError("That isn't a membership plan.");
    // A Stripe Price is immutable: clear it so a new one is created at the next subscription.
    const priceChanged = cur.price_cents !== row.price_cents || cur.interval !== row.interval;
    const saved = await ctx.store.update("products", cur.id, { ...row, ...(priceChanged ? { stripe_price_id: null } : {}) });
    await audit(ctx, "plan.updated", "products", cur.id, { name: row.name, price_cents: row.price_cents, interval: row.interval });
    return saved;
  }
  const saved = await ctx.store.insert("products", { ...row, gym_id: ctx.gym.id, coach_id: null, is_active: true, created_at: ctx.now().toISOString() });
  await audit(ctx, "plan.created", "products", saved.id, { name: row.name, price_cents: row.price_cents, interval: row.interval });
  return saved;
}

/** Hide a plan from sale. Members already on it keep it. */
export async function setPlanActive(ctx: Ctx, productId: string, active: boolean): Promise<Product> {
  const cur = await mustGet(ctx, "products", productId);
  if (cur.kind !== "membership") throw new AppError("That isn't a membership plan.");
  const saved = await ctx.store.update("products", cur.id, { is_active: active });
  await audit(ctx, active ? "plan.reactivated" : "plan.archived", "products", cur.id, {});
  return saved;
}

