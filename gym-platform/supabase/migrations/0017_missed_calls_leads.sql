-- 0017: Missed calls and lead follow-up.
-- * Leads can opt out of texts (STOP), and carry follow-up fields.
-- * call_events: every call the phone webhook sees (missed or answered), plus
--   missed calls staff log by hand, with the text-back result and call-back work.
-- * lead_activities: an append-only history of what happened with each lead.
-- Nothing here is deleted by the app; history is insert-only for staff.

alter table public.leads
  add column if not exists sms_opt_out boolean not null default false,
  add column if not exists email_opt_out boolean not null default false,
  add column if not exists last_contact_at timestamptz,
  add column if not exists next_follow_up_at timestamptz,
  add column if not exists contact_attempts int not null default 0 check (contact_attempts >= 0),
  -- Which staff member is following this lead up (a desk user), and their name
  -- as shown when assigned, since auth users' names aren't readable here.
  add column if not exists assigned_user_id uuid references auth.users(id) on delete set null,
  add column if not exists assigned_label text,
  -- Set when staff merge a duplicate into another lead; its history stays on
  -- it (history is insert-only) and shows on the lead it was merged into.
  add column if not exists merged_into_id uuid references public.leads(id) on delete set null;
create index if not exists leads_gym_phone_idx on public.leads(gym_id, phone);
create index if not exists leads_followup_idx on public.leads(gym_id, next_follow_up_at)
  where stage in ('new','contacted','trial_booked','trial_done');

-- A text the app chose not to send (sending switched off on the server) is
-- still recorded in the conversation, marked not_sent.
alter table public.messages drop constraint if exists messages_status_check;
alter table public.messages add constraint messages_status_check
  check (status in ('queued','sent','delivered','failed','received','not_sent'));
-- Why a text wasn't delivered (Twilio status callback), shown to staff.
alter table public.messages add column if not exists error text;
create index if not exists messages_provider_idx on public.messages(gym_id, provider_id) where provider_id is not null;

-- Staff names as the gym knows them (from the invite, editable by managers),
-- since auth users' names aren't readable here. Shown when assigning leads.
alter table public.gym_invites add column if not exists name text check (name is null or char_length(name) <= 80);
alter table public.gym_users add column if not exists display_name text check (display_name is null or char_length(display_name) <= 80);

-- Why an automation run stopped (e.g. the text failed), shown to staff.
alter table public.automation_runs add column if not exists last_error text;

create table public.call_events (
  id               uuid primary key default gen_random_uuid(),
  gym_id           uuid not null references public.gyms(id) on delete cascade,
  provider         text not null default 'manual' check (provider in ('twilio','manual')),
  provider_call_sid text,
  from_phone       text check (from_phone is null or from_phone ~ '^\+[1-9][0-9]{7,14}$'),  -- null: caller ID hidden
  to_phone         text,
  outcome          text not null check (outcome in ('missed','answered')),
  dial_status      text,                                   -- provider's status, e.g. no-answer, busy
  lead_id          uuid references public.leads(id) on delete set null,
  member_id        uuid references public.members(id) on delete set null,
  thread_id        uuid references public.message_threads(id) on delete set null,
  text_back_status text not null default 'none' check (text_back_status in ('none','sent','not_sent','skipped','failed')),
  text_back_note   text,
  followup_status  text not null default 'open' check (followup_status in ('open','attempted','done','not_needed')),
  callback_attempts int not null default 0 check (callback_attempts >= 0),
  last_outcome     text check (last_outcome is null or last_outcome in ('reached','no_answer','voicemail','texted','not_needed','spam')),
  handled_by       uuid,
  handled_by_label text,
  handled_at       timestamptz,
  notes            text,
  -- A voicemail the caller left (Twilio <Record>). Only Twilio API URLs are
  -- kept; staff play it through the app, which fetches it with the server's
  -- Twilio credentials.
  voicemail_url    text check (voicemail_url is null or voicemail_url ~ '^https://api\.twilio\.com/'),
  voicemail_seconds int check (voicemail_seconds is null or voicemail_seconds >= 0),
  created_at       timestamptz not null default now()
);
-- Providers retry webhooks: one row per call.
create unique index call_events_sid_uidx on public.call_events(gym_id, provider_call_sid) where provider_call_sid is not null;
create index call_events_gym_idx on public.call_events(gym_id, created_at desc);
create index call_events_open_idx on public.call_events(gym_id, created_at desc)
  where outcome = 'missed' and followup_status in ('open','attempted');
create index call_events_from_idx on public.call_events(gym_id, from_phone, created_at desc);

create table public.lead_activities (
  id               uuid primary key default gen_random_uuid(),
  gym_id           uuid not null references public.gyms(id) on delete cascade,
  lead_id          uuid not null references public.leads(id) on delete cascade,
  kind             text not null check (kind in ('note','call','text','email','stage','missed_call','reply','opt_out','opt_in','merged','follow_up','assigned')),
  outcome          text,
  body             text,
  created_by       uuid,
  created_by_label text,
  created_at       timestamptz not null default now()
);
create index lead_activities_lead_idx on public.lead_activities(lead_id, created_at desc);

-- RLS: owners, managers and front desk work calls and lead history. Coaches and
-- members see none of it. History can be added to but not rewritten or deleted.
alter table public.call_events enable row level security;
alter table public.call_events force row level security;
alter table public.lead_activities enable row level security;
alter table public.lead_activities force row level security;

create policy call_events_desk_read on public.call_events for select to authenticated using (app.is_desk(gym_id));
create policy call_events_desk_insert on public.call_events for insert to authenticated with check (app.is_desk(gym_id));
create policy call_events_desk_update on public.call_events for update to authenticated
  using (app.is_desk(gym_id)) with check (app.is_desk(gym_id));
create policy lead_activities_desk_read on public.lead_activities for select to authenticated using (app.is_desk(gym_id));
create policy lead_activities_desk_insert on public.lead_activities for insert to authenticated with check (app.is_desk(gym_id));

-- Each gym's own texting/calling number. A number belongs to one gym only, and
-- only the platform (service role) adds or changes them: gym managers can edit
-- their gym's settings, so a number kept there could be set to another gym's
-- and text as them. Texts go out from the gym's number, or the deployment's
-- TWILIO_FROM_NUMBER when the gym has none.
create table public.gym_phone_numbers (
  id          uuid primary key default gen_random_uuid(),
  gym_id      uuid not null references public.gyms(id) on delete cascade,
  phone       text not null unique check (phone ~ '^\+[1-9][0-9]{7,14}$'),
  label       text,
  created_at  timestamptz not null default now()
);
create index gym_phone_numbers_gym_idx on public.gym_phone_numbers(gym_id);
alter table public.gym_phone_numbers enable row level security;
alter table public.gym_phone_numbers force row level security;
create policy gym_phone_numbers_staff_read on public.gym_phone_numbers for select to authenticated using (app.is_staff(gym_id));
-- No insert/update/delete policies: service role only.
