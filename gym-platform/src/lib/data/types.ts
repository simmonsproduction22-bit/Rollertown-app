/**
 * Row types mirroring supabase/migrations. snake_case on purpose so rows move
 * between Postgres, the demo store and the API without mapping.
 */
export type UUID = string;
export type ISO = string;

export type Role = "owner" | "manager" | "front_desk" | "head_coach" | "coach" | "independent_coach" | "member" | "guardian";
export type MemberStatus = "lead" | "trial" | "active" | "frozen" | "past_due" | "cancelled" | "alumni";
export type BookingStatus = "booked" | "waitlisted" | "cancelled" | "late_cancelled" | "attended" | "no_show";
export type PrivateStatus = "pending_payment" | "confirmed" | "cancelled" | "late_cancelled" | "completed" | "no_show";
export type ProductKind = "membership" | "class_pack" | "lesson_pack" | "intro" | "drop_in" | "retail" | "testing_fee" | "mat_rent";
export type TxnStatus = "pending" | "succeeded" | "failed" | "refunded" | "partially_refunded";
export type LeadStage = "new" | "contacted" | "trial_booked" | "trial_done" | "joined" | "lost";
export type RentModel = "none" | "flat_monthly" | "per_hour" | "per_session";
export type RoomKind = "mat" | "cage" | "ring" | "bag_area" | "other";

export interface GymSettings {
  cancellation: { window_hours: number; late_cancel_fee_cents: number; no_show_fee_cents: number; late_cancel_consumes_credit: boolean };
  refunds: { package_refund_mode: "unused_prorated" | "full_if_unused" | "none"; membership_refund_days: number; allow_staff_override: boolean };
  reminders: { class_hours_before: number[]; private_hours_before: number[]; channels: ("email" | "sms")[] };
  retention: { inactive_days: number; package_low_credits: number; membership_expiring_days: number };
  booking: { open_days_ahead: number; waitlist_auto_promote: boolean; require_waiver: boolean };
  dunning: { retry_days: number[]; channels: ("email" | "sms")[] };
  packages: { default_expiration_days: number };
  fee_paid_by?: "business" | "customer";
  /** How often the gym pays coaches what the ledger says they're owed. */
  payouts?: { schedule: "weekly" | "biweekly" };
  /** Missed-call handling. Off until a manager turns it on. */
  missed_calls?: MissedCallSettings;
  /** Automated texts and emails wait until this window ends (gym's local time, 24h clock). */
  quiet_hours?: { start: number; end: number };
  /** Tell the gym's staff when a lead, missed call or reply comes in. */
  staff_alerts?: StaffAlertSettings;
  /** Saved replies staff can drop into a text to a lead, then edit before sending. */
  lead_replies?: { name: string; body: string }[];
}
export interface StaffAlertSettings {
  email: string | null;
  /** E.164. No alert texts during quiet hours (they are skipped, not queued); emails always go. */
  phone: string | null;
  new_lead: boolean;
  missed_call: boolean;
  reply: boolean;
  /** Remind once when someone waiting (replied, called, new) hasn't been contacted after this many minutes. null: off. */
  waiting_minutes?: number | null;
}
export interface MissedCallSettings {
  /** Text the caller back automatically after a missed call. */
  text_back_enabled: boolean;
  text_back: string;
  /** Where the gym's phone number rings first (E.164). Empty: every call goes straight to missed. */
  forward_to: string | null;
  ring_seconds: number;
  /** After a missed call, let the caller leave a voicemail (recorded by Twilio). Off by default. */
  voicemail_enabled?: boolean;
  /** Text-back used during quiet hours (gym closed). Empty: the usual text-back. */
  text_back_after_hours?: string | null;
}

