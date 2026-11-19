import type { TableName } from "./types";

/** Column defaults the demo store applies on insert (mirrors SQL defaults). */
export function defaultsFor(table: TableName): Record<string, unknown> {
  const now = new Date().toISOString();
  const base: Record<string, unknown> = { created_at: now };
  switch (table) {
    case "members":
      return { ...base, updated_at: now, status: "active", tags: [], sms_opt_in: true, email_opt_in: true, joined_on: now.slice(0, 10), user_id: null, family_id: null, home_location_id: null, email: null, phone: null, date_of_birth: null, emergency_contact: null, medical_notes: null, pickup_notes: null, notes: null, stripe_customer_id: null, external_ref: null, source: "internal", mindbody_client_id: null, zenplanner_person_id: null, last_attended_at: null };
    case "class_bookings":
      return { ...base, status: "booked", waitlist_position: null, is_trial: false, is_drop_in: false, entitlement_id: null, membership_id: null, source: "app", cancelled_at: null, fee_cents: 0 };
    case "check_ins":
      return { checked_in_at: now, session_id: null, location_id: null, checked_in_by: null };
    case "transactions":
      return { ...base, member_id: null, coach_id: null, product_id: null, membership_id: null, discount_cents: 0, platform_fee_cents: 0, refunded_cents: 0, status: "pending", payer_email: null, stripe_payment_intent_id: null, stripe_charge_id: null, transfer_group: null, failure_reason: null, attempt_count: 1, next_retry_at: null, receipt_number: null, stripe_invoice_id: null, dispute_status: null, disputed_cents: 0 };
    case "integration_connections":
      return { ...base, updated_at: now, external_site_id: null, status: "disconnected", sync_mode: "off", last_sync_at: null, last_error: null, update_url: null };
    case "sync_runs":
      return { ...base, trigger: "cron", status: "running", stats: {}, error: null, started_by: null, started_at: now, finished_at: null };
    case "billing_issues":
      return { ...base, transaction_id: null, amount_cents: 0, membership_name: null, occurred_on: null, billing_status: null, detail: null, status: "open", resolved_at: null, resolved_reason: null, followup_status: "not_contacted", last_contact_at: null, staff_notes: null, first_seen_at: now, last_seen_at: now };
    case "billing_recoveries":
      return { ...base, reverses_id: null, note: null, recorded_by: null, recorded_by_label: null };
    case "message_templates":
      return { ...base, updated_at: now, purpose: "billing", subject: null, is_active: true };
    case "outreach_attempts":
      return { ...base, template_id: null, to_address: null, subject: null, body: null, error: null, idempotency_key: null, sent_by: null, sent_by_label: null };
    case "stripe_events":
      return { ...base, gym_id: null, status: "processing", error: null, received_at: now, processed_at: null };
    case "splits":
      return { ...base, reversed_cents: 0, stripe_transfer_id: null, payout_id: null, coach_id: null };
    case "entitlements":
      return { purchased_at: now, credits_used: 0, status: "active", migrated: false, coach_id: null, transaction_id: null, expires_at: null };
    case "credit_ledger":
    case "audit_log":
      return { ...base, ref_id: null, details: {} };
    case "messages":
      return { ...base, status: "sent", provider_id: null, sent_by_user: null, automation_id: null };
    case "message_threads":
      return { last_message_at: now, unread_count: 0, is_archived: false, coach_id: null, member_id: null, lead_id: null, contact_phone: null, contact_email: null };
    case "leads":
      return { ...base, stage: "new", stage_changed_at: now, source: "web_form", last_name: null, email: null, phone: null, interest: null, owner_coach_id: null, member_id: null, trial_session_id: null, lost_reason: null, notes: null, sms_opt_out: false, email_opt_out: false, last_contact_at: null, next_follow_up_at: null, contact_attempts: 0, assigned_user_id: null, assigned_label: null, merged_into_id: null };
    case "call_events":
      return { ...base, provider: "manual", provider_call_sid: null, to_phone: null, dial_status: null, lead_id: null, member_id: null, thread_id: null, text_back_status: "none", text_back_note: null, followup_status: "open", callback_attempts: 0, last_outcome: null, handled_by: null, handled_by_label: null, handled_at: null, notes: null, voicemail_url: null, voicemail_seconds: null };
    case "lead_activities":
      return { ...base, outcome: null, body: null, created_by: null, created_by_label: null };
    case "automation_runs":
      return { ...base, member_id: null, lead_id: null, last_error: null };
    case "notifications_outbox":
      return { ...base, send_after: now, sent_at: null, status: "queued", error: null, subject: null, ref_id: null };
    case "private_bookings":
      return { ...base, status: "confirmed", room_id: null, booked_by_email: null, booked_by_name: null, notes: null, entitlement_id: null, transaction_id: null, cancelled_at: null, reminder_sent_at: null };
    case "gym_invites":
      return { ...base, coach_id: null, invited_by: null, accepted_at: null, accepted_by: null, revoked_at: null };
    case "class_series":
      return { ...base, location_id: null, room_id: null, coach_id: null, ends_on: null, is_active: true };
    case "class_sessions":
      return { ...base, series_id: null, location_id: null, room_id: null, coach_id: null, is_cancelled: false, notes: null };
    case "refunds":
      return { ...base, credits_action: "none", credits_changed: 0, policy_applied: null, was_override: false, stripe_refund_id: null, created_by: null };
    case "products":
      return { ...base, coach_id: null, description: null, interval: null, class_credits: null, lesson_credits: null, unlimited_classes: false, lesson_type_id: null, expires_after_days: null, coach_split_bps: null, family_eligible: false, sibling_discount_bps: 0, max_per_member: null, is_public: true, is_active: true, stripe_price_id: null, contract_months: null, signup_fee_cents: 0, freeze_allowed: true, freeze_max_days_year: 90, freeze_fee_cents: 0 };
    case "gyms":
      return { ...base, updated_at: now, tier: "premium", currency: "usd", phone: null, website: null, google_review_url: null, logo_path: null, brand_color: "#e11d48", stripe_account_id: null, stripe_charges_enabled: false, stripe_payouts_enabled: false, is_public: true };
    case "private_booking_participants":
      return { price_cents: 0, transaction_id: null, entitlement_id: null };
    case "coach_ledger_entries":
      return { ...base, status: "unpaid", private_booking_id: null, member_id: null, transaction_id: null, entitlement_id: null, mat_rent_charge_id: null, payout_period_id: null, created_by: null };
    case "coach_payout_periods":
      return { ...base, status: "paid", paid_at: now, paid_by: null, paid_by_label: null, reference: null, note: null, entry_count: 0 };
    default:
      return base;
  }
}
