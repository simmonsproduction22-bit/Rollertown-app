import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { linkAccountByEmail } from "@/lib/services/account-link";
import { makeCtx } from "./helpers";

const USER = { id: "e0000000-0000-4000-8000-0000000000e1", email: "Jo.Rivera@Example.com" };

describe("first sign-in for members and parents", () => {
  it("connects a member's sign-in to their record, once", async () => {
    const ctx = await makeCtx();
    const m = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Jo", last_name: "Rivera", email: "jo.rivera@example.com", status: "active", created_at: ctx.now().toISOString() } as never);
    expect(await linkAccountByEmail(ctx.store, USER)).toMatchObject({ members: 1, guardians: 0 });
    expect((await ctx.store.get("members", m.id))!.user_id).toBe(USER.id);
    const roles = await ctx.store.list("gym_users", { where: { user_id: USER.id } });
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({ role: "member", member_id: m.id, gym_id: ctx.gym.id });
    expect(await linkAccountByEmail(ctx.store, USER)).toMatchObject({ members: 0, guardians: 0 });
    expect(await ctx.store.count("gym_users", { where: { user_id: USER.id } })).toBe(1);
  });

  it("gives a parent access to each child that lists their email", async () => {
    const ctx = await makeCtx();
    const kids = await Promise.all(["Ava", "Ben"].map((n) => ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: n, last_name: "Rivera", email: null, status: "active", is_minor: true, created_at: ctx.now().toISOString() } as never)));
    for (const k of kids) await ctx.store.insert("guardians", { gym_id: ctx.gym.id, child_member_id: k.id, guardian_member_id: null, guardian_user_id: null, full_name: "Jo Rivera", relationship: "parent", email: "jo.rivera@example.com", phone: null, can_pickup: true, is_primary: true, created_at: ctx.now().toISOString() } as never);
    expect(await linkAccountByEmail(ctx.store, USER)).toMatchObject({ members: 0, guardians: 1 });
    expect(await ctx.store.count("guardians", { where: { guardian_user_id: USER.id } })).toBe(2);
    expect((await ctx.store.list("gym_users", { where: { user_id: USER.id } })).map((r) => r.role)).toEqual(["guardian"]);
  });

  it("never takes over a record that already belongs to another sign-in, and doesn't guess between two people", async () => {
    const ctx = await makeCtx();
    const taken = await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: "Jo", last_name: "Rivera", email: "jo.rivera@example.com", user_id: "e0000000-0000-4000-8000-0000000000e2", status: "active", created_at: ctx.now().toISOString() } as never);
    expect(await linkAccountByEmail(ctx.store, USER)).toMatchObject({ members: 0 });
    expect((await ctx.store.get("members", taken.id))!.user_id).toBe("e0000000-0000-4000-8000-0000000000e2");

    const other = { id: "e0000000-0000-4000-8000-0000000000e3", email: "twins@example.com" };
    for (const n of ["Sam", "Max"]) await ctx.store.insert("members", { gym_id: ctx.gym.id, first_name: n, last_name: "Lee", email: "twins@example.com", status: "active", created_at: ctx.now().toISOString() } as never);
    expect(await linkAccountByEmail(ctx.store, other)).toMatchObject({ members: 0, skippedGyms: 1 });
    expect(await ctx.store.count("gym_users", { where: { user_id: other.id } })).toBe(0);
  });
});
