import { ROLE_LABELS } from "@/lib/auth/roles";
import type { Coach, GymUser } from "@/lib/data/types";
import { DEMO_USERS } from "@/lib/seed/constants";

/**
 * What to call a staff member: the name the gym gave them (invite or Team &
 * roles), a demo user's name, their coach profile, then their invite email.
 */
export function staffName(u: GymUser, coaches: readonly Coach[]): string {
  return u.display_name?.trim()
    || Object.values(DEMO_USERS).find((d) => d.id === u.user_id)?.name
    || coaches.find((c) => c.id === u.coach_id)?.display_name
    || u.invited_email
    || ROLE_LABELS[u.role];
}
