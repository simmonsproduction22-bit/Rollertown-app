import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { guessMapping, parseAmount, parseDate, parseZenPlannerCsv } from "@/lib/integrations/zenplanner/csv-source";
import type { Ctx } from "@/lib/services/context";
import { setFollowup } from "@/lib/services/outreach";
import { importZenPlannerFile } from "@/lib/services/zenplanner-import";
import { makeCtx, NOW } from "./helpers";

/** Sample exports. Column names are examples of what a gym might export, not a confirmed Zen Planner format. */
const DECLINED = `Person ID,First Name,Last Name,Email,Mobile Phone,Membership,Date,Amount,Status
ZP-101,Nia,Reyes,nia.reyes@example.com,(555) 777-0001,Unlimited Adult,11/03/2026,$179.00,Declined
ZP-102,Theo,Marsh,theo.marsh@example.com,555-777-0019,Unlimited Adult,11/01/2026,179.00,Approved
ZP-103,Omar,Said,omar.said@example.com,,Kids BJJ,2026-11-05,119,Failed - insufficient funds
ZP-101,Nia,Reyes,nia.reyes@example.com,(555) 777-0001,Unlimited Adult,11/03/2026,$179.00,Declined
`;
const BALANCES = `Member,Email,Balance Due
"Reyes, Nia",nia.reyes@example.com,$45.00
"Park, Cy",cy.park@example.com,(10.00)
"Lane, Bo",bo.lane@example.com,30
`;
const later = (ctx: Ctx, min: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + min * 60_000) });
const zpIssues = (ctx: Ctx) => ctx.store.list("billing_issues", { where: { gym_id: ctx.gym.id, source: "zenplanner" } });

describe("reading a Zen Planner export", () => {
  it("guesses columns from common header names", () => {
    expect(guessMapping(["Person ID", "First Name", "Last Name", "Email", "Mobile Phone", "Amount", "Status", "Date", "Membership"])).toEqual({
      person_id: "Person ID", first_name: "First Name", last_name: "Last Name", email: "Email", phone: "Mobile Phone", amount: "Amount", status: "Status", date: "Date", membership: "Membership",
    });
  });
  it("parses money and dates conservatively", () => {
    expect(parseAmount("$1,234.50")).toBe(123450);
    expect(parseAmount("(45.00)")).toBe(-4500);
    expect(parseAmount("abc")).toBeNull();
    expect(parseDate("11/03/2026")).toBe("2026-11-03");
    expect(parseDate("2026-11-05")).toBe("2026-11-05");
    expect(parseDate("2/30/2026")).toBeNull();
    expect(parseDate("next tuesday")).toBeNull();
  });
  it("declined file: only failure statuses count, duplicates collapse, phones normalise", () => {
    const p = parseZenPlannerCsv(DECLINED, { kind: "declined" });
    expect(p.problems).toEqual([]);
    expect(p.records.map((r) => r.client!.externalId).sort()).toEqual(["ZP-101", "ZP-103"]);
    expect(p.skipped.map((s) => s.reason)).toEqual([`status "Approved" isn't a failed payment`, "duplicate of an earlier row"]);
    const nia = p.records.find((r) => r.client!.externalId === "ZP-101")!;
    expect(nia.client!.phone).toBe("+15557770001");
    expect(nia.facts.failedPayments).toEqual([expect.objectContaining({ amountCents: 17900, occurredOn: "2026-11-03", status: "Declined" })]);
  });
  it("balances file: positive amounts become balances, never failed payments; 'Last, First' names split", () => {
    const p = parseZenPlannerCsv(BALANCES, { kind: "balances" });
    expect(p.records).toHaveLength(2);
    expect(p.records.every((r) => r.facts.failedPayments.length === 0)).toBe(true);
    expect(p.records[0].client).toMatchObject({ firstName: "Nia", lastName: "Reyes", externalId: "" });
    expect(p.records[0].facts.balanceOwedCents).toBe(4500);
  });
  it("refuses a file with card numbers, and says what's missing when columns can't be found", () => {
    expect(parseZenPlannerCsv(`Email,Amount,Card Number\na@example.com,10,4242424242424242\n`, { kind: "declined" }).problems[0]).toMatch(/card numbers/);
    expect(parseZenPlannerCsv(`Email,Whatever\na@example.com,10\n`, { kind: "declined" }).problems).toEqual(["Pick the column that holds the amount."]);
    expect(parseZenPlannerCsv(`Email,Whatever\na@example.com,10\n`, { kind: "declined", mapping: { amount: "Whatever" } }).problems).toEqual([]);
  });
});