export interface Gym {
  id: UUID; name: string; slug: string; timezone: string; currency: string; email: string | null; phone: string | null;
  website: string | null; google_review_url: string | null; logo_path: string | null; brand_color: string; platform_fee_bps: number;
  stripe_account_id: string | null; stripe_charges_enabled: boolean; stripe_payouts_enabled: boolean; onboarding_step: string;
  is_public: boolean; settings: GymSettings; created_at: ISO; updated_at: ISO;
  /** premium (default) or starter. Data flag only for now. */
  tier: "premium" | "starter";
}
export interface Location { id: UUID; gym_id: UUID; name: string; address: string | null; city: string | null; region: string | null; postal: string | null; is_primary: boolean; created_at: ISO }
export interface Room { id: UUID; gym_id: UUID; location_id: UUID; name: string; kind: RoomKind; capacity: number | null; created_at: ISO }
export interface Family { id: UUID; gym_id: UUID; name: string; billing_member_id: UUID | null; created_at: ISO }
export interface Member {
  id: UUID; gym_id: UUID; user_id: UUID | null; family_id: UUID | null; home_location_id: UUID | null; first_name: string; last_name: string;
  email: string | null; phone: string | null; date_of_birth: string | null; status: MemberStatus; emergency_contact: string | null;
  medical_notes: string | null; pickup_notes: string | null; notes: string | null; tags: string[]; stripe_customer_id: string | null;
  external_ref: string | null; source: "internal" | "mindbody" | "zenplanner"; mindbody_client_id: string | null; zenplanner_person_id: string | null; joined_on: string; last_attended_at: ISO | null; sms_opt_in: boolean; email_opt_in: boolean; created_at: ISO; updated_at: ISO;
}
export interface Guardian { id: UUID; gym_id: UUID; child_member_id: UUID; guardian_member_id: UUID | null; guardian_user_id: UUID | null; full_name: string; relationship: string; email: string | null; phone: string | null; can_pickup: boolean; is_primary: boolean; created_at: ISO }
export interface Coach {
  id: UUID; gym_id: UUID; user_id: UUID | null; display_name: string; slug: string; email: string | null; phone: string | null; bio: string | null;
  specialties: string[]; photo_path: string | null; color: string; employment: "staff" | "independent"; default_coach_split_bps: number;
  rent_model: RentModel; rent_amount_cents: number; stripe_account_id: string | null; stripe_payouts_enabled: boolean; accepts_privates: boolean; is_active: boolean; created_at: ISO;
}
export interface GymUser { id: UUID; gym_id: UUID; user_id: UUID; role: Role; coach_id: UUID | null; member_id: UUID | null; location_ids: UUID[] | null; invited_email: string | null; display_name?: string | null; created_at: ISO }
export type InviteRole = "manager" | "front_desk" | "head_coach" | "coach" | "independent_coach";
export interface GymInvite { id: UUID; gym_id: UUID; email: string; name?: string | null; role: InviteRole; coach_id: UUID | null; token_hash: string; invited_by: UUID | null; expires_at: ISO; accepted_at: ISO | null; accepted_by: UUID | null; revoked_at: ISO | null; created_at: ISO }
export interface Discipline { id: UUID; gym_id: UUID; name: string; slug: string; created_at: ISO }
export interface AuditEntry { id?: number; gym_id: UUID; actor_user_id: UUID | null; actor_label: string | null; action: string; entity: string; entity_id: UUID | null; details: Record<string, unknown>; created_at: ISO }

