-- =============================================================================
-- 0011 — Gym-managed coach payouts
--
-- Coaches no longer have Stripe connected accounts. All card money (minus the
-- platform fee) is transferred to the GYM's connected account. The gym owes
-- coaches their split and pays them itself (cash, payroll, bank transfer),
-- tracked here:
--
--   coach_ledger_entries  one row per thing that changes what a coach is owed:
--                         'lesson' (accrued when the lesson is marked done),
--                         'adjustment' (refund after completion, manual fix),
--                         'rent' (mat rent offset at payout time, negative).
--   coach_payout_periods  one row per coach per paid period (who paid, when,
--                         reference/note). Entries link to it once paid.
--
-- Idempotency: at most one 'lesson' entry per (private booking, member).
-- =============================================================================

create table public.coach_payout_periods (
  id            uuid primary key default gen_random_uuid(),
  gym_id        uuid not null references public.gyms(id) on delete cascade,
  coach_id      uuid not null references public.coaches(id) on delete cascade,
  period_start  date not null,
  period_end    date not null check (period_end >= period_start),
  amount_cents  integer not null,
  entry_count   integer not null default 0,
  status        text not null default 'paid' check (status in ('paid', 'void')),
  paid_at       timestamptz not null default now(),
  paid_by       uuid,
  paid_by_label text,
  reference     text,
  note          text,
  created_at    timestamptz not null default now(),
  unique (gym_id, coach_id, period_start, period_end)
);
create index coach_payout_periods_gym_idx on public.coach_payout_periods(gym_id, period_end desc);

create table public.coach_ledger_entries (
  id                 uuid primary key default gen_random_uuid(),
  gym_id             uuid not null references public.gyms(id) on delete cascade,
  coach_id           uuid not null references public.coaches(id) on delete cascade,
  kind               text not null check (kind in ('lesson', 'adjustment', 'rent')),
  private_booking_id uuid references public.private_bookings(id) on delete set null,
  member_id          uuid references public.members(id) on delete set null,
  transaction_id     uuid references public.transactions(id) on delete set null,
  entitlement_id     uuid references public.entitlements(id) on delete set null,
  mat_rent_charge_id uuid references public.mat_rent_charges(id) on delete set null,
  amount_cents       integer not null,
  status             text not null default 'unpaid' check (status in ('unpaid', 'paid', 'void')),
  payout_period_id   uuid references public.coach_payout_periods(id) on delete set null,
  earned_on          date not null,
  description        text not null,
  created_by         uuid,
  created_at         timestamptz not null default now(),
  check (kind <> 'lesson' or private_booking_id is not null),
  check (status <> 'paid' or payout_period_id is not null)
);
create unique index coach_ledger_lesson_once on public.coach_ledger_entries(private_booking_id, member_id) where kind = 'lesson';
create index coach_ledger_coach_idx on public.coach_ledger_entries(gym_id, coach_id, status, earned_on);
create index coach_ledger_txn_idx on public.coach_ledger_entries(transaction_id);

-- Which payment covered each participant (a partner private can be paid by
-- two different people: one by card, one by credits).
alter table public.private_booking_participants
  add column transaction_id uuid references public.transactions(id) on delete set null,
  add column entitlement_id uuid references public.entitlements(id) on delete set null;

-- Retire coach connected accounts.
update public.coaches set stripe_account_id = null, stripe_payouts_enabled = false;
alter table public.coaches add constraint coaches_no_connect check (stripe_account_id is null and stripe_payouts_enabled = false);
comment on column public.coaches.stripe_account_id is 'Retired in 0011: coaches are paid by the gym, not through Stripe Connect. Always null.';
comment on column public.coaches.stripe_payouts_enabled is 'Retired in 0011. Always false.';
comment on table public.payouts is 'Stripe payouts to the GYM''s bank (party = gym). Coach payouts live in coach_payout_periods.';

-- RLS -------------------------------------------------------------------------
alter table public.coach_payout_periods enable row level security;
alter table public.coach_payout_periods force row level security;
alter table public.coach_ledger_entries enable row level security;
alter table public.coach_ledger_entries force row level security;

create policy coach_payout_periods_manager_all on public.coach_payout_periods for all to authenticated
  using (app.is_manager(gym_id)) with check (app.is_manager(gym_id));
create policy coach_payout_periods_own_coach_read on public.coach_payout_periods for select to authenticated
  using (coach_id in (select app.my_coach_ids()));

create policy coach_ledger_entries_manager_all on public.coach_ledger_entries for all to authenticated
  using (app.is_manager(gym_id)) with check (app.is_manager(gym_id));
create policy coach_ledger_entries_own_coach_read on public.coach_ledger_entries for select to authenticated
  using (coach_id in (select app.my_coach_ids()));
-- Coaches never write the ledger directly: "Lesson done" runs on the server,
-- checks the coach owns the booking, and writes with the service role.
