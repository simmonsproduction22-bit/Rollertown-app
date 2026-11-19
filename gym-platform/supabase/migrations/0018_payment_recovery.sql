-- 0018: Payment recovery for day-to-day use.
-- * Staff can add a billing issue by hand (source 'manual') for gyms whose
--   billing system isn't connected. Sync never touches manual issues.
-- * billing_recoveries: an append-only record of money collected against an
--   issue (full or part), so the gym sees what it recovered and when. A
--   mistake is corrected by a reversing row, never by editing or deleting.
-- * Staff can close an issue without payment (waived), with a reason.
-- * A promised-to-pay date, so promises come back for follow-up.

alter table public.billing_issues drop constraint billing_issues_source_check;
alter table public.billing_issues add constraint billing_issues_source_check check (source in ('internal','mindbody','zenplanner','manual'));

alter table public.billing_issues drop constraint if exists billing_issues_resolved_reason_check;
alter table public.billing_issues add constraint billing_issues_resolved_reason_check
  check (resolved_reason is null or resolved_reason in ('paid','cleared_at_source','staff','waived'));

alter table public.billing_issues
  add column if not exists resolved_by       uuid,
  add column if not exists resolved_by_label text,
  add column if not exists promised_on       date;
create index if not exists billing_issues_resolved_idx on public.billing_issues(gym_id, resolved_at desc) where status = 'resolved';

-- Desk staff may add manual issues for members of their own gym. Imported and
-- internal issues are still written by the server (service role) only.
create policy billing_issues_desk_insert_manual on public.billing_issues for insert to authenticated
  with check (app.is_desk(gym_id) and source = 'manual' and status = 'open'
    and exists (select 1 from public.members m where m.id = member_id and m.gym_id = billing_issues.gym_id));

create table public.billing_recoveries (
  id                uuid primary key default gen_random_uuid(),
  gym_id            uuid not null references public.gyms(id) on delete cascade,
  issue_id          uuid not null references public.billing_issues(id) on delete cascade,
  member_id         uuid not null references public.members(id) on delete cascade,
  -- Negative only for a reversal of an earlier row (recorded by mistake).
  amount_cents      integer not null check (amount_cents <> 0),
  via               text not null check (via in ('card_on_file','card_at_desk','cash','check','paid_at_source','other')),
  reverses_id       uuid references public.billing_recoveries(id),
  note              text check (note is null or char_length(note) <= 500),
  recorded_by       uuid,
  recorded_by_label text,
  created_at        timestamptz not null default now(),
  check ((amount_cents > 0 and reverses_id is null) or (amount_cents < 0 and reverses_id is not null))
);
create index billing_recoveries_gym_idx on public.billing_recoveries(gym_id, created_at desc);
create index billing_recoveries_issue_idx on public.billing_recoveries(issue_id);
create unique index billing_recoveries_one_reversal on public.billing_recoveries(reverses_id) where reverses_id is not null;

alter table public.billing_recoveries enable row level security;
alter table public.billing_recoveries force row level security;
create policy billing_recoveries_desk_read on public.billing_recoveries for select to authenticated using (app.is_desk(gym_id));
create policy billing_recoveries_desk_insert on public.billing_recoveries for insert to authenticated
  with check (app.is_desk(gym_id)
    and exists (select 1 from public.billing_issues i where i.id = issue_id and i.gym_id = billing_recoveries.gym_id and i.member_id = billing_recoveries.member_id));
-- No update or delete policies: history is append-only.
