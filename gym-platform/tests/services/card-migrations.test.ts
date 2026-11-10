import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { matchCardMigration, migrationLetter, setMigrationStatus, startCardMigration, uploadMappingFile } from "@/lib/services/card-migrations";
import { makeCtx } from "./helpers";

async function freshGym() {
  const ctx = await makeCtx();
  for (const m of await ctx.store.list("card_migrations", { where: { gym_id: ctx.gym.id } })) {
    if (m.status !== "completed" && m.status !== "failed") await setMigrationStatus(ctx, { migrationId: m.id, status: "failed", note: "test reset" });
  }
  return ctx;
}

describe("card-on-file migration", () => {
  it("allows one open migration at a time and starts at not_started", async () => {
    const ctx = await makeCtx();
    await expect(startCardMigration(ctx, { source: "zen_planner" })).rejects.toThrow(/in progress/);
    const c2 = await freshGym();
    const m = await startCardMigration(c2, { source: "zen_planner", cardsExpected: 12 });
    expect(m.status).toBe("not_started");
    expect(m.source_processor).toBe("Zen Planner Payments");
    expect((await migrationLetter(c2, m.id)).text).toContain(c2.gym.name);
  });

  it("tracks steps, requires a note to fail, and won't upload before the letter is sent", async () => {
    const ctx = await freshGym();
    const m = await startCardMigration(ctx, { source: "booksy" });
    await expect(uploadMappingFile(ctx, { migrationId: m.id, text: "old_id,stripe_customer_id\n1,cus_1" })).rejects.toThrow(/request letter/);
    const r = await setMigrationStatus(ctx, { migrationId: m.id, status: "requested" });
    expect(r.requested_at).not.toBeNull();
    await expect(setMigrationStatus(ctx, { migrationId: m.id, status: "not_started" })).rejects.toThrow(/Can't move/);
    await expect(setMigrationStatus(ctx, { migrationId: m.id, status: "completed" })).rejects.toThrow();
    await expect(setMigrationStatus(ctx, { migrationId: m.id, status: "failed" })).rejects.toThrow(/note/);
  });

  it("refuses files with card numbers and stores nothing", async () => {
    const ctx = await freshGym();
    const m = await startCardMigration(ctx, { source: "other" });
    await setMigrationStatus(ctx, { migrationId: m.id, status: "requested" });
    await expect(uploadMappingFile(ctx, { migrationId: m.id, text: "client_id,card_number,email\n1,4242424242424242,a@b.co" })).rejects.toThrow(/card numbers/);
    expect(await ctx.store.count("card_migration_records", { where: { migration_id: m.id } })).toBe(0);
  });

  it("matches by email, then old ID, attaches cards once, flags conflicts, and completes", async () => {
    const ctx = await freshGym();
    const members = (await ctx.store.list("members", { where: { gym_id: ctx.gym.id } })).filter((x) => x.email && !x.stripe_customer_id);
    const [a, b, c, other] = members;
    await ctx.store.update("members", b.id, { external_ref: "MB-77" });
    await ctx.store.update("members", other.id, { stripe_customer_id: "cus_existing" });
    const m = await startCardMigration(ctx, { source: "mindbody" });
    await setMigrationStatus(ctx, { migrationId: m.id, status: "requested" });
    const csv = [
      "old_customer_id,stripe_customer_id,stripe_payment_method_id,email",
      `MB-1,cus_new1,pm_new1,${a.email!.toUpperCase()}`,
      "MB-77,cus_new2,pm_new2,",
      "MB-3,cus_new3,pm_new3,nobody@nowhere.test",
      `MB-4,cus_conflict,pm_new4,${other.email}`,
    ].join("\n");
    const r = await uploadMappingFile(ctx, { migrationId: m.id, text: csv });
    expect(r.attached).toBe(2);
    expect(r.unmatched).toBe(2);
    expect((await ctx.store.get("members", a.id))!.stripe_customer_id).toBe("cus_new1");
    const pmA = await ctx.store.list("payment_methods", { where: { member_id: a.id, stripe_payment_method_id: "pm_new1" } });
    expect(pmA).toHaveLength(1);
    expect(pmA[0].source).toBe("migrated");
    const recs = await ctx.store.list("card_migration_records", { where: { migration_id: m.id } });
    expect(recs.find((x) => x.source_customer_id === "MB-77")!.matched_member_id).toBe(b.id);
    expect(recs.find((x) => x.source_customer_id === "MB-4")!.status).toBe("error");

    // Fix the unmatched email, drop the conflict by re-uploading without it; re-running doesn't duplicate cards.
    await ctx.store.update("members", c.id, { email: "nobody@nowhere.test" });
    await ctx.store.update("members", other.id, { stripe_customer_id: null });
    const done = await matchCardMigration(ctx, m.id);
    expect(done.completed).toBe(true);
    expect(await ctx.store.count("payment_methods", { where: { member_id: a.id, stripe_payment_method_id: "pm_new1" } })).toBe(1);
    expect((await ctx.store.get("card_migrations", m.id))!.status).toBe("completed");
    await expect(matchCardMigration(ctx, m.id)).rejects.toThrow(/completed/);
  });

  it("can't touch another gym's migration", async () => {
    const ctx = await makeCtx();
    const m = (await ctx.store.list("card_migrations", { where: { gym_id: ctx.gym.id } }))[0];
    const evil = { ...ctx, gym: { ...ctx.gym, id: "00000000-0000-4000-8000-000000000999" } };
    await expect(matchCardMigration(evil, m.id)).rejects.toThrow(/not found/);
  });
});
