import "server-only";
import type { Store } from "@/lib/data/store";

export type LinkResult = { members: number; guardians: number; skippedGyms: number };

/**
 * First sign-in for members and parents.
 *
 * Staff get their role from an invite. Members and parents are already on file
 * (the gym typed their email, or they signed up), so when one of them proves
 * they own that email by opening a sign-in link, we connect their sign-in to
 * their record and give them the member or parent role.
 *
 * Only call this with an email the sign-in provider has confirmed, and with
 * the server store: the rows involved are not the caller's to edit yet.
 * If two people at one gym share the email we do not guess; the gym links
 * them by hand.
 */
export async function linkAccountByEmail(store: Store, user: { id: string; email: string }): Promise<LinkResult> {
  const email = user.email.trim().toLowerCase();
  const out: LinkResult = { members: 0, guardians: 0, skippedGyms: 0 };
  if (!email) return out;
  const roles = await store.list("gym_users", { where: { user_id: user.id } });
  const has = (gymId: string, role: "member" | "guardian") => roles.some((r) => r.gym_id === gymId && r.role === role);

  const members = (await store.list("members", { where: { email } })).filter((m) => !m.user_id || m.user_id === user.id);
  const byGym = new Map<string, typeof members>();
  for (const m of members) byGym.set(m.gym_id, [...(byGym.get(m.gym_id) ?? []), m]);
  const myMember = new Map<string, string>();
  for (const [gymId, list] of byGym) {
    if (list.length !== 1) { out.skippedGyms++; continue; }
    const m = list[0];
    myMember.set(gymId, m.id);
    if (!m.user_id) await store.update("members", m.id, { user_id: user.id });
    if (!has(gymId, "member")) {
      roles.push(await store.insert("gym_users", { gym_id: gymId, user_id: user.id, role: "member", coach_id: null, member_id: m.id, location_ids: null, invited_email: email, created_at: new Date().toISOString() }));
      out.members++;
    }
  }

  const guardians = (await store.list("guardians", { where: { email } })).filter((g) => !g.guardian_user_id || g.guardian_user_id === user.id);
  for (const g of guardians) {
    if (!g.guardian_user_id) await store.update("guardians", g.id, { guardian_user_id: user.id });
    if (!has(g.gym_id, "guardian")) {
      roles.push(await store.insert("gym_users", { gym_id: g.gym_id, user_id: user.id, role: "guardian", coach_id: null, member_id: g.guardian_member_id ?? myMember.get(g.gym_id) ?? null, location_ids: null, invited_email: email, created_at: new Date().toISOString() }));
      out.guardians++;
    }
  }
  return out;
}
