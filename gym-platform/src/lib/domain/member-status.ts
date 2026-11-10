import type { MemberStatus } from "@/lib/data/types";

/**
 * Member lifecycle groups.
 *   paying    active, frozen, past_due: current members on a plan
 *   prospects lead, trial (and legacy 'cancelled' people who never paid)
 *   alumni    a paid membership ended: a win-back audience, never "paying"
 */
export type MemberTab = "paying" | "prospects" | "alumni" | "all";
export const MEMBER_TABS: { key: MemberTab; label: string }[] = [
  { key: "paying", label: "Paying" },
  { key: "prospects", label: "Trials / Prospects" },
  { key: "alumni", label: "Alumni" },
  { key: "all", label: "All" },
];

export function memberGroup(status: MemberStatus): Exclude<MemberTab, "all"> {
  if (status === "active" || status === "frozen" || status === "past_due") return "paying";
  if (status === "alumni") return "alumni";
  return "prospects";
}

export function inTab(status: MemberStatus, tab: MemberTab): boolean {
  return tab === "all" || memberGroup(status) === tab;
}

/**
 * Status once a member's last membership has ended. Anyone who ever paid for
 * a membership becomes alumni; leads and trials who never paid keep their
 * prospect status.
 */
export function statusAfterMembershipEnds(a: { current: MemberStatus; everPaid: boolean }): MemberStatus {
  if (a.everPaid) return "alumni";
  if (a.current === "lead" || a.current === "trial") return a.current;
  return "lead";
}

/**
 * The dashboard's "paying members": status active AND an active membership.
 * Excludes alumni, trials, leads, cancelled, frozen (not billed during a hold)
 * and past-due (payment failing). Pack-only customers aren't members here.
 */
export function isPayingMember(member: { id: string; status: MemberStatus }, memberships: readonly { member_id: string; status: string }[]): boolean {
  return member.status === "active" && memberships.some((ms) => ms.member_id === member.id && ms.status === "active");
}