export interface ClassType { id: UUID; gym_id: UUID; discipline_id: UUID | null; name: string; description: string | null; color: string; default_capacity: number; duration_min: number; is_kids: boolean; age_min: number | null; age_max: number | null; allow_drop_in: boolean; drop_in_price_cents: number; allow_trial: boolean; requires_rank_order: number | null; created_at: ISO }
export interface ClassSeries { id: UUID; gym_id: UUID; class_type_id: UUID; location_id: UUID | null; room_id: UUID | null; coach_id: UUID | null; weekday: number; start_time: string; duration_min: number; capacity: number; starts_on: string; ends_on: string | null; is_active: boolean; created_at: ISO }
export interface ClassSession { id: UUID; gym_id: UUID; series_id: UUID | null; class_type_id: UUID; location_id: UUID | null; room_id: UUID | null; coach_id: UUID | null; starts_at: ISO; ends_at: ISO; capacity: number; is_cancelled: boolean; notes: string | null; created_at: ISO }
export interface ClassBooking { id: UUID; gym_id: UUID; session_id: UUID; member_id: UUID; status: BookingStatus; waitlist_position: number | null; is_trial: boolean; is_drop_in: boolean; entitlement_id: UUID | null; membership_id: UUID | null; source: string; cancelled_at: ISO | null; fee_cents: number; created_at: ISO }
export interface CheckIn { id: UUID; gym_id: UUID; member_id: UUID; session_id: UUID | null; location_id: UUID | null; method: "kiosk" | "qr" | "staff" | "api"; checked_in_at: ISO; checked_in_by: UUID | null }
export interface CoachAvailability { id: UUID; gym_id: UUID; coach_id: UUID; weekday: number; start_time: string; end_time: string; location_id: UUID | null }
export interface CoachTimeOff { id: UUID; gym_id: UUID; coach_id: UUID; starts_at: ISO; ends_at: ISO; reason: string | null }
export interface LessonType { id: UUID; gym_id: UUID; coach_id: UUID | null; name: string; description: string | null; duration_min: number; price_cents: number; max_participants: number; per_person_price_cents: number | null; buffer_before_min: number; buffer_after_min: number; room_kinds: RoomKind[]; is_intro: boolean; is_active: boolean; created_at: ISO }
export interface PrivateBooking { id: UUID; gym_id: UUID; coach_id: UUID; lesson_type_id: UUID; room_id: UUID | null; starts_at: ISO; ends_at: ISO; status: PrivateStatus; booked_by_email: string | null; booked_by_name: string | null; notes: string | null; entitlement_id: UUID | null; transaction_id: UUID | null; cancelled_at: ISO | null; reminder_sent_at: ISO | null; created_at: ISO }
export interface PrivateParticipant { id: UUID; gym_id: UUID; booking_id: UUID; member_id: UUID; price_cents: number; transaction_id: UUID | null; entitlement_id: UUID | null }

export interface Product { id: UUID; gym_id: UUID; coach_id: UUID | null; kind: ProductKind; name: string; description: string | null; price_cents: number; interval: "week" | "month" | "year" | null; class_credits: number | null; lesson_credits: number | null; unlimited_classes: boolean; lesson_type_id: UUID | null; expires_after_days: number | null; coach_split_bps: number | null; family_eligible: boolean; sibling_discount_bps: number; max_per_member: number | null; is_public: boolean; is_active: boolean; stripe_price_id: string | null; created_at: ISO;
  /** Membership plans: minimum term in months; null = month-to-month. */
  contract_months: number | null; signup_fee_cents: number; freeze_allowed: boolean; freeze_max_days_year: number; freeze_fee_cents: number }
