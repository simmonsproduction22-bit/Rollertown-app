import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { allowedLocations, limitToLocations } from "@/lib/data/location-store";
import { makeCtx } from "./helpers";

describe("who is limited to a location", () => {
  it("owners, unlimited roles, members and parents are never limited", () => {
    expect(allowedLocations([{ role: "owner", location_ids: ["a"] }])).toBeNull();
    expect(allowedLocations([{ role: "front_desk", location_ids: null }])).toBeNull();
    expect(allowedLocations([{ role: "member", location_ids: null }])).toBeNull();
    expect(allowedLocations([{ role: "coach", location_ids: ["a"] }, { role: "manager", location_ids: null }])).toBeNull();
  });
  it("someone whose every staff role lists locations gets those locations", () => {
    expect(allowedLocations([{ role: "front_desk", location_ids: ["a"] }, { role: "coach", location_ids: ["b"] }, { role: "member", location_ids: null }])?.sort()).toEqual(["a", "b"]);
  });
});

describe("staff limited to one location", () => {
  async function setup() {
    const ctx = await makeCtx();
    const locations = await ctx.store.list("locations", { where: { gym_id: ctx.gym.id } });
    const here = locations[0];
    const there = locations[1] ?? (await ctx.store.insert("locations", { ...here, id: undefined, name: "Second Gym" } as never));
    const all = await ctx.store.list("class_sessions", { where: { gym_id: ctx.gym.id } });
    // Make sure both locations have a class to look at.
    await ctx.store.update("class_sessions", all[0].id, { location_id: here.id });
    await ctx.store.update("class_sessions", all[1].id, { location_id: there.id });
    const store = limitToLocations(ctx.store, [{ role: "front_desk", location_ids: [here.id] }]);
    return { ctx, store, here, there, mine: all[0], theirs: all[1] };
  }

  it("sees classes and bookings at their own location only", async () => {
    const { ctx, store, here, theirs, mine } = await setup();
    const seen = await store.list("class_sessions", { where: { gym_id: ctx.gym.id } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.location_id === null || s.location_id === here.id)).toBe(true);
    expect(await store.get("class_sessions", theirs.id)).toBeNull();
    expect((await store.get("class_sessions", mine.id))?.id).toBe(mine.id);
    const member = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } }))[0];
    const hidden = await ctx.store.insert("class_bookings", { gym_id: ctx.gym.id, session_id: theirs.id, member_id: member.id, status: "booked" } as never);
    expect(await store.get("class_bookings", hidden.id)).toBeNull();
    expect((await store.list("class_bookings", { where: { session_id: theirs.id } })).length).toBe(0);
    expect(await store.count("class_sessions", { where: { gym_id: ctx.gym.id } })).toBe(seen.length);
  });

  it("cannot check in, book or edit at another location, and cannot lift the limit", async () => {
    const { ctx, store, here, there, theirs } = await setup();
    const member = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } }))[0];
    const checkIn = (location_id: string) => store.insert("check_ins", { gym_id: ctx.gym.id, member_id: member.id, session_id: null, location_id, method: "staff", checked_in_at: ctx.now().toISOString() } as never);
    await expect(checkIn(there.id)).rejects.toThrow("not assigned");
    await expect(checkIn(here.id)).resolves.toBeTruthy();
    await expect(store.insert("class_bookings", { gym_id: ctx.gym.id, session_id: theirs.id, member_id: member.id, status: "booked" } as never)).rejects.toThrow("not assigned");
    await expect(store.update("class_sessions", theirs.id, { notes: "x" })).rejects.toThrow("not assigned");
    const row = (await ctx.store.list("gym_users", { where: { gym_id: ctx.gym.id } }))[0];
    await expect(store.update("gym_users", row.id, { location_ids: null })).rejects.toThrow("location limits");
  });

  it("someone with no limit gets the plain store back", async () => {
    const ctx = await makeCtx();
    expect(limitToLocations(ctx.store, [{ role: "manager", location_ids: null }])).toBe(ctx.store);
  });
});
