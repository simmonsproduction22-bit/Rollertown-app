/**
 * Team management after someone has joined: change their role, limit them to
 * locations, or remove them. Rules, enforced here and again by RLS (0019):
 *   - Only an owner can change, remove or create an owner.
 *   - Nobody changes or removes their own access (so nobody locks themselves out).
 *   - A gym always keeps at least one owner.
 *   - Coach roles need a coach profile; people without one are invited as a coach instead.
 * Members and guardians are not "team": their access follows their membership.
 */
import type { GymUser, Role } from "@/lib/data/types";
import { ROLE_LABELS } from "@/lib/auth/roles";
import { AppError } from "@/lib/result";
import { audit, type Ctx } from "./context";

export const TEAM_ROLES = ["owner", "manager", "front_desk", "head_coach", "coach", "independent_coach"] as const satisfies readonly Role[];
export type TeamRole = (typeof TEAM_ROLES)[number];
const COACHING: readonly Role[] = ["head_coach", "coach", "independent_coach"];
const isTeamRole = (r: Role): r is TeamRole => (TEAM_ROLES as readonly Role[]).includes(r);

async function teamRow(ctx: Ctx, gymUserId: string): Promise<GymUser> {
  const row = await ctx.store.get("gym_users", gymUserId);
  if (!row || row.gym_id !== ctx.gym.id || !isTeamRole(row.role)) throw new AppError("That person isn't on this gym's team.", 404, "NOT_FOUND");
  if (row.user_id === ctx.actor.userId) throw new AppError("You can't change your own access. Ask another owner or manager.", 403, "FORBIDDEN");
  if (row.role === "owner" && ctx.actor.role !== "owner") throw new AppError("Only an owner can change an owner.", 403, "FORBIDDEN");
  return row;
}

async function assertNotLastOwner(ctx: Ctx, row: GymUser): Promise<void> {
  if (row.role !== "owner") return;
  const owners = await ctx.store.count("gym_users", { where: { gym_id: ctx.gym.id, role: "owner" } });
  if (owners <= 1) throw new AppError("A gym needs at least one owner. Make someone else an owner first.", 409, "CONFLICT");
}

/** Change one team member's role. Returns the updated row. */
export async function changeStaffRole(ctx: Ctx, args: { gymUserId: string; role: TeamRole }): Promise<GymUser> {
  const row = await teamRow(ctx, args.gymUserId);
  if (!isTeamRole(args.role)) throw new AppError("Pick a team role.", 400, "VALIDATION");
  if (row.role === args.role) return row;
  if (args.role === "owner" && ctx.actor.role !== "owner") throw new AppError("Only an owner can make someone an owner.", 403, "FORBIDDEN");
  await assertNotLastOwner(ctx, row);
  if (COACHING.includes(args.role) && !row.coach_id) throw new AppError("They don't have a coach profile yet. Invite them as a coach instead, so you can set their splits first.", 409, "CONFLICT");
  const same = await ctx.store.first("gym_users", { where: { gym_id: ctx.gym.id, user_id: row.user_id, role: args.role } });
  if (same) throw new AppError(`They already have the ${ROLE_LABELS[args.role]} role.`, 409, "CONFLICT");
  // Independent coaches rent space and sell their own lessons; staff coaches are on payroll.
  if (row.coach_id && COACHING.includes(args.role)) {
    const coach = await ctx.store.get("coaches", row.coach_id);
    const employment = args.role === "independent_coach" ? "independent" : "staff";
    if (coach && coach.employment !== employment) await ctx.store.update("coaches", coach.id, { employment });
  }
  const updated = await ctx.store.update("gym_users", row.id, { role: args.role });
  await audit(ctx, "staff.role_changed", "gym_users", row.id, { user_id: row.user_id, from: row.role, to: args.role });
  return updated;
}

/**
 * Remove one team role from a person. Their history (lessons, payouts, notes)
 * stays. If it was their coach role, the coach profile is switched off so it
 * leaves the schedule pickers and the public page.
 */
export async function removeStaff(ctx: Ctx, args: { gymUserId: string }): Promise<{ removed: GymUser; coachDeactivated: boolean }> {
  const row = await teamRow(ctx, args.gymUserId);
  await assertNotLastOwner(ctx, row);
  let coachDeactivated = false;
  if (row.coach_id && COACHING.includes(row.role)) {
    const others = await ctx.store.list("gym_users", { where: { gym_id: ctx.gym.id, user_id: row.user_id } });
    if (!others.some((o) => o.id !== row.id && COACHING.includes(o.role))) {
      await ctx.store.update("coaches", row.coach_id, { is_active: false });
      coachDeactivated = true;
    }
  }
  await ctx.store.remove("gym_users", row.id);
  await audit(ctx, "staff.removed", "gym_users", row.id, { user_id: row.user_id, role: row.role, coach_deactivated: coachDeactivated });
  return { removed: row, coachDeactivated };
}

/** Limit a team member to some locations. An empty list (or every location) means all locations. */
export async function setStaffLocations(ctx: Ctx, args: { gymUserId: string; locationIds: readonly string[] }): Promise<GymUser> {
  const row = await teamRow(ctx, args.gymUserId);
  const all = await ctx.store.list("locations", { where: { gym_id: ctx.gym.id } });
  const picked = [...new Set(args.locationIds)];
  if (picked.some((id) => !all.some((l) => l.id === id))) throw new AppError("That location isn't part of this gym.", 400, "VALIDATION");
  const next = picked.length === 0 || picked.length === all.length ? null : picked;
  const updated = await ctx.store.update("gym_users", row.id, { location_ids: next });
  await audit(ctx, "staff.locations_changed", "gym_users", row.id, { user_id: row.user_id, location_ids: next });
  return updated;
}