export interface Membership { id: UUID; gym_id: UUID; member_id: UUID; product_id: UUID; family_id: UUID | null; status: "active" | "frozen" | "past_due" | "cancelled" | "expired"; price_cents: number; discount_bps: number; started_on: string; current_period_end: string; cancel_at_period_end: boolean; cancelled_on: string | null; stripe_subscription_id: string | null; failed_payment_count: number; created_at: ISO }
export interface MembershipHold { id: UUID; gym_id: UUID; membership_id: UUID; starts_on: string; ends_on: string; reason: string | null; fee_cents: number; created_at: ISO }
export interface Entitlement { id: UUID; gym_id: UUID; member_id: UUID; product_id: UUID; coach_id: UUID | null; transaction_id: UUID | null; kind: "class" | "lesson"; credits_total: number; credits_used: number; amount_paid_cents: number; purchased_at: ISO; expires_at: ISO | null; status: "active" | "exhausted" | "expired" | "refunded"; migrated: boolean }
export interface CreditLedger { id?: number; gym_id: UUID; entitlement_id: UUID; delta: number; reason: string; ref_id: UUID | null; created_at: ISO }
export interface PaymentMethod { id: UUID; gym_id: UUID; member_id: UUID; stripe_payment_method_id: string | null; brand: string | null; last4: string | null; exp_month: number | null; exp_year: number | null; is_default: boolean; source: "new" | "migrated" | "updater"; created_at: ISO }
export interface Transaction { id: UUID; gym_id: UUID; member_id: UUID | null; coach_id: UUID | null; product_id: UUID | null; membership_id: UUID | null; description: string; subtotal_cents: number; discount_cents: number; platform_fee_cents: number; total_cents: number; refunded_cents: number; status: TxnStatus; payer_email: string | null; stripe_payment_intent_id: string | null; stripe_charge_id: string | null; transfer_group: string | null; failure_reason: string | null; attempt_count: number; next_retry_at: ISO | null; receipt_number: string | null; created_at: ISO;
  stripe_invoice_id: string | null; dispute_status: DisputeStatus | null; disputed_cents: number }