describe("importing into billing issues", () => {
  it("preview changes nothing; import needs a matching preview", async () => {
    const ctx = await makeCtx();
    const members = await ctx.store.count("members", { where: { gym_id: ctx.gym.id } });
    const { run } = await importZenPlannerFile(ctx, { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: false, mode: "dry_run" });
    expect(run).toMatchObject({ status: "succeeded", mode: "dry_run" });
    expect(run.stats).toMatchObject({ issues_created: 2, members_created: 2, applied: false });
    expect(await ctx.store.count("members", { where: { gym_id: ctx.gym.id } })).toBe(members);
    expect(await zpIssues(ctx)).toHaveLength(0);
    await expect(importZenPlannerFile(ctx, { text: DECLINED + "ZP-104,A,B,a@b.co,,X,11/01/2026,5,Declined\n", fileName: "x.csv", kind: "declined", complete: false, mode: "live" })).rejects.toThrow(/Preview this exact file/);
    await expect(importZenPlannerFile(ctx, { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: true, mode: "live" })).rejects.toThrow(/Preview this exact file/);
  });

  it("import creates linked members once, keeps failed vs overdue apart, preserves staff work on re-import", async () => {
    const ctx = await makeCtx();
    await importZenPlannerFile(ctx, { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: false, mode: "dry_run" });
    const { run } = await importZenPlannerFile(later(ctx, 1), { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: false, mode: "live" });
    expect(run).toMatchObject({ status: "succeeded", mode: "live" });
    const nia = (await ctx.store.first("members", { where: { gym_id: ctx.gym.id, zenplanner_person_id: "ZP-101" } }))!;
    expect(nia).toMatchObject({ source: "zenplanner", phone: "+15557770001" });
    const failed = await zpIssues(ctx);
    expect(failed.map((i) => i.kind)).toEqual(["failed_payment", "failed_payment"]);
    await setFollowup(ctx, { issueId: failed[0].id, followup: "promised_to_pay", notes: "Paying Friday" });

    // Balances file (no person ID column): matches Nia by email, adds Bo, never touches failed payments.
    await importZenPlannerFile(later(ctx, 2), { text: BALANCES, fileName: "bal.csv", kind: "balances", complete: true, mode: "dry_run" });
    await importZenPlannerFile(later(ctx, 3), { text: BALANCES, fileName: "bal.csv", kind: "balances", complete: true, mode: "live" });
    const all = await zpIssues(ctx);
    expect(all.filter((i) => i.kind === "overdue_balance")).toHaveLength(2);
    expect(all.filter((i) => i.kind === "failed_payment" && i.status === "open")).toHaveLength(2);
    expect(await ctx.store.count("members", { where: { gym_id: ctx.gym.id, zenplanner_person_id: "ZP-101" } })).toBe(1);

    // Re-import the declined file: no duplicates, notes and follow-up kept.
    await importZenPlannerFile(later(ctx, 4), { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: false, mode: "dry_run" });
    await importZenPlannerFile(later(ctx, 5), { text: DECLINED, fileName: "declined.csv", kind: "declined", complete: false, mode: "live" });
    expect(await zpIssues(ctx)).toHaveLength(4);
    expect(await ctx.store.get("billing_issues", failed[0].id)).toMatchObject({ followup_status: "promised_to_pay", staff_notes: "Paying Friday", status: "open" });
  });

  it("a complete file resolves only its own kind; a partial file resolves nothing", async () => {
    const ctx = await makeCtx();
    const go = async (text: string, kind: "declined" | "balances", complete: boolean, t: number) => {
      await importZenPlannerFile(later(ctx, t), { text, fileName: "f.csv", kind, complete, mode: "dry_run" });
      return importZenPlannerFile(later(ctx, t + 1), { text, fileName: "f.csv", kind, complete, mode: "live" });
    };
    await go(DECLINED, "declined", false, 0);
    await go(BALANCES, "balances", false, 2);
    const header = DECLINED.split("\n")[0] + "\n";
    const onlyOmar = header + DECLINED.split("\n").filter((l) => l.startsWith("ZP-103")).join("\n") + "\n";
    await go(onlyOmar, "declined", false, 4);
    expect((await zpIssues(ctx)).filter((i) => i.status === "open")).toHaveLength(4);
    const { run } = await go(onlyOmar, "declined", true, 6);
    expect(run.stats).toMatchObject({ issues_resolved: 1 });
    const open = (await zpIssues(ctx)).filter((i) => i.status === "open");
    expect(open.map((i) => i.kind).sort()).toEqual(["failed_payment", "overdue_balance", "overdue_balance"]);
  });

  it("an unusable file records the columns for fixing and changes nothing", async () => {
    const ctx = await makeCtx();
    const { run, parsed } = await importZenPlannerFile(ctx, { text: `Email,Owed\na@example.com,10\n`, fileName: "odd.csv", kind: "balances", complete: false, mode: "dry_run" });
    expect(parsed.problems.length).toBeGreaterThan(0);
    expect(run).toMatchObject({ status: "failed" });
    expect((run.stats as { headers: string[] }).headers).toEqual(["Email", "Owed"]);
    const fixed = await importZenPlannerFile(ctx, { text: `Email,Owed\na@example.com,10\n`, fileName: "odd.csv", kind: "balances", complete: false, mode: "dry_run", mapping: { amount: "Owed", email: "Email" } });
    expect(fixed.run.status).toBe("succeeded");
    expect(fixed.run.stats).toMatchObject({ skipped: 1 }); // no name for a new person: skipped, not invented
  });
});

describe("redirect after an action", () => {
  it("keeps the #anchor after the query so the right tab still opens", async () => {
    const { withParam } = await import("@/lib/ctx");
    expect(withParam("/app/settings?tab=integrations#zenplanner", "err", "x y")).toBe("/app/settings?tab=integrations&err=x+y#zenplanner");
    expect(withParam("/a?msg=old", "msg", "new")).toBe("/a?msg=new");
  });
});
