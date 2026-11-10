-- =============================================================================
-- 0013 — Membership plan rules, alumni backfill, starter tier flag
-- =============================================================================

-- Membership plan rules (Settings → Memberships). Class access is the existing
-- unlimited_classes / class_credits (credits per billing period).
alter table public.products
  add column contract_months      integer check (contract_months between 1 and 60),
  add column signup_fee_cents     integer not null default 0 check (signup_fee_cents >= 0),
  add column freeze_allowed       boolean not null default true,
  add column freeze_max_days_year integer not null default 90 check (freeze_max_days_year between 0 and 365),
  add column freeze_fee_cents     integer not null default 0 check (freeze_fee_cents >= 0);
comment on column public.products.contract_months is 'Membership plans: minimum term in months. Null = month-to-month (cancel any time).';
comment on column public.products.signup_fee_cents is 'Membership plans: one-time fee added to the first charge.';
comment on column public.products.freeze_max_days_year is 'Membership plans: most hold days allowed per rolling 365 days.';

-- Existing cancelled members who ever had a paid membership become alumni;
-- cancelled people who never paid go back to being leads.
update public.members m set status = 'alumni'
  where m.status = 'cancelled'
    and exists (select 1 from public.memberships ms where ms.member_id = m.id and ms.price_cents > 0);
update public.members m set status = 'lead' where m.status = 'cancelled';

-- Product tier. 'starter' is a future cheaper plan; nothing is gated on it yet.
alter table public.gyms add column tier text not null default 'premium' check (tier in ('premium', 'starter'));
comment on column public.gyms.tier is 'premium (default) or starter. Data flag only; no features are gated on it yet.';

-- Win-back automation for new alumni.
alter table public.automations drop constraint automations_trigger_check;
alter table public.automations add constraint automations_trigger_check check (trigger in (
  'lead_created','trial_booked','trial_attended','trial_no_join',
  'inactive','package_low','membership_expiring','promotion_eligible',
  'payment_failed','session_completed','birthday','alumni_created'));