export type BillingSourceName = "internal" | "mindbody" | "zenplanner" | "manual";
export type ExternalProvider = Exclude<BillingSourceName, "internal">;
export type BillingIssueKind = "failed_payment" | "overdue_balance" | "other";
export type FollowupStatus = "not_contacted" | "contacted" | "promised_to_pay" | "no_response" | "resolved";
export interface IntegrationConnection { id: UUID; gym_id: UUID; provider: ExternalProvider; external_site_id: string | null; status: "disconnected" | "pending_activation" | "active" | "error"; sync_mode: "off" | "dry_run" | "live"; last_sync_at: ISO | null; last_error: string | null; update_url: string | null; created_at: ISO; updated_at: ISO }
export interface SyncRun { id: UUID; gym_id: UUID; source: BillingSourceName; mode: "dry_run" | "live"; trigger: "cron" | "manual"; status: "running" | "succeeded" | "failed"; stats: Record<string, unknown>; error: string | null; started_by: UUID | null; started_at: ISO; finished_at: ISO | null; created_at: ISO }
export interface BillingIssue {
  id: UUID; gym_id: UUID; member_id: UUID; source: BillingSourceName; external_key: string; kind: BillingIssueKind; transaction_id: UUID | null;
  amount_cents: number; membership_name: string | null; occurred_on: string | null; billing_status: string | null; detail: string | null;
  status: "open" | "resolved"; resolved_at: ISO | null; resolved_reason: "paid" | "cleared_at_source" | "staff" | "waived" | null; followup_status: FollowupStatus;
  last_contact_at: ISO | null; staff_notes: string | null; first_seen_at: ISO; last_seen_at: ISO; created_at: ISO;
  /** Who closed it in the app (recorded a payment or waived it). */
  resolved_by?: UUID | null; resolved_by_label?: string | null;
  /** The date the member promised to pay by. */
  promised_on?: string | null;
}
export type RecoveryVia = "card_on_file" | "card_at_desk" | "cash" | "check" | "paid_at_source" | "other";
/** Money collected against a billing issue. Append-only; a mistake is reversed by a negative row. */
export interface BillingRecovery {
  id: UUID; gym_id: UUID; issue_id: UUID; member_id: UUID; amount_cents: number; via: RecoveryVia; reverses_id: UUID | null;
  note: string | null; recorded_by: UUID | null; recorded_by_label: string | null; created_at: ISO;
}
export interface MessageTemplate { id: UUID; gym_id: UUID; purpose: "billing"; name: string; channel: "sms" | "email"; subject: string | null; body: string; is_active: boolean; created_at: ISO; updated_at: ISO }
export interface OutreachAttempt { id: UUID; gym_id: UUID; issue_id: UUID; member_id: UUID; channel: "sms" | "email" | "call" | "in_person"; template_id: UUID | null; to_address: string | null; subject: string | null; body: string | null; status: "sent" | "failed" | "not_sent" | "logged"; error: string | null; idempotency_key: string | null; sent_by: UUID | null; sent_by_label: string | null; created_at: ISO }
export type DisputeStatus = "needs_response" | "under_review" | "won" | "lost" | "warning_needs_response" | "warning_under_review" | "warning_closed" | "prevented";
/** One row per Stripe webhook event id: makes reconciliation idempotent. */
export interface StripeEvent { id: string; gym_id: UUID | null; type: string; status: "processing" | "processed" | "ignored" | "failed"; error: string | null; received_at: ISO; processed_at: ISO | null; created_at: ISO }
export interface TransactionItem { id: UUID; gym_id: UUID; transaction_id: UUID; product_id: UUID | null; inventory_item_id: UUID | null; name: string; quantity: number; unit_price_cents: number }
export interface Split { id: UUID; gym_id: UUID; transaction_id: UUID; party: "gym" | "coach" | "platform"; coach_id: UUID | null; amount_cents: number; reversed_cents: number; stripe_transfer_id: string | null; payout_id: UUID | null; created_at: ISO }
export interface Refund { id: UUID; gym_id: UUID; transaction_id: UUID; amount_cents: number; reason: string; credits_action: "restore" | "remove" | "none"; credits_changed: number; policy_applied: string | null; was_override: boolean; stripe_refund_id: string | null; created_by: UUID | null; created_at: ISO }
export interface Payout { id: UUID; gym_id: UUID; party: "gym" | "coach" | "platform"; coach_id: UUID | null; amount_cents: number; status: "scheduled" | "in_transit" | "paid" | "failed"; arrival_date: string | null; stripe_payout_id: string | null; created_at: ISO }
export interface MatRentCharge { id: UUID; gym_id: UUID; coach_id: UUID; period_start: string; period_end: string; model: RentModel; units: number; amount_cents: number; status: "pending" | "collected" | "failed" | "waived"; collected_from: "payout_offset" | "card"; transaction_id: UUID | null; created_at: ISO }
/** What the gym owes a coach. Lessons accrue on "Lesson done"; refunds and rent subtract. */
export interface CoachLedgerEntry { id: UUID; gym_id: UUID; coach_id: UUID; kind: "lesson" | "adjustment" | "rent"; private_booking_id: UUID | null; member_id: UUID | null; transaction_id: UUID | null; entitlement_id: UUID | null; mat_rent_charge_id: UUID | null; amount_cents: number; status: "unpaid" | "paid" | "void"; payout_period_id: UUID | null; earned_on: string; description: string; created_by: UUID | null; created_at: ISO }
/** A payout the gym made to a coach for one period. */
export interface CoachPayoutPeriod { id: UUID; gym_id: UUID; coach_id: UUID; period_start: string; period_end: string; amount_cents: number; entry_count: number; status: "paid" | "void"; paid_at: ISO; paid_by: UUID | null; paid_by_label: string | null; reference: string | null; note: string | null; created_at: ISO }
export interface DunningAttempt { id: UUID; gym_id: UUID; transaction_id: UUID; attempt: number; channel: "email" | "sms" | "retry"; outcome: string; created_at: ISO }
export interface CardMigration { id: UUID; gym_id: UUID; source_system: "mindbody" | "zen_planner" | "booksy" | "gymdesk" | "other"; source_processor: string | null; status: "not_started" | "requested" | "export_in_progress" | "received" | "mapping" | "completed" | "failed"; requested_at: ISO | null; completed_at: ISO | null; cards_expected: number | null; cards_imported: number; cards_unmatched: number; notes: string | null; created_at: ISO }
export interface CardMigrationRecord { id: UUID; gym_id: UUID; migration_id: UUID; source_customer_id: string; stripe_customer_id: string | null; stripe_payment_method_id: string | null; email: string | null; matched_member_id: UUID | null; status: "pending" | "matched" | "unmatched" | "attached" | "error"; error: string | null }
export interface InventoryItem { id: UUID; gym_id: UUID; location_id: UUID | null; name: string; sku: string | null; category: string; price_cents: number; stock: number; low_stock_threshold: number; is_active: boolean; created_at: ISO }

