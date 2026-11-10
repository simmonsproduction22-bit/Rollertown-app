-- 0014: Stripe test-mode billing.
--  * stripe_events: one row per Stripe webhook event id, so retries and
--    duplicates are processed once (idempotent reconciliation).
--  * transactions: link to subscription invoices; record disputes.
--  * memberships / refunds: unique Stripe ids so the webhook can't double-record.

create table public.stripe_events (
  id            text primary key,                 -- Stripe event id (evt_...)
  gym_id        uuid references public.gyms(id) on delete cascade,
  type          text not null,
  status        text not null default 'processing' check (status in ('processing','processed','ignored','failed')),
  error         text,
  received_at   timestamptz not null default now(),
  processed_at  timestamptz,
  created_at    timestamptz not null default now()
);
create index stripe_events_gym_idx on public.stripe_events(gym_id, received_at desc);

alter table public.transactions
  add column if not exists stripe_invoice_id text,
  add column if not exists dispute_status text check (dispute_status in ('needs_response','under_review','won','lost','warning_needs_response','warning_under_review','warning_closed','prevented')),
  add column if not exists disputed_cents integer not null default 0 check (disputed_cents >= 0);
create unique index if not exists transactions_stripe_invoice_uidx on public.transactions(stripe_invoice_id) where stripe_invoice_id is not null;
create index if not exists transactions_stripe_charge_idx on public.transactions(stripe_charge_id) where stripe_charge_id is not null;

create unique index if not exists memberships_stripe_subscription_uidx on public.memberships(stripe_subscription_id) where stripe_subscription_id is not null;
create unique index if not exists refunds_stripe_refund_uidx on public.refunds(stripe_refund_id) where stripe_refund_id is not null;
create unique index if not exists payment_methods_stripe_pm_uidx on public.payment_methods(member_id, stripe_payment_method_id) where stripe_payment_method_id is not null;

-- Only the webhook (service role) writes events. Owners/managers can read their gym's.
alter table public.stripe_events enable row level security;
alter table public.stripe_events force row level security;
create policy stripe_events_manager_read on public.stripe_events for select to authenticated
  using (gym_id is not null and app.is_manager(gym_id));
