import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { isDemoMode } from "@/lib/env";
import { payments } from "@/lib/payments/stripe";
import { findGuest, hasPaymentOnFile } from "@/lib/services/public-checkout";
import { withParam } from "@/lib/ctx";
import { makeCtx } from "./helpers";

afterEach(() => vi.unstubAllEnvs());

describe("an email typed into a public form is not proof of identity", () => {
  it("says whether the person was just created or was already on file", async () => {
    const ctx = await makeCtx();
    const first = await findGuest(ctx, { name: "New Person", email: "new.person@example.com", phone: "" });
    expect(first.created).toBe(true);
    expect(await hasPaymentOnFile(ctx, first.member)).toBe(false);
    const again = await findGuest(ctx, { name: "Someone Else", email: "new.person@example.com", phone: "" });
    expect(again).toMatchObject({ created: false, member: { id: first.member.id, first_name: "New" } });
  });

  it("knows when a charge could land on a saved card", async () => {
    const ctx = await makeCtx();
    const { member } = await findGuest(ctx, { name: "Card Holder", email: "card.holder@example.com", phone: "" });
    await ctx.store.insert("payment_methods", { gym_id: ctx.gym.id, member_id: member.id, stripe_payment_method_id: "pm_1", brand: "visa", last4: "4242", exp_month: 1, exp_year: 2031, is_default: true } as never);
    expect(await hasPaymentOnFile(ctx, member)).toBe(true);
  });
});

describe("a real server never quietly behaves like the demo", () => {
  it("is not demo mode in production unless DEMO_MODE=true was set on purpose", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEMO_MODE", "");
    expect(isDemoMode()).toBe(false);
    vi.stubEnv("DEMO_MODE", "true");
    expect(isDemoMode()).toBe(true);
  });

  it("refuses to take payments with the pretend card processor outside demo mode", async () => {
    vi.stubEnv("DEMO_MODE", "false");
    const p = payments();
    expect(p.mode).toBe("stripe");
    await expect(p.chargeSavedCard({} as never)).rejects.toThrow("Card payments aren't set up");
    vi.stubEnv("DEMO_MODE", "true");
    expect(payments().mode).toBe("stub");
  });
});

describe("links back from a form stay on this site", () => {
  it("drops an off-site address", () => {
    expect(withParam("https://evil.example/x", "ok", "1")).toBe("/?ok=1");
    expect(withParam("//evil.example", "ok", "1")).toBe("/?ok=1");
    expect(withParam("/app/members?tab=a", "ok", "1")).toBe("/app/members?tab=a&ok=1");
  });
});

describe("a step can be claimed so it only happens once", () => {
  it("changes a row only if it still looks the way the caller saw it", async () => {
    const ctx = await makeCtx();
    const t = (await ctx.store.list("transactions", { where: { gym_id: ctx.gym.id, status: "succeeded" } }))[0];
    const first = await ctx.store.updateIf("transactions", t.id, { refunded_cents: t.refunded_cents }, { refunded_cents: t.refunded_cents + 100 });
    expect(first?.refunded_cents).toBe(t.refunded_cents + 100);
    // A second click read the same starting amount: it must lose.
    expect(await ctx.store.updateIf("transactions", t.id, { refunded_cents: t.refunded_cents }, { refunded_cents: t.refunded_cents + 100 })).toBeNull();
    expect((await ctx.store.get("transactions", t.id))!.refunded_cents).toBe(t.refunded_cents + 100);
  });

  it("counts every credit and never spends more than the pack holds", async () => {
    const { changeCreditsUsed } = await import("@/lib/services/bookings");
    const ctx = await makeCtx();
    const pack = (await ctx.store.list("entitlements", { where: { gym_id: ctx.gym.id, status: "active" } })).find((e) => e.credits_total - e.credits_used >= 2)!;
    await Promise.all([changeCreditsUsed(ctx, pack.id, 1), changeCreditsUsed(ctx, pack.id, 1)]);
    expect((await ctx.store.get("entitlements", pack.id))!.credits_used).toBe(pack.credits_used + 2);
    await expect(changeCreditsUsed(ctx, pack.id, pack.credits_total)).rejects.toThrow("No credits left");
  });
});
