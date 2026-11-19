import { z } from "zod";
import type { GymSettings, MissedCallSettings, StaffAlertSettings } from "@/lib/data/types";

export const DEFAULT_SETTINGS: GymSettings = {
  cancellation: { window_hours: 12, late_cancel_fee_cents: 1500, no_show_fee_cents: 2000, late_cancel_consumes_credit: true },
  refunds: { package_refund_mode: "unused_prorated", membership_refund_days: 7, allow_staff_override: true },
  reminders: { class_hours_before: [24, 2], private_hours_before: [24, 2], channels: ["email", "sms"] },
  retention: { inactive_days: 10, package_low_credits: 2, membership_expiring_days: 14 },
  booking: { open_days_ahead: 14, waitlist_auto_promote: true, require_waiver: true },
  dunning: { retry_days: [1, 3, 5, 7], channels: ["email", "sms"] },
  packages: { default_expiration_days: 90 },
  fee_paid_by: "business",
  payouts: { schedule: "weekly" },
};

/** Off until a manager turns it on in Messages → Missed calls. */
export const DEFAULT_MISSED_CALLS: MissedCallSettings = {
  text_back_enabled: false,
  text_back: "Hi, this is {gym_name}. Sorry we missed your call! How can we help? Reply here and we'll get right back to you. Reply STOP to opt out.",
  forward_to: null,
  ring_seconds: 20,
  voicemail_enabled: false,
};
/** 9pm to 8am, gym's local time: no automated texts or emails. */
export const DEFAULT_QUIET_HOURS = { start: 21, end: 8 };

export const missedCallSettings = (s: GymSettings): MissedCallSettings => ({ ...DEFAULT_MISSED_CALLS, ...(s.missed_calls ?? {}) });
export const quietHours = (s: GymSettings) => s.quiet_hours ?? DEFAULT_QUIET_HOURS;
/** No addresses until a manager adds them, so nothing is sent by default. */
export const DEFAULT_STAFF_ALERTS: StaffAlertSettings = { email: null, phone: null, new_lead: true, missed_call: true, reply: true, waiting_minutes: 30 };
/** Choices for the "still waiting" reminder. */
export const WAITING_MINUTES = [15, 30, 60, 120] as const;
/** Plain starting replies: no prices or offers. Placeholders: {first_name}, {gym_name}, {link}. */
export const DEFAULT_LEAD_REPLIES = [
  { name: "Book a free trial", body: "Hi {first_name}! You can pick a time for your free trial class here: {link}" },
  { name: "Class schedule", body: "Here's our class schedule, {first_name}: {link} Beginners are welcome in any fundamentals class." },
  { name: "Good time to call?", body: "Thanks {first_name}! What's a good time today to give you a quick call? - {gym_name}" },
];
export const leadReplies = (s: GymSettings) => s.lead_replies ?? DEFAULT_LEAD_REPLIES;
/** Saved replies with the placeholders filled for one person. */
export function filledReplies(s: GymSettings, v: { firstName: string | null; gymName: string; link: string }) {
  const vars: Record<string, string> = { first_name: v.firstName && v.firstName !== "Unknown" ? v.firstName : "there", gym_name: v.gymName, link: v.link };
  return leadReplies(s).map((r) => ({ name: r.name, body: r.body.replace(/\{\s*([a-z_]+)\s*\}/gi, (w, k: string) => vars[k.toLowerCase()] ?? w) }));
}
export const staffAlerts = (s: GymSettings): StaffAlertSettings => ({ ...DEFAULT_STAFF_ALERTS, ...s.staff_alerts });

const hours = z.array(z.number().int().min(0).max(168)).max(4);
const channels = z.array(z.enum(["email", "sms"])).max(2);

export const settingsSchema = z.object({
  cancellation: z.object({
    window_hours: z.number().int().min(0).max(168),
    late_cancel_fee_cents: z.number().int().min(0).max(100_000),
    no_show_fee_cents: z.number().int().min(0).max(100_000),
    late_cancel_consumes_credit: z.boolean(),
  }),
  refunds: z.object({
    package_refund_mode: z.enum(["unused_prorated", "full_if_unused", "none"]),
    membership_refund_days: z.number().int().min(0).max(90),
    allow_staff_override: z.boolean(),
  }),
  reminders: z.object({ class_hours_before: hours, private_hours_before: hours, channels }),
  retention: z.object({
    inactive_days: z.number().int().min(1).max(90),
    package_low_credits: z.number().int().min(0).max(20),
    membership_expiring_days: z.number().int().min(1).max(60),
  }),
  booking: z.object({ open_days_ahead: z.number().int().min(1).max(90), waitlist_auto_promote: z.boolean(), require_waiver: z.boolean() }),
  dunning: z.object({ retry_days: z.array(z.number().int().min(1).max(30)).max(6), channels }),
  packages: z.object({ default_expiration_days: z.number().int().min(1).max(730) }),
  fee_paid_by: z.enum(["business", "customer"]).optional(),
  payouts: z.object({ schedule: z.enum(["weekly", "biweekly"]) }).optional(),
  missed_calls: z.object({
    text_back_enabled: z.boolean(),
    text_back: z.string().trim().min(1).max(320),
    forward_to: z.string().regex(/^\+[1-9]\d{7,14}$/).nullable(),
    ring_seconds: z.number().int().min(5).max(60),
    voicemail_enabled: z.boolean().optional(),
    text_back_after_hours: z.string().trim().min(1).max(320).nullable().optional(),
  }).optional(),
  quiet_hours: z.object({ start: z.number().int().min(0).max(23), end: z.number().int().min(0).max(23) }).optional(),
  lead_replies: z.array(z.object({ name: z.string().trim().min(1).max(40), body: z.string().trim().min(1).max(480) })).max(8).optional(),
  staff_alerts: z.object({ email: z.string().email().nullable(), phone: z.string().regex(/^\+[1-9]\d{6,14}$/).nullable(), new_lead: z.boolean(), missed_call: z.boolean(), reply: z.boolean(), waiting_minutes: z.number().int().min(5).max(24 * 60).nullable().optional() }).optional(),
});

export function withDefaults(s: Partial<GymSettings> | null | undefined): GymSettings {
  return { ...DEFAULT_SETTINGS, ...(s ?? {}) } as GymSettings;
}
