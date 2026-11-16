-- 0016: Zen Planner as a billing/contact source, fed by CSV exports from Zen
-- Planner (no API calls). Same tables and rules as Mindbody (0015).

alter table public.members drop constraint members_source_check;
alter table public.members add constraint members_source_check check (source in ('internal','mindbody','zenplanner'));
alter table public.members add column if not exists zenplanner_person_id text;
create unique index if not exists members_zenplanner_person_uidx on public.members(gym_id, zenplanner_person_id) where zenplanner_person_id is not null;

alter table public.integration_connections drop constraint integration_connections_provider_check;
alter table public.integration_connections add constraint integration_connections_provider_check check (provider in ('mindbody','zenplanner'));

alter table public.sync_runs drop constraint sync_runs_source_check;
alter table public.sync_runs add constraint sync_runs_source_check check (source in ('internal','mindbody','zenplanner'));

alter table public.billing_issues drop constraint billing_issues_source_check;
alter table public.billing_issues add constraint billing_issues_source_check check (source in ('internal','mindbody','zenplanner'));
