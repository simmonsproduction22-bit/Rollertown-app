import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
const sent = vi.hoisted(() => ({ email: [] as { to: string; text: string }[] }));
vi.mock("@/lib/messaging/sms", () => ({ sendSms: vi.fn(async () => ({ providerId: "mock", status: "sent" })) }));
vi.mock("@/lib/messaging/email", () => ({ emailProvider: () => ({ name: "mock", send: vi.fn(async (m: { to: string; text: string }) => { sent.email.push(m); return { id: "mock", status: "sent" }; }) }), render: (t: string, v: Record<string, string>) => t.replace(/\{\{\s*(\w+)\s*\}\}/g, (w, k) => v[k] ?? w) }));
import { saveAutomation } from "@/lib/services/automations";
import { createLead, runDueAutomations } from "@/lib/services/comms";
import type { Ctx } from "@/lib/services/context";
import { unsubscribeLeadEmail, unsubscribeToken, verifyUnsubscribeToken } from "@/lib/services/unsubscribe";
import { makeCtx, NOW } from "./helpers";

const at = (ctx: Ctx, hours: number): Ctx => ({ ...ctx, now: () => new Date(NOW.getTime() + hours * 3_600_000) });
beforeEach(() => { sent.email.length = 0; });

async function emailSequence(ctx: Ctx) {
  for (const a of await ctx.store.list("automations", { where: { gym_id: ctx.gym.id } })) await ctx.store.update("automations", a.id, { is_active: false });
  return saveAutomation(ctx, { id: null, name: "Welcome", trigger: "lead_created", isActive: true, steps: [{ delay_hours: 0, channel: "email", template: "Hi {{first_name}}, welcome." }, { delay_hours: 24, channel: "email", template: "Hi again {{first_name}}." }] });
}

describe("email unsubscribe", () => {
  it("tokens can't be forged or moved to another lead", () => {
    const id = "6f1c2c1e-0000-4000-8000-000000000001", other = "6f1c2c1e-0000-4000-8000-000000000002";
    expect(verifyUnsubscribeToken(unsubscribeToken(id))).toBe(id);
    const [, sig] = unsubscribeToken(id).split(".");
    expect(() => verifyUnsubscribeToken(`${other}.${sig}`)).toThrow(/isn't valid/);
    expect(() => verifyUnsubscribeToken(`${id}.xxxx`)).toThrow(/isn't valid/);
    expect(() => verifyUnsubscribeToken("garbage")).toThrow(/isn't valid/);
  });

  it("outside demo mode, no signing key means no links rather than forgeable ones", async () => {
    const { env } = await import("@/lib/env");
    const { qrToken } = await import("@/lib/services/checkin");
    const id = "6f1c2c1e-0000-4000-8000-000000000001";
    const demoToken = unsubscribeToken(id);
    const saved = { demo: process.env.DEMO_MODE, secret: env.webhookSigningSecret };
    try {
      process.env.DEMO_MODE = "false"; (env as { webhookSigningSecret: string }).webhookSigningSecret = "";
      expect(() => unsubscribeToken(id)).toThrow(/WEBHOOK_SIGNING_SECRET/);
      expect(() => qrToken(id)).toThrow(/WEBHOOK_SIGNING_SECRET/);
      (env as { webhookSigningSecret: string }).webhookSigningSecret = "a-real-secret";
      expect(verifyUnsubscribeToken(unsubscribeToken(id))).toBe(id);
      expect(() => verifyUnsubscribeToken(demoToken)).toThrow(/isn't valid/);
    } finally {
      if (saved.demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = saved.demo;
      (env as { webhookSigningSecret: string }).webhookSigningSecret = saved.secret;
    }
  });

  it("every automated email says who sent it and links to unsubscribe; after that, no more emails", async () => {
    const ctx = await makeCtx();
    await emailSequence(ctx);
    const lead = await createLead(ctx, { firstName: "Uma", email: "uma@example.com", source: "web_form" });
    expect(sent.email).toHaveLength(1);
    expect(sent.email[0].text).toContain("Hi Uma, welcome.");
    expect(sent.email[0].text).toContain(ctx.gym.name);
    expect(sent.email[0].text).toMatch(new RegExp(`/u/${lead.id}\\.[\\w-]+`));
    const r = await unsubscribeLeadEmail(ctx, lead.id);
    expect(r.already).toBe(false);
    expect((await unsubscribeLeadEmail(ctx, lead.id)).already).toBe(true);
    // No phone either, so there's nothing left to send: the sequence ends.
    const runs = await ctx.store.list("automation_runs", { where: { lead_id: lead.id } });
    expect(runs.every((x) => x.status !== "running")).toBe(true);
    await runDueAutomations(at(ctx, 25));
    expect(sent.email).toHaveLength(1);
    const acts = await ctx.store.list("lead_activities", { where: { lead_id: lead.id, kind: "opt_out" } });
    expect(acts).toHaveLength(1);
  });

  it("a lead with a phone keeps getting texts, just not emails", async () => {
    const ctx = await makeCtx();
    await emailSequence(ctx);
    const lead = await createLead(ctx, { firstName: "Vic", email: "vic@example.com", phone: "(555) 404-7777", source: "web_form" });
    await unsubscribeLeadEmail(ctx, lead.id);
    expect((await ctx.store.list("automation_runs", { where: { lead_id: lead.id } }))[0].status).toBe("running");
    await runDueAutomations(at(ctx, 25));
    expect(sent.email).toHaveLength(1); // only the one before unsubscribing
  });
});