export interface WaiverTemplate { id: UUID; gym_id: UUID; title: string; version: number; body: string; is_current: boolean; required: boolean; created_at: ISO }
export interface WaiverSignature { id: UUID; gym_id: UUID; template_id: UUID; template_version: number; member_id: UUID; signer_name: string; signer_relationship: "self" | "parent" | "guardian"; signer_email: string | null; signature_svg: string; ip_address: string | null; user_agent: string | null; pdf_path: string | null; signed_at: ISO }
export interface RankSystem { id: UUID; gym_id: UUID; discipline_id: UUID | null; name: string; style: "bjj" | "bjj_kids" | "muay_thai" | "karate" | "custom"; uses_stripes: boolean; created_at: ISO }
export interface Rank { id: UUID; gym_id: UUID; system_id: UUID; name: string; color: string; sort_order: number; max_stripes: number; min_classes: number; min_months: number; classes_per_stripe: number | null; months_per_stripe: number | null; requirements: string | null }
export interface MemberRank { id: UUID; gym_id: UUID; member_id: UUID; system_id: UUID; rank_id: UUID; stripes: number; awarded_on: string; last_stripe_on: string | null }
export interface Promotion { id: UUID; gym_id: UUID; member_id: UUID; system_id: UUID; from_rank_id: UUID | null; to_rank_id: UUID; from_stripes: number | null; to_stripes: number; awarded_by_coach_id: UUID | null; testing_event_id: UUID | null; notes: string | null; promoted_on: string }
export interface Technique { id: UUID; gym_id: UUID; discipline_id: UUID | null; rank_id: UUID | null; name: string; category: string | null; video_url: string | null; notes: string | null; created_at: ISO }
export interface TestingEvent { id: UUID; gym_id: UUID; system_id: UUID | null; name: string; starts_at: ISO; location_id: UUID | null; fee_cents: number; capacity: number | null; status: "open" | "closed" | "completed"; created_at: ISO }
export interface TestingRegistration { id: UUID; gym_id: UUID; event_id: UUID; member_id: UUID; target_rank_id: UUID | null; transaction_id: UUID | null; paid: boolean; result: "pass" | "fail" | "incomplete" | null; certificate_path: string | null; created_at: ISO }

export interface Fighter { id: UUID; gym_id: UUID; member_id: UUID; nickname: string | null; disciplines: string[]; weight_class: string; walk_weight_lb: number | null; height_in: number | null; reach_in: number | null; stance: "orthodox" | "southpaw" | "switch" | null; is_pro: boolean; active: boolean; created_at: ISO }
export interface FightEvent { id: UUID; gym_id: UUID; name: string; promotion: string | null; event_date: string; venue: string | null; city: string | null; weigh_in_at: ISO | null; created_at: ISO }
export interface Fight { id: UUID; gym_id: UUID; fighter_id: UUID; event_id: UUID | null; event_name: string | null; fight_date: string; opponent: string; discipline: string; level: "amateur" | "pro"; weight_class: string | null; result: "win" | "loss" | "draw" | "nc" | null; method: string | null; round: number | null; time: string | null; notes: string | null }
export interface WeighIn { id: UUID; gym_id: UUID; fighter_id: UUID; weighed_on: string; weight_lb: number; target_lb: number | null; is_official: boolean; notes: string | null }
export interface FightCamp { id: UUID; gym_id: UUID; fighter_id: UUID; fight_id: UUID | null; starts_on: string; ends_on: string; target_weight_lb: number | null; plan: { week: number; focus: string; sessions: string[] }[]; created_at: ISO }
export interface FighterDocument { id: UUID; gym_id: UUID; fighter_id: UUID; kind: "medical" | "license" | "bloodwork" | "eye_exam" | "id" | "other"; title: string; file_path: string | null; issued_on: string | null; expires_on: string | null; created_at: ISO }

