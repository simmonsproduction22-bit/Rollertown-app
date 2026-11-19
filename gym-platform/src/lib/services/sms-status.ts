/**
 * Twilio's delivery report for a text we sent (StatusCallback). Marks the
 * message delivered or failed, and a failed missed-call text-back shows as
 * failed on the call, so staff know to phone instead. The reason shows on the
 * message in the lead's history and the inbox.
 */
import type { Ctx } from "./context";

/** Common Twilio error codes, in words staff can act on. Others show the code. */
const TWILIO_ERRORS: Record<string, string> = {
  "30003": "The phone is off or out of service.",
  "30005": "That number doesn't exist or can't get texts.",
  "30006": "It's a landline or a carrier that can't get texts. Call them instead.",
  "30007": "The carrier blocked it as possible spam.",
  "21610": "They've blocked texts from this number (STOP at the carrier).",
};
export const twilioErrorText = (code?: string | null) => (code ? TWILIO_ERRORS[code] ?? `Not delivered (Twilio error ${code}).` : "Not delivered.");

export async function smsDeliveryUpdate(ctx: Ctx, a: { sid: string; status: string; errorCode?: string | null }): Promise<"delivered" | "failed" | "ignored"> {
  const final = a.status === "delivered" ? "delivered" : a.status === "undelivered" || a.status === "failed" ? "failed" : null;
  if (!a.sid || !final) return "ignored";
  const msg = await ctx.store.first("messages", { where: { gym_id: ctx.gym.id, provider_id: a.sid } });
  if (!msg || msg.direction !== "outbound" || msg.status === final) return "ignored";
  // Reports can arrive out of order; a delivered text stays delivered.
  if (msg.status === "delivered") return "ignored";
  const why = final === "failed" ? twilioErrorText(a.errorCode) : null;
  await ctx.store.update("messages", msg.id, { status: final, error: why });
  if (final === "failed") {
    // Was this the automatic text-back for a missed call? (Sent with no staff user or sequence.)
    if (!msg.sent_by_user && !msg.automation_id) {
      const calls = await ctx.store.list("call_events", { where: { gym_id: ctx.gym.id, thread_id: msg.thread_id, text_back_status: "sent" } });
      const call = calls.find((c) => Math.abs(new Date(c.created_at).getTime() - new Date(msg.created_at).getTime()) < 5 * 60_000);
      if (call) await ctx.store.update("call_events", call.id, { text_back_status: "failed", text_back_note: why });
    }
  }
  return final;
}

/**
 * Delivery reports Twilio never sent: Twilio suggests looking up a text whose
 * status hasn't settled after 12 hours. Checks this gym's outbound texts
 * still "queued" or "sent" from 12 to 24 hours ago (newest first, `max` per
 * run), and records the final status the same way a report would.
 */
export async function pollUnsettledTexts(
  ctx: Ctx,
  fetchStatus: (sid: string) => Promise<{ status: string; errorCode: string | null } | null>,
  max = 25,
): Promise<number> {
  const now = ctx.now().getTime();
  const from = new Date(now - 24 * 3_600_000).toISOString();
  const rows = await ctx.store.list("messages", {
    where: { gym_id: ctx.gym.id, direction: "outbound", status: { in: ["queued", "sent"] }, created_at: { lte: new Date(now - 12 * 3_600_000).toISOString() } },
    order: { column: "created_at", ascending: false },
    limit: max,
  });
  let settled = 0;
  for (const m of rows.filter((r) => r.created_at >= from && r.provider_id)) {
    const r = await fetchStatus(m.provider_id!);
    if (r && (await smsDeliveryUpdate(ctx, { sid: m.provider_id!, status: r.status, errorCode: r.errorCode })) !== "ignored") settled++;
  }
  return settled;
}
