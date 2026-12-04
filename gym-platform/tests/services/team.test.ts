import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import type { Ctx } from "@/lib/services/context";
import type { Role } from "@/lib/data/types";
import { DEMO_GYM_ID, DEMO_LOCATION_ID, DEMO_LOCATION_2_ID, DEMO_USERS } from "@/lib/seed/constants";
import { changeStaffRole, removeStaff, setStaffLocations } from "@/lib/services/team";
import { makeCtx } from "./helpers";

const as = (ctx: Ctx, who: keyof typeof DEMO_USERS, role: Role): Ctx => ({ ...ctx, actor: { userId: DEMO_USERS[who].id, label: DEMO_USERS[who].name, role } });
const rowOf = async (ctx: Ctx, who: keyof typeof DEMO_USERS, role: Role) =>
  (await ctx.store.first("gym_users", { where: { gym_id: DEMO_GYM_ID, user_id: DEMO_USERS[who].id, role } }))!;

describe("team management", () => {
  it("an owner changes a role, and it is written to the audit log", async () => {
    const ctx = as(await makeCtx(), "owner", "owner");
    const desk = await rowOf(ctx, "front_desk", "front_desk");
    const r = await changeStaffRole(ctx, { gymUserId: desk.id, role: "manager" });
    expect(r.role).toBe("manager");
    const log = await ctx.store.list("audit_log", { where: { gym_id: DEMO_GYM_ID, action: "staff.role_changed" } });
    expect(log.at(-1)?.details).toMatchObject({ from: "front_desk", to: "manager" });
  });

  it("a manager can't touch an owner or make one", async () => {
    const ctx = as(await makeCtx(), "manager", "manager");
    const owner = await rowOf(ctx, "owner", "owner");
    const desk = await rowOf(ctx, "front_desk", "front_desk");
    await expect(changeStaffRole(ctx, { gymUserId: owner.id, role: "manager" })).rejects.toThrow(/Only an owner/);
    await expect(removeStaff(ctx, { gymUserId: owner.id })).rejects.toThrow(/Only an owner/);
    await expect(changeStaffRole(ctx, { gymUserId: desk.id, role: "owner" })).rejects.toThrow(/Only an owner/);
    expect((await ctx.store.get("gym_users", owner.id))?.role).toBe("owner");
  });

  it("nobody changes their own access, and the last owner can't be removed or demoted", async () => {
    const base = await makeCtx();
    const ctx = as(base, "owner", "owner");
    const owner = await rowOf(ctx, "owner", "owner");
    await expect(changeStaffRole(ctx, { gymUserId: owner.id, role: "manager" })).rejects.toThrow(/your own access/);
    await expect(removeStaff(ctx, { gymUserId: owner.id })).rejects.toThrow(/your own access/);
    // A second owner is promoted, then tries to remove the first: allowed. Removing the last is not.
    const mgr = await rowOf(ctx, "manager", "manager");
    await changeStaffRole(ctx, { gymUserId: mgr.id, role: "owner" });
    const second = as(base, "manager", "owner");
    await removeStaff(second, { gymUserId: owner.id });
    expect(await ctx.store.get("gym_users", owner.id)).toBeNull();
    // Now "owner" (already removed) acting as a stale owner session can't remove the only owner left.
    await expect(removeStaff(ctx, { gymUserId: mgr.id })).rejects.toThrow(/at least one owner/);
    await expect(changeStaffRole(ctx, { gymUserId: mgr.id, role: "front_desk" })).rejects.toThrow(/at least one owner/);
  });

  it("coach roles need a coach profile; switching to independent updates the profile", async () => {
    const ctx = as(await makeCtx(), "owner", "owner");
    const desk = await rowOf(ctx, "front_desk", "front_desk");
    await expect(changeStaffRole(ctx, { gymUserId: desk.id, role: "coach" })).rejects.toThrow(/coach profile/);
    const head = await rowOf(ctx, "head_coach", "head_coach");
    const r = await changeStaffRole(ctx, { gymUserId: head.id, role: "independent_coach" });
    expect(r.role).toBe("independent_coach");
    expect((await ctx.store.get("coaches", head.coach_id!))?.employment).toBe("independent");
  });

  it("removing a coach switches their profile off and keeps their history", async () => {
    const ctx = as(await makeCtx(), "owner", "owner");
    const head = await rowOf(ctx, "head_coach", "head_coach");
    const sessionsBefore = await ctx.store.count("class_sessions", { where: { gym_id: DEMO_GYM_ID, coach_id: head.coach_id! } });
    const r = await removeStaff(ctx, { gymUserId: head.id });
    expect(r.coachDeactivated).toBe(true);
    expect(await ctx.store.get("gym_users", head.id)).toBeNull();
    const coach = await ctx.store.get("coaches", head.coach_id!);
    expect(coach?.is_active).toBe(false);
    expect(await ctx.store.count("class_sessions", { where: { gym_id: DEMO_GYM_ID, coach_id: head.coach_id! } })).toBe(sessionsBefore);
  });

  it("locations: a subset is stored, all or none means everywhere, and other gyms' locations are refused", async () => {
    const ctx = as(await makeCtx(), "owner", "owner");
    const desk = await rowOf(ctx, "front_desk", "front_desk");
    expect((await setStaffLocations(ctx, { gymUserId: desk.id, locationIds: [DEMO_LOCATION_2_ID] })).location_ids).toEqual([DEMO_LOCATION_2_ID]);
    expect((await setStaffLocations(ctx, { gymUserId: desk.id, locationIds: [DEMO_LOCATION_ID, DEMO_LOCATION_2_ID] })).location_ids).toBeNull();
    expect((await setStaffLocations(ctx, { gymUserId: desk.id, locationIds: [] })).location_ids).toBeNull();
    await expect(setStaffLocations(ctx, { gymUserId: desk.id, locationIds: ["99999999-9999-4999-8999-999999999999"] })).rejects.toThrow(/isn't part of this gym/);
  });

  it("members aren't team: their rows can't be changed here", async () => {
    const ctx = as(await makeCtx(), "owner", "owner");
    const member = (await ctx.store.first("gym_users", { where: { gym_id: DEMO_GYM_ID, role: "member" } }))!;
    await expect(removeStaff(ctx, { gymUserId: member.id })).rejects.toThrow(/isn't on this gym's team/);
  });
});
