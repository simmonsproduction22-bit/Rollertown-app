-- 0015: Billing issues, payment-recovery outreach, and external billing sources
-- (Mindbody). The app keeps its own record of issues, follow-up and every
-- outreach attempt; a sync from a billing source never deletes or rewrites them.

-- Members linked to a client in an external system (stable id, no duplicates).
alter table public.members
  add column if not exists source text not null default 'internal' check (source in ('internal','mindbody')),
  add column if not exists mindbody_client_id text;
create unique index if not exists members_mindbody_client_uidx on public.members(gym_id, mindbody_client_id) where mindbody_client_id is not null;

-- One connection per gym and provider. No secrets here: credentials live in
-- server environment variables (see docs/MINDBODY_SETUP.md).
create table public.integration_connections (
  id            uuid primary key default gen_random_uuid(),
  gym_id        uuid not null references public.gyms(id) on delete cascade,
  provider      text not null check (provider in ('mindbody')),
  external_site_id text,
  status        text not null default 'disconnected' check (status in ('disconnected','pending_activation','active','error')),
  sync_mode     text not null default 'off' check (sync_mode in ('off','dry_run','live')),
  last_sync_at  timestamptz,
  last_error    text,
  update_url    text,                 -- where members of this source update their card (used by {update_link})
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (gym_id, provider)
);

create table public.sync_runs (
  id           uuid primary key default gen_random_uuid(),
  gym_id       uuid not null references public.gyms(id) on delete cascade,
  source       text not null check (source in ('internal','mindbody')),
  mode         text not null check (mode in ('dry_run','live')),
  trigger      text not null default 'cron' check (trigger in ('cron','manual')),
  status       text not null default 'running' check (status in ('running','succeeded','failed')),
  stats        jsonb not null default '{}'::jsonb,
  error        text,
  started_by   uuid,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  created_at   timestamptz not null default now()
);
create index sync_runs_gym_idx on public.sync_runs(gym_id, started_at desc);

-- A billing problem for one member. kind keeps confirmed failed payments
-- separate from balances that are simply overdue.
create table public.billing_issues (
  id               uuid primary key default gen_random_uuid(),
  gym_id           uuid not null references public.gyms(id) on delete cascade,
  member_id        uuid not null references public.members(id) on delete cascade,
  source           text not null check (source in ('internal','mindbody')),
  external_key     text not null,              -- dedupe key from the source (e.g. txn:<id>, mb-txn:<id>, mb-balance:<client>)
  kind             text not null check (kind in ('failed_payment','overdue_balance','other')),
  transaction_id   uuid references public.transactions(id) on delete set null,
  amount_cents     integer not null default 0 check (amount_cents >= 0),
  membership_name  text,
  occurred_on      date,
  billing_status   text,                       -- as reported by the source, e.g. "Declined", "Balance due"
  detail           text,
  status           text not null default 'open' check (status in ('open','resolved')),
  resolved_at      timestamptz,
  resolved_reason  text check (resolved_reason in ('paid','cleared_at_source','staff')),
  followup_status  text not null default 'not_contacted' check (followup_status in ('not_contacted','contacted','promised_to_pay','no_response','resolved')),
  last_contact_at  timestamptz,
  staff_notes      text,
  first_seen_at    timestamptz not null default now(),
  last_seen_at     timestamptz not null default now(),
  created_at       timestamptz not null default now(),
  unique (gym_id, source, external_key)
);
create index billing_issues_open_idx on public.billing_issues(gym_id, status, kind);

create table public.message_templates (
  id          uuid primary key default gen_random_uuid(),
  gym_id      uuid not null references public.gyms(id) on delete cascade,
  purpose     text not null default 'billing' check (purpose in ('billing')),
  name        text not null,
  channel     text not null check (channel in ('sms','email')),
  subject     text,
  body        text not null check (length(body) between 1 and 2000),
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Append-only history of every contact attempt. Never updated or deleted by the app.
create table public.outreach_attempts (
  id               uuid primary key default gen_random_uuid(),
  gym_id           uuid not null references public.gyms(id) on delete cascade,
  issue_id         uuid not null references public.billing_issues(id) on delete cascade,
  member_id        uuid not null references public.members(id) on delete cascade,
  channel          text not null check (channel in ('sms','email','call','in_person')),
  template_id      uuid references public.message_templates(id) on delete set null,
  to_address       text,
  subject          text,
  body             text,
  status           text not null check (status in ('sent','failed','not_sent','logged')),
  error            text,
  idempotency_key  text,
  sent_by          uuid,
  sent_by_label    text,
  created_at       timestamptz not null default now()
);
create unique index outreach_attempts_idem_uidx on public.outreach_attempts(gym_id, idempotency_key) where idempotency_key is not null;
create index outreach_attempts_issue_idx on public.outreach_attempts(issue_id, created_at desc);

-- RLS: owners/managers/front desk work billing issues; only owners/managers
-- manage templates and integrations. Members and coaches see none of it.
alter table public.integration_connections enable row level security;
alter table public.integration_connections force row level security;
alter table public.sync_runs enable row level security;
alter table public.sync_runs force row level security;
alter table public.billing_issues enable row level security;
alter table public.billing_issues force row level security;
alter table public.message_templates enable row level security;
alter table public.message_templates force row level security;
alter table public.outreach_attempts enable row level security;
alter table public.outreach_attempts force row level security;

create policy integration_connections_manager_all on public.integration_connections for all to authenticated
  using (app.is_manager(gym_id)) with check (app.is_manager(gym_id));
create policy sync_runs_manager_read on public.sync_runs for select to authenticated using (app.is_manager(gym_id));
create policy billing_issues_desk_read on public.billing_issues for select to authenticated using (app.is_desk(gym_id));
create policy billing_issues_desk_update on public.billing_issues for update to authenticated
  using (app.is_desk(gym_id)) with check (app.is_desk(gym_id));
create policy message_templates_desk_read on public.message_templates for select to authenticated using (app.is_desk(gym_id));
create policy message_templates_manager_write on public.message_templates for all to authenticated
  using (app.is_manager(gym_id)) with check (app.is_manager(gym_id));
create policy outreach_attempts_desk_read on public.outreach_attempts for select to authenticated using (app.is_desk(gym_id));
create policy outreach_attempts_desk_insert on public.outreach_attempts for insert to authenticated with check (app.is_desk(gym_id));
