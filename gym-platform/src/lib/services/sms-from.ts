import type { Store } from "@/lib/data/store";
import { env } from "@/lib/env";
import type { Ctx } from "./context";

/**
 * The number a gym's texts go out from: its own (gym_phone_numbers, set by the
 * platform), or undefined for the deployment's TWILIO_FROM_NUMBER.
 */
export async function gymSmsFrom(store: Store, gymId: string): Promise<string | undefined> {
  const rows = await store.list("gym_phone_numbers", { where: { gym_id: gymId }, order: { column: "created_at", ascending: true } });
  return rows[0]?.phone;
}

/** Twilio reports each conversation text's delivery here (see /api/webhooks/sms/status). */
export const smsStatusCallback = (ctx: Ctx) => `${env.appUrl.replace(/\/$/, "")}/api/webhooks/sms/status?gym=${encodeURIComponent(ctx.gym.slug)}`;
