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
import type { Store } from "@/lib/data/store";

/** True unless the booking this reminder is about was cancelled, or its class was. Unknown ids are sent as before. */
async function reminderStillWanted(store: Store, refId: string): Promise<boolean> {
  const cb = await store.get("class_bookings", refId);
  if (cb) return cb.status === "booked" && !(await store.get("class_sessions", cb.session_id))?.is_cancelled;
  const pb = await store.get("private_bookings", refId);
  return pb ? pb.status === "confirmed" : true;
}

/**
 * Run every 15 minutes (Netlify scheduled function in netlify/functions/cron.mts). Protected by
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
  const add = (k: string, n: number) => { summary[k] = (summary[k] ?? 0) + n; };
  /** One failing step (or one bad message) must not stop the rest of the run or the other gyms. */
  const step = async (gym: string, name: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) { add("errors", 1); log.error("cron.step_failed", { gym, step: name, error: e instanceof Error ? e.message : String(e) }); }
  };
  for (const g of await store.list("gyms")) {
    let ctx: Ctx;
    try { ctx = { store, gym: await loadGym(store, g.id), actor: { userId: null, label: "cron", role: "system" }, payments: payments(), now: () => now }; }
    catch (e) { add("errors", 1); log.error("cron.gym_failed", { gym: g.id, error: e instanceof Error ? e.message : String(e) }); continue; }
    const due = await store.list("notifications_outbox", { where: { gym_id: g.id, status: "queued", send_after: { lte: now.toISOString() } } }).catch(() => []);
    for (const o of due) {
      await step(g.id, "reminder", async () => {
        // A reminder for a booking that has since been cancelled (or whose class was called off) is not sent.
        if (o.category === "reminder" && o.ref_id && !(await reminderStillWanted(store, o.ref_id))) {
          await store.updateIf("notifications_outbox", o.id, { status: "queued" }, { status: "cancelled" });
          add("reminders_dropped", 1);
          return;
        }
        // Claim it first: if another run already took this message, skip it, so nobody gets the same text twice.
        const mine = await store.updateIf("notifications_outbox", o.id, { status: "queued" }, { status: "sent", sent_at: now.toISOString() });
        if (!mine) return;
        let r: { status: string; error?: string | null };
        try { r = o.channel === "sms" ? await sendSms(o.to_address, o.body, await gymSmsFrom(ctx.store, ctx.gym.id)) : await emailProvider().send({ to: o.to_address, subject: o.subject ?? g.name, text: o.body }); }
        catch (e) { r = { status: "failed", error: e instanceof Error ? e.message : String(e) }; }
        if (r.status === "failed") await store.update("notifications_outbox", o.id, { status: "failed", error: r.error ?? "Could not send" });
        add("reminders", 1);
      });
    }
    await step(g.id, "automations", async () => add("automations", await runDueAutomations(ctx)));
    // Someone has been waiting on the gym too long: remind the desk once.
    await step(g.id, "waiting_leads", async () => add("waiting_reminders", await remindWaitingLeads(ctx)));
    // Texts whose delivery report never came: ask Twilio (12 to 24 hours old).
    await step(g.id, "sms_poll", async () => { const sms = smsProvider(); add("texts_settled", await pollUnsettledTexts(ctx, (sid) => sms.fetchStatus(sid))); });
    await step(g.id, "sessions", async () => add("sessions", await materializeSessions(ctx)));
    await step(g.id, "cancellations", async () => add("cancellations", await finishScheduledCancellations(ctx)));
    const failed = await store.list("transactions", { where: { gym_id: g.id, status: "failed", next_retry_at: { lte: now.toISOString() } } }).catch(() => []);
    for (const t of failed) {
      await step(g.id, "retry", async () => {
        // Claim the retry (clear its due time) so two overlapping runs can't both charge the card.
        if (!(await store.updateIf("transactions", t.id, { status: "failed", next_retry_at: t.next_retry_at }, { next_retry_at: null }))) return;
        // If the attempt itself breaks (network, provider down), put the due time back so the next run tries again.
        try { await retryFailedPayment(ctx, t.id); }
        catch (e) { await store.updateIf("transactions", t.id, { status: "failed", next_retry_at: null }, { next_retry_at: t.next_retry_at }); throw e; }
        add("retries", 1);
      });
    }
    // Billing issues: this app's own failed payments always; Mindbody only in live
    // mode once its API checks are verified. Dry runs are manual only.
    await step(g.id, "billing_sync", async () => {
      await runBillingSync(ctx, { source: "internal", trigger: "cron" });
      add("billing_syncs", 1);
      const mb = await getMindbodyConnection(ctx);
      if (mb?.sync_mode === "live" && liveSyncAllowed()) { await runBillingSync(ctx, { source: "mindbody", trigger: "cron" }); add("billing_syncs", 1); }
    });
  }
  return NextResponse.json({ success: true, data: summary });
}
