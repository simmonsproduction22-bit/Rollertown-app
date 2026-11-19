import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const sent = vi.hoisted(() => ({ sms: [] as { to: string; sid: string; callback?: string }[], n: 0 }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, _b: string, _f?: string, callback?: string) => { const sid = `SM${String(++sent.n).padStart(32, "0")}`; sent.sms.push({ to, sid, callback }); return { providerId: sid, status: "queued" }; }) }));
vi.mock("@/lib/env", async (orig) => {
  const real = await orig<typeof import("@/lib/env")>();
  return { ...real, env: new Proxy(real.env, { get: (t, k) => (k === "outreachSendEnabled" ? true : k === "appUrl" ? "https://gym.example.com" : (t as Record<string | symbol, unknown>)[k]) }) };
});
import { DEFAULT_MISSED_CALLS } from "@/lib/domain/settings";
import { recordCall } from "@/lib/services/calls";
import { createLead, sendThreadMessage, threadFor } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { smsDeliveryUpdate } from "@/lib/services/sms-status";
import { makeCtx } from "./helpers";

async function gymCtx(): Promise<Ctx> {
  const ctx = await makeCtx();
  return { ...ctx, gym: { ...ctx.gym, settings: { ...ctx.gym.settings, missed_calls: { ...DEFAULT_MISSED_CALLS, text_back_enabled: true } } } };
}
beforeEach(() => { sent.sms.length = 0; });

describe("text delivery reports", () => {
  it("asks Twilio to report delivery, and marks a text delivered", async () => {
    const ctx = await gymCtx();
    const lead = await createLead(ctx, { firstName: "Del", phone: "(555) 300-9000", source: "manual" }, { trigger: null });
    const t = await threadFor(ctx, { leadId: lead.id });
    await sendThreadMessage(ctx, { threadId: t.id, body: "Hi Del" });
    expect(sent.sms[0].callback).toBe("https://gym.example.com/api/webhooks/sms/status?gym=demo-mma");
    expect(await smsDeliveryUpdate(ctx, { sid: sent.sms[0].sid, status: "sent" })).toBe("ignored");
    expect(await smsDeliveryUpdate(ctx, { sid: sent.sms[0].sid, status: "delivered" })).toBe("delivered");
    // A late "failed" for the same text doesn't undo delivered.
    expect(await smsDeliveryUpdate(ctx, { sid: sent.sms[0].sid, status: "undelivered", errorCode: "30003" })).toBe("ignored");
    expect((await ctx.store.first("messages", { where: { provider_id: sent.sms[0].sid } }))?.status).toBe("delivered");
    expect(await smsDeliveryUpdate(ctx, { sid: "SMnotours", status: "failed" })).toBe("ignored");
  });

  it("a text-back to a landline shows as failed on the missed call, with a reason staff can act on", async () => {
    const ctx = await gymCtx();
    const call = await recordCall(ctx, { provider: "twilio", callSid: "CAland1", from: "+15553009001", outcome: "missed" });
    expect(call.text_back_status).toBe("sent");
    await smsDeliveryUpdate(ctx, { sid: sent.sms[0].sid, status: "undelivered", errorCode: "30006" });
    expect(await ctx.store.get("call_events", call.id)).toMatchObject({ text_back_status: "failed", text_back_note: expect.stringMatching(/landline.*Call them/) });
    expect(await ctx.store.first("messages", { where: { provider_id: sent.sms[0].sid } })).toMatchObject({ status: "failed", error: expect.stringMatching(/landline/) });
    // The call is still waiting for a call-back.
    expect((await ctx.store.get("call_events", call.id))?.followup_status).toBe("open");
  });
});
