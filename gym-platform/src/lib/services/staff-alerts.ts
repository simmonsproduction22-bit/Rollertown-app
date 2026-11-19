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
import { DESK_ROLES } from "@/lib/auth/roles";

export type StaffAlertKind = "new_lead" | "missed_call" | "reply" | "waiting";
/** One reply alert per conversation in this window, so a back-and-forth doesn't page staff each message. */
export const REPLY_ALERT_QUIET_MINUTES = 30;
const SUBJECT: Record<StaffAlertKind, string> = { new_lead: "New lead", missed_call: "Missed call", reply: "New text", waiting: "Still waiting" };

/** The email of the desk user a lead is assigned to, if the app knows it (their invite email). */
async function assigneeEmail(ctx: Ctx, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const rows = await ctx.store.list("gym_users", { where: { gym_id: ctx.gym.id, user_id: userId } });
  const row = rows.find((r) => (DESK_ROLES as readonly string[]).includes(r.role) && r.invited_email);
  return row?.invited_email?.toLowerCase() ?? null;
}

/**
 * `assignedTo`: the user the lead is assigned to. They also get the alert by
 * email (same on/off switches), so the person following a lead up hears
 * when that lead calls or texts.
 */
export async function alertStaff(ctx: Ctx, kind: StaffAlertKind, a: { who: string; detail?: string | null; path: string; refId: string; assignedTo?: string | null }): Promise<number> {
  try {
    const cfg = staffAlerts(ctx.gym.settings);
    if (kind === "waiting" ? cfg.waiting_minutes == null : !cfg[kind]) return 0;
    const mine = await assigneeEmail(ctx, a.assignedTo);
    if (!cfg.email && !cfg.phone && !mine) return 0;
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
    if (mine && mine !== cfg.email?.toLowerCase()) jobs.push({ channel: "email", to: mine, subject: `[${ctx.gym.name}] Your lead: ${line}`.slice(0, 200), body: `${line}\n\nThis lead is assigned to you. Open it: ${link}` });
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

/** Email a desk user that a lead was just handed to them (not when they took it themselves). Never throws. */
export async function alertAssignee(ctx: Ctx, userId: string, a: { who: string; path: string; refId: string }): Promise<boolean> {
  try {
    if (userId === ctx.actor.userId) return false;
    const to = await assigneeEmail(ctx, userId);
    if (!to) return false;
    const now = ctx.now().toISOString();
    const subject = `[${ctx.gym.name}] Lead assigned to you: ${a.who}`.slice(0, 200);
    const body = `${ctx.actor.label} gave you a lead to follow up: ${a.who}.\n\nOpen it: ${env.appUrl}${a.path}`;
    let status: "sent" | "failed" | "cancelled" = "cancelled", error: string | null = "Not sent: OUTREACH_SEND_ENABLED is off on this server.";
    if (env.outreachSendEnabled) {
      const r = await emailProvider().send({ to, subject, text: body });
      status = r.status === "failed" ? "failed" : "sent";
      error = r.error ?? null;
    }
    await ctx.store.insert("notifications_outbox", { gym_id: ctx.gym.id, channel: "email", to_address: to, subject, body, category: "alert", ref_id: a.refId, send_after: now, sent_at: status === "sent" ? now : null, status, error, created_at: now });
    return status === "sent";
  } catch (e) {
    console.error("assignee alert failed", e instanceof Error ? e.message : e);
    return false;
  }
}
