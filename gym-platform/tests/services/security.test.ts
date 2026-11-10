import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { loadGym, type Ctx } from "@/lib/services/context";
import { restockItem, updateCoachTerms, updateMyProfile, saveMember } from "@/lib/services/people";
import { freezeMembership } from "@/lib/services/memberships";
import { setAutomationActive } from "@/lib/services/comms";
import { promote } from "@/lib/services/ranks";
import { refundTransaction } from "@/lib/services/refunds";
import { DEMO_COACH_IDS, DEMO_MEMBER_ID } from "@/lib/seed/constants";
import { makeCtx } from "./helpers";

/** A second gym in the same store, to prove one gym can't touch another's rows by id. */
async function otherGymCtx(base: Ctx): Promise<Ctx> {
  const g = await base.store.insert("gyms", { ...base.gym, id: undefined, name: "Rival BJJ", slug: "rival-bjj", stripe_account_id: null } as never);
  return { ...base, gym: await loadGym(base.store, g.id), actor: { userId: null, label: "rival owner", role: "owner" } };
}

describe("member self-service is limited to profile fields", () => {
  it("lets a member change their name, phone and message preferences", async () => {
    const ctx = await makeCtx();
    const m = await updateMyProfile(ctx, DEMO_MEMBER_ID, { firstName: "Alexandra", lastName: "Morgan", phone: "+15555550000", smsOptIn: false });
    expect(m).toMatchObject({ first_name: "Alexandra", phone: "+15555550000", sms_opt_in: false });
  });

  it("rejects status, tags and any other privileged field", async () => {
    const ctx = await makeCtx();
    const before = (await ctx.store.get("members", DEMO_MEMBER_ID))!;
    for (const extra of [{ status: "active" }, { tags: ["vip"] }, { notes: "comp me" }, { stripeCustomerId: "cus_x" }]) {
      await expect(updateMyProfile(ctx, DEMO_MEMBER_ID, { firstName: "A", lastName: "B", ...extra } as never)).rejects.toThrow();
    }
    const after = (await ctx.store.get("members", DEMO_MEMBER_ID))!;
    expect(after.status).toBe(before.status);
    expect(after.tags).toEqual(before.tags);
  });
});

describe("staff actions refuse rows from another gym", () => {
  it("coach terms", async () => {
    const ctx = await makeCtx();
    const rival = await otherGymCtx(ctx);
    await expect(updateCoachTerms(rival, { coachId: DEMO_COACH_IDS.marcus, splitPct: 100, rentModel: "none", rentCents: 0, employment: "independent" })).rejects.toThrow(/not found/);
    expect((await ctx.store.get("coaches", DEMO_COACH_IDS.marcus))!.default_coach_split_bps).not.toBe(10000);
  });

  it("automations, inventory, members, memberships, ranks and refunds", async () => {
    const ctx = await makeCtx();
    const rival = await otherGymCtx(ctx);
    const auto = (await ctx.store.list("automations", { where: { gym_id: ctx.gym.id } }))[0];
    const item = (await ctx.store.list("inventory_items", { where: { gym_id: ctx.gym.id } }))[0];
    const ms = (await ctx.store.list("memberships", { where: { gym_id: ctx.gym.id } }))[0];
    const mr = (await ctx.store.list("member_ranks", { where: { gym_id: ctx.gym.id } }))[0];
    const txn = (await ctx.store.list("transactions", { where: { gym_id: ctx.gym.id, status: "succeeded" } }))[0];
    await expect(setAutomationActive(rival, auto.id, !auto.is_active)).rejects.toThrow(/not found/);
    await expect(restockItem(rival, item.id, 5)).rejects.toThrow(/not found/);
    await expect(saveMember(rival, { id: DEMO_MEMBER_ID, firstName: "X", lastName: "Y" })).rejects.toThrow(/not found/);
    await expect(updateMyProfile(rival, DEMO_MEMBER_ID, { firstName: "X", lastName: "Y" })).rejects.toThrow(/not found/);
    await expect(freezeMembership(rival, { membershipId: ms.id, startsOn: "2026-12-01", endsOn: "2026-12-10" })).rejects.toThrow(/not found/);
    await expect(promote(rival, { memberId: mr.member_id, systemId: mr.system_id, kind: "stripe" })).rejects.toThrow(/not found/);
    await expect(refundTransaction(rival, { transactionId: txn.id, reason: "duplicate charge" })).rejects.toThrow(/not found/);
    expect((await ctx.store.get("automations", auto.id))!.is_active).toBe(auto.is_active);
    expect((await ctx.store.get("inventory_items", item.id))!.stock).toBe(item.stock);
  });
});