export interface Lead { id: UUID; gym_id: UUID; first_name: string; last_name: string | null; email: string | null; phone: string | null; interest: string | null; source: string; stage: LeadStage; owner_coach_id: UUID | null; member_id: UUID | null; trial_session_id: UUID | null; lost_reason: string | null; notes: string | null; created_at: ISO; stage_changed_at: ISO;
  /** Replied STOP: no texts, manual or automated, until they reply START. */
  sms_opt_out: boolean; email_opt_out: boolean; last_contact_at: ISO | null; next_follow_up_at: ISO | null; contact_attempts: number;
  /** The desk user following this lead up, and their name when assigned. */
  assigned_user_id: UUID | null; assigned_label: string | null;
  /** A duplicate staff merged into that lead (closed as lost, reason "Duplicate"). */
  merged_into_id: UUID | null }
export interface LeadForm { id: UUID; gym_id: UUID; name: string; fields: string[]; thank_you: string; is_active: boolean; created_at: ISO }
export interface MessageThread { id: UUID; gym_id: UUID; coach_id: UUID | null; member_id: UUID | null; lead_id: UUID | null; contact_name: string; contact_phone: string | null; contact_email: string | null; last_message_at: ISO; unread_count: number; is_archived: boolean }
export interface Message { id: UUID; gym_id: UUID; thread_id: UUID; direction: "inbound" | "outbound"; channel: "sms" | "email" | "in_app"; body: string; status: string; provider_id: string | null; sent_by_user: UUID | null; automation_id: UUID | null; created_at: ISO;
  /** Why the carrier didn't deliver it (from Twilio's status callback). */
  error?: string | null }
export interface AutomationStep { delay_hours: number; channel: "sms" | "email"; template: string }
export interface Automation { id: UUID; gym_id: UUID; name: string; trigger: string; steps: AutomationStep[]; is_active: boolean; created_at: ISO }
export interface AutomationRun { id: UUID; gym_id: UUID; automation_id: UUID; member_id: UUID | null; lead_id: UUID | null; step_index: number; next_run_at: ISO | null; status: "running" | "completed" | "stopped"; created_at: ISO; last_error: string | null }
export interface OutboxItem { id: UUID; gym_id: UUID; channel: "sms" | "email"; to_address: string; subject: string | null; body: string; category: string; ref_id: UUID | null; send_after: ISO; sent_at: ISO | null; status: "queued" | "sent" | "failed" | "cancelled"; error: string | null; created_at: ISO }
export interface ImportJob { id: UUID; gym_id: UUID; source_system: string; entity: string; file_name: string | null; mapping: Record<string, string>; status: string; row_count: number; imported_count: number; error_count: number; errors: unknown[]; created_by: UUID | null; created_at: ISO }
export interface ApiKey { id: UUID; gym_id: UUID; name: string; key_prefix: string; key_hash: string; scopes: string[]; last_used_at: ISO | null; revoked_at: ISO | null; created_at: ISO }
export interface WebhookEndpoint { id: UUID; gym_id: UUID; url: string; events: string[]; secret: string; is_active: boolean; created_at: ISO }
export interface WebhookDelivery { id?: number; gym_id: UUID; endpoint_id: UUID; event: string; payload: unknown; status_code: number | null; attempt: number; delivered_at: ISO | null; created_at: ISO }

/** A gym's own Twilio number. Written by the platform only (no staff write policy). */
export interface GymPhoneNumber { id: UUID; gym_id: UUID; phone: string; label: string | null; created_at: ISO }

