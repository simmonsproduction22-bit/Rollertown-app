import { describe, expect, it } from "vitest";
import { centsToDecimal, lessonAccrual, packageLessonShare, payoutPeriodFor, previousPeriod, refundClawback, sessionShareFromPrice, toCsv } from "@/lib/domain/payouts";

describe("payout periods", () => {
  it("weekly periods run Monday to Sunday", () => {
    expect(payoutPeriodFor("2026-11-10", "weekly")).toEqual({ start: "2026-11-09", end: "2026-11-15" }); // Tue
    expect(payoutPeriodFor("2026-11-09", "weekly")).toEqual({ start: "2026-11-09", end: "2026-11-15" }); // Mon
    expect(payoutPeriodFor("2026-11-15", "weekly")).toEqual({ start: "2026-11-09", end: "2026-11-15" }); // Sun
    expect(previousPeriod("2026-11-10", "weekly")).toEqual({ start: "2026-11-02", end: "2026-11-08" });
  });
  it("biweekly periods are 14 days, anchored, and stable across year ends", () => {
    const p = payoutPeriodFor("2026-11-10", "biweekly");
    expect((Date.parse(p.end) - Date.parse(p.start)) / 86_400_000).toBe(13);
    expect(new Date(`${p.start}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(payoutPeriodFor(p.end, "biweekly")).toEqual(p);
    const ny = payoutPeriodFor("2027-01-01", "biweekly");
    expect(ny.start <= "2027-01-01" && ny.end >= "2027-01-01").toBe(true);
  });
});

describe("lesson accrual", () => {
  it("spreads a package pool over its credits to the exact cent", () => {
    const shares = [0, 1, 2].map((i) => packageLessonShare(1000, 3, i));
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(shares.sort()).toEqual([333, 333, 334]);
    expect(packageLessonShare(1000, 3, 3)).toBe(0);
  });
  it("gym-wide package: session price split on the coach's terms", () => {
    // $200 / 10 credits = $20 session; 3% fee → $19.40 net; 60% → $11.64
    expect(sessionShareFromPrice({ paidCents: 20000, originalCredits: 10, lessonIndex: 0, platformFeeBps: 300, coachId: "c", coachSplitBps: 6000 })).toBe(1164);
  });
  it("deducts per-session rent, never goes negative, and is capped by the remaining pool", () => {
    expect(lessonAccrual({ shareCents: 6000, rentCents: 1500 })).toBe(4500);
    expect(lessonAccrual({ shareCents: 1000, rentCents: 1500 })).toBe(0);
    expect(lessonAccrual({ shareCents: 6000, remainingPoolCents: 2500 })).toBe(2500);
    expect(lessonAccrual({ shareCents: 6000, remainingPoolCents: -10 })).toBe(0);
  });
  it("claws back only what the pool no longer covers", () => {
    expect(refundClawback({ accruedCents: 6000, poolNetCents: 6000 })).toBe(0);
    expect(refundClawback({ accruedCents: 6000, poolNetCents: 2000 })).toBe(4000);
    expect(refundClawback({ accruedCents: 6000, poolNetCents: 0 })).toBe(6000);
  });
});

describe("csv", () => {
  it("quotes, escapes and neutralises spreadsheet formulas", () => {
    expect(toCsv([["a", "b,c", 'say "hi"', null], ["=SUM(A1)", "-12.50", "@x", 3]])).toBe('a,"b,c","say ""hi""",\r\n\'=SUM(A1),-12.50,\'@x,3\r\n');
    expect(centsToDecimal(-1205)).toBe("-12.05");
    expect(centsToDecimal(7)).toBe("0.07");
  });
});
