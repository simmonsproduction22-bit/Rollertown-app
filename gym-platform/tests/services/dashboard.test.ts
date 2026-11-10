import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { buildReports } from "@/lib/services/reports";
import { cancelMembership } from "@/lib/services/memberships";
import { makeCtx } from "./helpers";

describe("Simple dashboard numbers", () => {
  it("counts paying members strictly, averages exactly, and drops new alumni", async () => {
    const ctx = await makeCtx();
    const r = await buildReports(ctx);
    const members = await ctx.store.list("members", { where: { gym_id: ctx.gym.id } });
    const memberships = await ctx.store.list("memberships", { where: { gym_id: ctx.gym.id } });
    const expected = members.filter((m) => m.status === "active" && memberships.some((ms) => ms.member_id === m.id && ms.status === "active")).length;
    expect(r.simple.payingMembers).toBe(expected);
    expect(r.simple.payingMembers).toBeGreaterThan(0);
    expect(r.simple.monthlyNetCents).toBe(r.revenue[r.revenue.length - 1].gym);
    expect(r.simple.avgPerMemberCents).toBe(Math.round(r.simple.monthlyNetCents / r.simple.payingMembers));
    expect(r.simple.pastDueMembers).toBe(members.filter((m) => m.status === "past_due").length);
    for (const m of members.filter((x) => ["alumni", "trial", "lead", "past_due", "frozen"].includes(x.status))) {
      expect(memberships.some((ms) => ms.member_id === m.id && ms.status === "active" && m.status === "active")).toBe(false);
    }

    const ms = memberships.find((x) => x.status === "active" && memberships.filter((y) => y.member_id === x.member_id).length === 1 && members.find((m) => m.id === x.member_id)?.status === "active")!;
    await cancelMembership(ctx, { membershipId: ms.id, when: "now", overrideContract: true });
    expect((await buildReports(ctx)).simple.payingMembers).toBe(expected - 1);
  });

  it("trials this month count each person once", async () => {
    const ctx = await makeCtx();
    const r = await buildReports(ctx);
    const sessions = await ctx.store.list("class_sessions", { where: { gym_id: ctx.gym.id } });
    const month = r.simple.month;
    const bookings = await ctx.store.list("class_bookings", { where: { gym_id: ctx.gym.id, is_trial: true } });
    const people = new Set(bookings.filter((b) => b.status !== "cancelled" && sessions.find((s) => s.id === b.session_id)?.starts_at.startsWith(month)).map((b) => b.member_id));
    expect(r.simple.trialsThisMonth).toBe(people.size);
  });
});