/** Table name → row type. The Store is typed by this map. */
export interface Tables {
  gyms: Gym; locations: Location; rooms: Room; families: Family; members: Member; guardians: Guardian; coaches: Coach;
  gym_users: GymUser; gym_invites: GymInvite; disciplines: Discipline; audit_log: AuditEntry;
  class_types: ClassType; class_series: ClassSeries; class_sessions: ClassSession; class_bookings: ClassBooking; check_ins: CheckIn;
  coach_availability: CoachAvailability; coach_time_off: CoachTimeOff; lesson_types: LessonType; private_bookings: PrivateBooking;
  private_booking_participants: PrivateParticipant;
  products: Product; memberships: Membership; membership_holds: MembershipHold; entitlements: Entitlement; credit_ledger: CreditLedger;
  payment_methods: PaymentMethod; transactions: Transaction; transaction_items: TransactionItem; splits: Split; refunds: Refund;
  payouts: Payout; mat_rent_charges: MatRentCharge; coach_ledger_entries: CoachLedgerEntry; coach_payout_periods: CoachPayoutPeriod; dunning_attempts: DunningAttempt; card_migrations: CardMigration;
  card_migration_records: CardMigrationRecord; stripe_events: StripeEvent; integration_connections: IntegrationConnection; sync_runs: SyncRun; billing_issues: BillingIssue; billing_recoveries: BillingRecovery; message_templates: MessageTemplate; outreach_attempts: OutreachAttempt; call_events: CallEvent; lead_activities: LeadActivity; gym_phone_numbers: GymPhoneNumber; inventory_items: InventoryItem;
  waiver_templates: WaiverTemplate; waiver_signatures: WaiverSignature; rank_systems: RankSystem; ranks: Rank; member_ranks: MemberRank;
  promotions: Promotion; techniques: Technique; testing_events: TestingEvent; testing_registrations: TestingRegistration;
  fighters: Fighter; fight_events: FightEvent; fights: Fight; weigh_ins: WeighIn; fight_camps: FightCamp; fighter_documents: FighterDocument;
  leads: Lead; lead_forms: LeadForm; message_threads: MessageThread; messages: Message; automations: Automation; automation_runs: AutomationRun;
  notifications_outbox: OutboxItem; import_jobs: ImportJob; api_keys: ApiKey; webhook_endpoints: WebhookEndpoint; webhook_deliveries: WebhookDelivery;
}
export type TableName = keyof Tables;

export type CallFollowup = "open" | "attempted" | "done" | "not_needed";
export type CallOutcome = "reached" | "no_answer" | "voicemail" | "texted" | "not_needed" | "spam";
export interface CallEvent {
  id: UUID; gym_id: UUID; provider: "twilio" | "manual"; provider_call_sid: string | null; from_phone: string | null; to_phone: string | null;
  outcome: "missed" | "answered"; dial_status: string | null; lead_id: UUID | null; member_id: UUID | null; thread_id: UUID | null;
  text_back_status: "none" | "sent" | "not_sent" | "skipped" | "failed"; text_back_note: string | null;
  followup_status: CallFollowup; callback_attempts: number; last_outcome: CallOutcome | null;
  handled_by: UUID | null; handled_by_label: string | null; handled_at: ISO | null; notes: string | null;
  /** Twilio recording (api.twilio.com only), played through /api/voicemail/<call id>. */
  voicemail_url: string | null; voicemail_seconds: number | null; created_at: ISO;
}
export type LeadActivityKind = "note" | "call" | "text" | "email" | "stage" | "missed_call" | "reply" | "opt_out" | "opt_in" | "merged" | "follow_up" | "assigned";
export interface LeadActivity { id: UUID; gym_id: UUID; lead_id: UUID; kind: LeadActivityKind; outcome: string | null; body: string | null; created_by: UUID | null; created_by_label: string | null; created_at: ISO }
