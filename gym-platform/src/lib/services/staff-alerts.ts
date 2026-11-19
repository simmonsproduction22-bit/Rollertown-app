/**
 * Tell the gym's staff when someone is waiting on them: a new lead, a missed
 * call, or a text into the gym inbox. Off until a manager adds an email or
 * phone. Real sends only when OUTREACH_SEND_ENABLED=true; otherwise the alert
 * is recorded as cancelled so testing never messages anyone.
 * An alert never breaks the thing that caused it: errors are recorded, not thrown.
 */
import { isQuietHours } from "@/lib/domain/contact-rules";
import { quietHours, staffAlerts } from "@/lib/domain/settings";
import { env } from "@/lib/env";
import { emailProvider } from "@/lib/messaging/email";
import { sendSms } from "@/lib/messaging/sms";
import { gymSmsFrom } from "./sms-from";
import type { Ctx } from "./context";

export type StaffAlertKind = "new_lead" | "missed_call" | "reply";
/** One reply alert per conversation in this window, so a back-and-forth doesn't page staff each message. */
export const REPLY_ALERT_QUIET_MINUTES = 30;
const SUBJECT: Record<StaffAlertKind, string> = { new_lead: "New lead", missed_call: "Missed call", reply: "New text" };

export async function alertStaff(ctx: Ctx, kind: StaffAlertKind, a: { who: string; detail?: string | null; path: string; refId: string }): Promise<number> {
  try {
    const cfg = staffAlerts(ctx.gym.settings);
    if (!cfg[kind] || (!cfg.email && !cfg.phone)) return 0;
    const now = ctx.now();
    if (kind === "reply") {
      const since = new Date(now.getTime() - REPLY_ALERT_QUIET_MINUTES * 60_000).toISOString();
      const recent = await ctx.store.list("notifications_outbox", { where: { gym_id: ctx.gym.id, category: "alert", ref_id: a.refId } });
      if (recent.some((r) => r.created_at >= since)) return 0;
    }
    const link = `${env.appUrl}${a.path}`;
    const line = `${SUBJECT[kind]}: ${a.who}${a.detail ? ` - ${a.detail}` : ""}`;
    const jobs: { channel: "sms" | "email"; to: string; subject: string | null; body: string }[] = [];
    if (cfg.email) jobs.push({ channel: "email", to: cfg.email, subject: `[${ctx.gym.name}] ${line}`.slice(0, 200), body: `${line}\n\nOpen it: ${link}` });
    // No alert texts to staff during quiet hours (skipped, not queued: the To do list has it in the morning); email still goes.
    if (cfg.phone && !isQuietHours(now, ctx.gym.timezone, quietHours(ctx.gym.settings))) jobs.push({ channel: "sms", to: cfg.phone, subject: null, body: `${ctx.gym.name}: ${line}`.slice(0, 280) + ` ${link}` });
    for (const j of jobs) {
      let status: "sent" | "failed" | "cancelled" = "cancelled", error: string | null = "Not sent: OUTREACH_SEND_ENABLED is off on this server.";
      if (env.outreachSendEnabled) {
        const r = j.channel === "sms" ? await sendSms(j.to, j.body, await gymSmsFrom(ctx.store, ctx.gym.id)) : await emailProvider().send({ to: j.to, subject: j.subject ?? ctx.gym.name, text: j.body });
        status = r.status === "failed" ? "failed" : "sent";
        error = r.error ?? null;
      }
      await ctx.store.insert("notifications_outbox", { gym_id: ctx.gym.id, channel: j.channel, to_address: j.to, subject: j.subject, body: j.body, category: "alert", ref_id: a.refId, send_after: now.toISOString(), sent_at: status === "sent" ? now.toISOString() : null, status, error, created_at: now.toISOString() });
    }
    return jobs.length;
  } catch (e) {
    console.error("staff alert failed", kind, e instanceof Error ? e.message : e);
    return 0;
  }
}
