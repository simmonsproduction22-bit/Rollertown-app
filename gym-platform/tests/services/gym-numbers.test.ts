import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const sent = vi.hoisted(() => ({ sms: [] as { to: string; from?: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async (to: string, _body: string, from?: string) => { sent.sms.push({ to, from }); return { providerId: "mock", status: "sent" }; }) }));
import { createLead, sendThreadMessage, threadFor } from "@/lib/services/comms";
import { gymSmsFrom } from "@/lib/services/sms-from";
import { makeCtx } from "./helpers";

describe("each gym texts from its own number", () => {
  it("uses the gym's registered number, and the shared one when it has none", async () => {
    const ctx = await makeCtx();
    for (const n of await ctx.store.list("gym_phone_numbers", { where: { gym_id: ctx.gym.id } })) await ctx.store.remove("gym_phone_numbers", n.id);
    expect(await gymSmsFrom(ctx.store, ctx.gym.id)).toBeUndefined();
    const lead = await createLead(ctx, { firstName: "Lu", phone: "(555) 300-1000", source: "manual" }, { trigger: null });
    const thread = await threadFor(ctx, { leadId: lead.id });
    await sendThreadMessage(ctx, { threadId: thread.id, body: "Hi Lu" });
    expect(sent.sms.at(-1)).toEqual({ to: "+15553001000", from: undefined });
    await ctx.store.insert("gym_phone_numbers", { gym_id: ctx.gym.id, phone: "+15553009999", label: null, created_at: new Date().toISOString() });
    await sendThreadMessage(ctx, { threadId: thread.id, body: "Hi again" });
    expect(sent.sms.at(-1)).toEqual({ to: "+15553001000", from: "+15553009999" });
  });
});
