import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { qrToken, syncOfflineCheckIns } from "@/lib/services/checkin";
import { DEMO_GUARDIAN_MEMBER_ID, DEMO_MEMBER_ID } from "@/lib/seed/constants";
import { makeCtx, NOW } from "./helpers";

const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);
const scan = (memberId: string, when: Date) => ({ token: qrToken(memberId, when), at: when.toISOString() });

describe("check-ins the kiosk saved while offline", () => {
  it("counts a scan from the last two hours, stamped with the time it was scanned", async () => {
    const ctx = await makeCtx();
    const when = ago(45);
    const r = await syncOfflineCheckIns(ctx, [scan(DEMO_MEMBER_ID, when)]);
    expect(r.done).toEqual([{ name: "Alex Morgan", at: when.toISOString() }]);
    expect(r.late).toEqual([]);
    const rows = await ctx.store.list("check_ins", { where: { member_id: DEMO_MEMBER_ID, checked_in_at: { gte: ago(60).toISOString() } } });
    expect(rows.map((c) => [c.checked_in_at, c.method])).toEqual([[when.toISOString(), "qr"]]);
  });

  it("does not count a scan older than two hours: it is listed for the front desk and logged", async () => {
    const ctx = await makeCtx();
    const when = ago(121);
    const r = await syncOfflineCheckIns(ctx, [scan(DEMO_MEMBER_ID, when)]);
    expect(r.done).toEqual([]);
    expect(r.late).toEqual([{ name: "Alex Morgan", at: when.toISOString() }]);
    expect(await ctx.store.list("check_ins", { where: { member_id: DEMO_MEMBER_ID, checked_in_at: { gte: ago(180).toISOString() } } })).toEqual([]);
    expect((await ctx.store.list("audit_log", { where: { action: "checkin.offline_too_old" } }))).toHaveLength(1);
  });

  it("counts one person once, skips forged or future scans, and keeps going", async () => {
    const ctx = await makeCtx();
    const forged = { token: `${DEMO_GUARDIAN_MEMBER_ID}.20261110.AAAAAAAAAAAAAAAAAAAAAA`, at: ago(10).toISOString() };
    const future = scan(DEMO_GUARDIAN_MEMBER_ID, new Date(NOW.getTime() + 30 * 60_000));
    const r = await syncOfflineCheckIns(ctx, [scan(DEMO_MEMBER_ID, ago(30)), scan(DEMO_MEMBER_ID, ago(29)), forged, future, { nonsense: true }, scan(DEMO_GUARDIAN_MEMBER_ID, ago(20))]);
    expect(r.done.map((d) => d.name)).toEqual(["Alex Morgan", "Priya Shah"]);
    expect(r.skipped.map((s) => s.reason)).toEqual([expect.stringMatching(/expired|Invalid/), expect.stringMatching(/clock/), "Unreadable saved scan."]);
    // Sending the same saved scans again does not double-count.
    const again = await syncOfflineCheckIns(ctx, [scan(DEMO_MEMBER_ID, ago(30))]);
    expect(again.done).toEqual([]);
    expect(again.skipped[0].reason).toMatch(/already checked in/);
  });
});
