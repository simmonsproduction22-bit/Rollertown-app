import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { finishScheduledCancellations } from "@/lib/services/memberships";
import { serviceStore } from "@/lib/data";
import { payments } from "@/lib/payments/stripe";
import { loadGym, type Ctx } from "@/lib/services/context";
import { runDueAutomations } from "@/lib/services/comms";
import { retryFailedPayment } from "@/lib/services/dunning";
import { sendSms, smsProvider } from "@/lib/messaging/sms";
import { pollUnsettledTexts } from "@/lib/services/sms-status";
import { remindWaitingLeads } from "@/lib/services/leads";
import { gymSmsFrom } from "@/lib/services/sms-from";
import { emailProvider } from "@/lib/messaging/email";
import { materializeSessions } from "@/lib/services/onboarding";
import { getMindbodyConnection, runBillingSync } from "@/lib/services/billing-sync";
import { liveSyncAllowed } from "@/lib/integrations/mindbody/capabilities";
import { log } from "@/lib/log";

/**
 * Run every 15 minutes (Vercel Cron / Supabase pg_cron → HTTP). Protected by
 * `Authorization: Bearer $CRON_SECRET`. Sends due reminders, automation steps,
 * retries failed payments per the dunning schedule, and keeps recurring
 * classes materialized through the booking window.
 */
export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const given = Buffer.from(req.headers.get("authorization") ?? ""), want = Buffer.from(`Bearer ${secret ?? ""}`);
  if (!secret || given.length !== want.length || !timingSafeEqual(given, want)) return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  const store = await serviceStore();
  const now = new Date();
  const summary: Record<string, number> = { reminders: 0, automations: 0, retries: 0, sessions: 0 };
  for (const g of await store.list("gyms")) {
    const ctx: Ctx = { store, gym: await loadGym(store, g.id), actor: { userId: null, label: "cron", role: "system" }, payments: payments(), now: () => now };
    for (const o of (await store.list("notifications_outbox", { where: { gym_id: g.id, status: "queued" } })).filter((x) => x.send_after <= now.toISOString())) {
      const r = o.channel === "sms" ? await sendSms(o.to_address, o.body, await gymSmsFrom(ctx.store, ctx.gym.id)) : await emailProvider().send({ to: o.to_address, subject: o.subject ?? g.name, text: o.body });
      await store.update("notifications_outbox", o.id, { status: r.status === "failed" ? "failed" : "sent", sent_at: now.toISOString(), error: r.error ?? null });
      summary.reminders++;
    }
    summary.automations += await runDueAutomations(ctx);
    // Someone has been waiting on the gym too long: remind the desk once.
    summary.waiting_reminders = (summary.waiting_reminders ?? 0) + (await remindWaitingLeads(ctx));
    // Texts whose delivery report never came: ask Twilio (12 to 24 hours old).
    try {
      const sms = smsProvider();
      summary.texts_settled = (summary.texts_settled ?? 0) + (await pollUnsettledTexts(ctx, (sid) => sms.fetchStatus(sid)));
    } catch (e) {
      log.warn("cron.sms_poll.skipped", { gym: g.id, error: e instanceof Error ? e.message : String(e) });
    }
    summary.sessions += await materializeSessions(ctx);
    summary.cancellations = (summary.cancellations ?? 0) + (await finishScheduledCancellations(ctx));
    for (const t of (await store.list("transactions", { where: { gym_id: g.id, status: "failed" } })).filter((x) => x.next_retry_at && x.next_retry_at <= now.toISOString())) {
      await retryFailedPayment(ctx, t.id);
      summary.retries++;
    }
    // Billing issues: this app's own failed payments always; Mindbody only in live
    // mode once its API checks are verified. Dry runs are manual only.
    try {
      await runBillingSync(ctx, { source: "internal", trigger: "cron" });
      summary.billing_syncs = (summary.billing_syncs ?? 0) + 1;
      const mb = await getMindbodyConnection(ctx);
      if (mb?.sync_mode === "live" && liveSyncAllowed()) {
        await runBillingSync(ctx, { source: "mindbody", trigger: "cron" });
        summary.billing_syncs++;
      }
    } catch (e) {
      log.warn("cron.billing_sync.skipped", { gym: g.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return NextResponse.json({ success: true, data: summary });
}
