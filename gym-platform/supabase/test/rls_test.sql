-- RLS regression tests. Run by scripts/verify-schema.sh. Fails loudly on any
-- isolation leak. Uses fixed UUIDs; everything runs in one rolled-back txn.
\o /dev/null
begin;
set local role postgres;

-- Every public table must have RLS enabled and forced, with >= 1 policy.
do $$ declare n int; begin
  select count(*) into n from pg_class c join pg_namespace ns on ns.oid = c.relnamespace
  where ns.nspname = 'public' and c.relkind = 'r'
    and (not c.relrowsecurity or not c.relforcerowsecurity
         or not exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = c.relname));
  if n > 0 then raise exception 'RLS FAIL: % tables without RLS/policies', n; end if;
  raise notice 'ok  RLS enabled + policies on every table';
end $$;
insert into auth.users(id) values
  ('00000000-0000-0000-0000-0000000000a1'), -- owner gym A
  ('00000000-0000-0000-0000-0000000000a2'), -- member gym A
  ('00000000-0000-0000-0000-0000000000a3'), -- independent coach gym A
  ('00000000-0000-0000-0000-0000000000b1'), -- owner gym B
  ('00000000-0000-0000-0000-0000000000a4'), -- front desk gym A
  ('00000000-0000-0000-0000-0000000000a5'); -- manager gym A
insert into gyms(id, name, slug) values
  ('10000000-0000-0000-0000-00000000000a', 'Gym A', 'gym-a'),
  ('10000000-0000-0000-0000-00000000000b', 'Gym B', 'gym-b');
insert into gym_users(gym_id, user_id, role) values
  ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a1', 'owner'),
  ('10000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-0000000000b1', 'owner'),
  ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'member'),
  ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a3', 'independent_coach'),
  ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a4', 'front_desk'),
  ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a5', 'manager');
insert into members(id, gym_id, user_id, first_name, last_name, email) values
  ('20000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'Mia', 'Member', 'mia@example.com'),
  ('20000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000a', null, 'Other', 'Person', 'other@example.com'),
  ('20000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-00000000000b', null, 'Bob', 'GymB', 'bob@example.com');
insert into coaches(id, gym_id, user_id, display_name, slug, employment) values
  ('30000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a3', 'Indie Coach', 'indie', 'independent');
insert into products(id, gym_id, coach_id, kind, name, price_cents, lesson_credits) values
  ('40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', 'lesson_pack', '5 privates', 40000, 5);
insert into entitlements(gym_id, member_id, product_id, coach_id, kind, credits_total, amount_paid_cents) values
  ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001', 'lesson', 5, 40000);
insert into transactions(id, gym_id, member_id, description, subtotal_cents, total_cents, status) values
  ('50000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000002', 'Gym membership', 15000, 15000, 'succeeded'),
  ('50000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000b', '20000000-0000-0000-0000-000000000003', 'Gym B thing', 5000, 5000, 'succeeded');
insert into audit_log(gym_id, action, entity) values ('10000000-0000-0000-0000-00000000000a', 'test', 'test');
insert into coaches(id, gym_id, display_name, slug) values
  ('30000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000a', 'Staff Coach', 'staff-coach'),
  ('30000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-00000000000b', 'Gym B Coach', 'b-coach');
insert into coach_ledger_entries(gym_id, coach_id, kind, amount_cents, earned_on, description) values
  ('10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', 'adjustment', 5000, '2026-11-01', 'indie lesson'),
  ('10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000002', 'adjustment', 7000, '2026-11-01', 'staff lesson'),
  ('10000000-0000-0000-0000-00000000000b', '30000000-0000-0000-0000-000000000003', 'adjustment', 9000, '2026-11-01', 'gym b lesson');
insert into coach_payout_periods(gym_id, coach_id, period_start, period_end, amount_cents) values
  ('10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', '2026-10-26', '2026-11-01', 3000);
insert into stripe_events(id, gym_id, type, status) values
  ('evt_test_a', '10000000-0000-0000-0000-00000000000a', 'invoice.paid', 'processed'),
  ('evt_test_b', '10000000-0000-0000-0000-00000000000b', 'invoice.paid', 'processed'),
  ('evt_test_none', null, 'customer.created', 'ignored');
insert into gym_invites(gym_id, email, role, token_hash) values
  ('10000000-0000-0000-0000-00000000000a', 'desk@example.com', 'front_desk', repeat('a', 64));
-- Billing issues, outreach, templates, integrations (0015)
insert into integration_connections(gym_id, provider, external_site_id) values ('10000000-0000-0000-0000-00000000000a', 'mindbody', '-99'), ('10000000-0000-0000-0000-00000000000b', 'mindbody', '-98');
insert into sync_runs(gym_id, source, mode) values ('10000000-0000-0000-0000-00000000000a', 'mindbody', 'dry_run'), ('10000000-0000-0000-0000-00000000000b', 'internal', 'live');
insert into message_templates(id, gym_id, name, channel, body) values
  ('80000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', 'A text', 'sms', 'Hi {first_name}'),
  ('80000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000b', 'B text', 'sms', 'Hi {first_name}');
insert into billing_issues(id, gym_id, member_id, source, external_key, kind, amount_cents) values
  ('90000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000001', 'internal', 'txn:1', 'failed_payment', 15000),
  ('90000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000002', 'mindbody', 'balance:2', 'overdue_balance', 4000),
  ('90000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-00000000000b', '20000000-0000-0000-0000-000000000003', 'internal', 'txn:3', 'failed_payment', 5000);
insert into outreach_attempts(gym_id, issue_id, member_id, channel, status, body) values
  ('10000000-0000-0000-0000-00000000000a', '90000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'sms', 'sent', 'original text'),
  ('10000000-0000-0000-0000-00000000000b', '90000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000003', 'sms', 'sent', 'gym b text');
update members set mindbody_client_id = 'mb-100' where id = '20000000-0000-0000-0000-000000000001';
do $$ begin
  begin
    update members set mindbody_client_id = 'mb-100' where id = '20000000-0000-0000-0000-000000000002';
    raise exception 'FAIL: duplicate Mindbody client id in one gym';
  exception when unique_violation then raise notice 'ok  one member per Mindbody client id per gym';
  end;
end $$;
update members set mindbody_client_id = 'mb-100' where id = '20000000-0000-0000-0000-000000000003';
update members set zenplanner_person_id = 'ZP-1', source = 'zenplanner' where id = '20000000-0000-0000-0000-000000000001';
do $$ begin
  begin
    update members set zenplanner_person_id = 'ZP-1' where id = '20000000-0000-0000-0000-000000000002';
    raise exception 'FAIL: duplicate Zen Planner person id in one gym';
  exception when unique_violation then raise notice 'ok  one member per Zen Planner person id per gym';
  end;
end $$;
insert into billing_issues(gym_id, member_id, source, external_key, kind, amount_cents, status) values
  ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000001', 'zenplanner', 'zp:x', 'overdue_balance', 100, 'resolved');
-- Missed calls and lead history (0017)
insert into leads(id, gym_id, first_name, phone, source) values
  ('a1000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', 'Unknown', '+15550000001', 'missed_call'),
  ('a1000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000b', 'Unknown', '+15550000002', 'missed_call');
insert into call_events(gym_id, provider, provider_call_sid, from_phone, outcome, lead_id) values
  ('10000000-0000-0000-0000-00000000000a', 'twilio', 'CA1', '+15550000001', 'missed', 'a1000000-0000-0000-0000-000000000001'),
  ('10000000-0000-0000-0000-00000000000b', 'twilio', 'CA2', '+15550000002', 'missed', 'a1000000-0000-0000-0000-000000000002');
insert into lead_activities(gym_id, lead_id, kind, body) values
  ('10000000-0000-0000-0000-00000000000a', 'a1000000-0000-0000-0000-000000000001', 'missed_call', 'original note'),
  ('10000000-0000-0000-0000-00000000000b', 'a1000000-0000-0000-0000-000000000002', 'missed_call', 'gym b note');
insert into gym_phone_numbers(gym_id, phone) values
  ('10000000-0000-0000-0000-00000000000a', '+15550009001'),
  ('10000000-0000-0000-0000-00000000000b', '+15550009002');
do $$ begin
  begin
    insert into gym_phone_numbers(gym_id, phone) values ('10000000-0000-0000-0000-00000000000a', '+15550009002');
    raise exception 'FAIL: one number given to two gyms';
  exception when unique_violation then raise notice 'ok  a phone number belongs to one gym';
  end;
  begin
    insert into call_events(gym_id, provider, provider_call_sid, from_phone, outcome) values ('10000000-0000-0000-0000-00000000000a', 'twilio', 'CA1', '+15550000001', 'missed');
    raise exception 'FAIL: the same call recorded twice';
  exception when unique_violation then raise notice 'ok  one row per provider call';
  end;
  begin
    insert into call_events(gym_id, from_phone, outcome) values ('10000000-0000-0000-0000-00000000000a', '555-0000', 'missed');
    raise exception 'FAIL: unnormalised caller number accepted';
  exception when check_violation then raise notice 'ok  caller numbers are stored in +E.164 form';
  end;
end $$;

create or replace function pg_temp.expect(label text, actual bigint, expected bigint) returns void language plpgsql as $$
begin
  if actual <> expected then raise exception 'RLS FAIL [%]: expected %, got %', label, expected, actual; end if;
  raise notice 'ok  %', label;
end $$;

-- Owner of gym A
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.expect('owner A sees only gym A members', (select count(*) from members), 2);
select pg_temp.expect('owner A sees only gym A transactions', (select count(*) from transactions), 1);
select pg_temp.expect('owner A sees audit log', (select count(*) from audit_log), 1);
select pg_temp.expect('owner A sees own invites', (select count(*) from gym_invites), 1);
select pg_temp.expect('owner A cannot see gym B member by id', (select count(*) from members where id = '20000000-0000-0000-0000-000000000003'), 0);
select pg_temp.expect('owner A sees gym A coach ledger only', (select count(*) from coach_ledger_entries), 2);
select pg_temp.expect('owner A sees gym A payout periods', (select count(*) from coach_payout_periods), 1);
select pg_temp.expect('owner A sees only gym A stripe events', (select count(*) from stripe_events), 1);
select pg_temp.expect('owner A sees gym A billing issues only', (select count(*) from billing_issues), 3);
select pg_temp.expect('owner A sees gym A outreach only', (select count(*) from outreach_attempts), 1);
update gym_users set display_name = 'Front Desk Pat' where user_id = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect('owner A can name gym A staff', (select count(*) from gym_users where display_name = 'Front Desk Pat'), 1);
update gym_users set display_name = 'Renamed' where gym_id = '10000000-0000-0000-0000-00000000000b';
select pg_temp.expect('owner A sees gym A calls only', (select count(*) from call_events), 1);
select pg_temp.expect('owner A sees gym A lead history only', (select count(*) from lead_activities), 1);
select pg_temp.expect('owner A sees gym A phone number only', (select count(*) from gym_phone_numbers), 1);
do $$ begin
  begin
    insert into gym_phone_numbers(gym_id, phone) values ('10000000-0000-0000-0000-00000000000a', '+15550009003');
    raise exception 'FAIL: owner added a sending number';
  exception when insufficient_privilege then raise notice 'ok  owner cannot add a sending number';
  end;
  update gym_phone_numbers set phone = '+15550009004' where gym_id = '10000000-0000-0000-0000-00000000000a';
  if exists (select 1 from gym_phone_numbers where phone = '+15550009004') then raise exception 'FAIL: owner changed the sending number'; end if;
  raise notice 'ok  owner cannot change the sending number';
end $$;
select pg_temp.expect('owner A sees gym A templates only', (select count(*) from message_templates), 1);
select pg_temp.expect('owner A sees gym A integration only', (select count(*) from integration_connections), 1);
select pg_temp.expect('owner A sees gym A sync runs only', (select count(*) from sync_runs), 1);
do $$ begin
  begin
    insert into stripe_events(id, gym_id, type) values ('evt_forged', '10000000-0000-0000-0000-00000000000a', 'invoice.paid');
    raise exception 'FAIL: owner forged a stripe event';
  exception when insufficient_privilege then raise notice 'ok  owner cannot write stripe events';
  end;
end $$;

-- Member of gym A
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect('member sees only self', (select count(*) from members), 1);
select pg_temp.expect('member sees no other transactions', (select count(*) from transactions), 0);
select pg_temp.expect('member sees own package', (select count(*) from entitlements), 1);
select pg_temp.expect('member cannot read audit log', (select count(*) from audit_log), 0);
select pg_temp.expect('member cannot read api keys', (select count(*) from api_keys), 0);
select pg_temp.expect('member cannot read invites', (select count(*) from gym_invites), 0);
select pg_temp.expect('member cannot read coach ledger', (select count(*) from coach_ledger_entries), 0);
select pg_temp.expect('member cannot read stripe events', (select count(*) from stripe_events), 0);
select pg_temp.expect('member cannot read billing issues', (select count(*) from billing_issues), 0);
select pg_temp.expect('member cannot read outreach', (select count(*) from outreach_attempts), 0);
update gym_users set display_name = 'Self Named' where user_id = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect('member cannot read calls', (select count(*) from call_events), 0);
select pg_temp.expect('member cannot read lead history', (select count(*) from lead_activities), 0);
select pg_temp.expect('member cannot read phone numbers', (select count(*) from gym_phone_numbers), 0);
select pg_temp.expect('member cannot read templates', (select count(*) from message_templates), 0);
select pg_temp.expect('member cannot read integrations', (select count(*) from integration_connections), 0);
update members set phone = '+15550001111' where id = '20000000-0000-0000-0000-000000000001';
select pg_temp.expect('member can update own phone', (select count(*) from members where phone = '+15550001111'), 1);
do $$ begin
  begin
    update members set status = 'active', tags = array['vip'] where id = '20000000-0000-0000-0000-000000000001';
    raise exception 'FAIL: member changed own status/tags';
  exception when insufficient_privilege then
    if sqlerrm <> 'MEMBER_FIELD_LOCKED' then raise; end if;
    raise notice 'ok  member cannot change own status or tags';
  end;
end $$;
do $$ begin
  begin
    insert into class_bookings(gym_id, session_id, member_id, status) values ('10000000-0000-0000-0000-00000000000a', '70000000-0000-0000-0000-000000000009', '20000000-0000-0000-0000-000000000001', 'attended');
    raise exception 'FAIL: member wrote a class booking directly';
  exception when insufficient_privilege then raise notice 'ok  member cannot write class bookings directly';
  end;
end $$;

-- Independent coach of gym A
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a3';
select pg_temp.expect('indie coach sees only own clients', (select count(*) from members), 1);
select pg_temp.expect('indie coach sees own product', (select count(*) from products where coach_id is not null), 1);
select pg_temp.expect('indie coach cannot see gym transactions', (select count(*) from transactions), 0);
select pg_temp.expect('indie coach sees only own ledger', (select coalesce(sum(amount_cents), 0) from coach_ledger_entries), 5000);
select pg_temp.expect('indie coach sees own payout periods', (select count(*) from coach_payout_periods), 1);
do $$ begin
  begin
    insert into coach_ledger_entries(gym_id, coach_id, kind, amount_cents, earned_on, description) values ('10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', 'adjustment', 999999, '2026-11-02', 'pay me');
    raise exception 'FAIL: coach wrote own ledger';
  exception when insufficient_privilege then raise notice 'ok  coach cannot write the payout ledger';
  end;
end $$;
update coach_ledger_entries set amount_cents = 1 where coach_id = '30000000-0000-0000-0000-000000000001';
select pg_temp.expect('coach update of ledger changes nothing', (select coalesce(sum(amount_cents), 0) from coach_ledger_entries), 5000);

select pg_temp.expect('coach cannot read billing issues', (select count(*) from billing_issues), 0);
select pg_temp.expect('coach cannot read outreach', (select count(*) from outreach_attempts), 0);
select pg_temp.expect('coach cannot read calls', (select count(*) from call_events), 0);
select pg_temp.expect('coach cannot read lead history', (select count(*) from lead_activities), 0);

-- Front desk of gym A
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a4';
select pg_temp.expect('desk sees gym A billing issues', (select count(*) from billing_issues), 3);
select pg_temp.expect('desk sees gym A outreach', (select count(*) from outreach_attempts), 1);
select pg_temp.expect('desk sees gym A templates', (select count(*) from message_templates), 1);
select pg_temp.expect('desk cannot read integrations', (select count(*) from integration_connections), 0);
select pg_temp.expect('desk cannot read sync runs', (select count(*) from sync_runs), 0);
update billing_issues set followup_status = 'contacted' where id = '90000000-0000-0000-0000-000000000001';
select pg_temp.expect('desk can set follow-up status', (select count(*) from billing_issues where followup_status = 'contacted'), 1);
update billing_issues set followup_status = 'contacted' where id = '90000000-0000-0000-0000-000000000003';
insert into outreach_attempts(gym_id, issue_id, member_id, channel, status) values ('10000000-0000-0000-0000-00000000000a', '90000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'call', 'logged');
select pg_temp.expect('desk can log outreach', (select count(*) from outreach_attempts), 2);
update outreach_attempts set body = 'rewritten';
delete from outreach_attempts;
select pg_temp.expect('outreach history cannot be rewritten or deleted', (select count(*) from outreach_attempts where body = 'original text'), 1);
select pg_temp.expect('desk sees gym A calls', (select count(*) from call_events), 1);
update call_events set followup_status = 'done', callback_attempts = 1;
select pg_temp.expect('desk can record a call-back', (select count(*) from call_events where followup_status = 'done'), 1);
delete from call_events;
select pg_temp.expect('desk cannot delete calls', (select count(*) from call_events), 1);
insert into lead_activities(gym_id, lead_id, kind, body) values ('10000000-0000-0000-0000-00000000000a', 'a1000000-0000-0000-0000-000000000001', 'call', 'called back');
update lead_activities set body = 'rewritten';
delete from lead_activities;
select pg_temp.expect('lead history cannot be rewritten or deleted', (select count(*) from lead_activities where body = 'original note'), 1);
select pg_temp.expect('desk can add lead history', (select count(*) from lead_activities), 2);
update message_templates set body = 'changed';
select pg_temp.expect('desk cannot edit templates', (select count(*) from message_templates where body = 'changed'), 0);
do $$ begin
  begin
    insert into billing_issues(gym_id, member_id, source, external_key, kind) values ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000001', 'internal', 'forged', 'failed_payment');
    raise exception 'FAIL: desk created a billing issue';
  exception when insufficient_privilege then raise notice 'ok  desk cannot create billing issues (sync only)';
  end;
end $$;
insert into billing_issues(gym_id, member_id, source, external_key, kind, amount_cents) values ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000002', 'manual', 'manual:1', 'overdue_balance', 9900);
select pg_temp.expect('desk can add a manual billing issue', (select count(*) from billing_issues where source = 'manual'), 1);
do $$ begin
  begin
    insert into billing_issues(gym_id, member_id, source, external_key, kind) values ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000003', 'manual', 'manual:x', 'overdue_balance');
    raise exception 'FAIL: desk added an issue for another gym''s member';
  exception when insufficient_privilege then raise notice 'ok  manual issues only for members of the same gym';
  end;
  begin
    insert into billing_issues(gym_id, member_id, source, external_key, kind) values ('10000000-0000-0000-0000-00000000000b', '20000000-0000-0000-0000-000000000003', 'manual', 'manual:y', 'overdue_balance');
    raise exception 'FAIL: desk added an issue to another gym';
  exception when insufficient_privilege then raise notice 'ok  desk cannot add issues to another gym';
  end;
  begin
    insert into billing_recoveries(gym_id, issue_id, member_id, amount_cents, via) values ('10000000-0000-0000-0000-00000000000a', '90000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002', 500, 'cash');
    raise exception 'FAIL: payment recorded against the wrong member';
  exception when insufficient_privilege then raise notice 'ok  a payment must match its issue''s member';
  end;
end $$;
insert into billing_recoveries(gym_id, issue_id, member_id, amount_cents, via, note) values ('10000000-0000-0000-0000-00000000000a', '90000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 2500, 'cash', 'original');
select pg_temp.expect('desk can record a payment', (select count(*) from billing_recoveries), 1);
update billing_recoveries set amount_cents = 1;
delete from billing_recoveries;
select pg_temp.expect('recorded payments cannot be edited or deleted', (select count(*) from billing_recoveries where amount_cents = 2500), 1);
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect('member cannot read recorded payments', (select count(*) from billing_recoveries), 0);
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
select pg_temp.expect('gym B owner cannot read gym A payments', (select count(*) from billing_recoveries), 0);
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a4';
do $$ begin
  begin
    insert into integration_connections(gym_id, provider) values ('10000000-0000-0000-0000-00000000000a', 'mindbody');
    raise exception 'FAIL: desk changed integrations';
  exception when insufficient_privilege then raise notice 'ok  desk cannot manage integrations';
  end;
end $$;

-- Owner of gym B
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
select pg_temp.expect('owner B sees only gym B members', (select count(*) from members), 1);
select pg_temp.expect('owner B sees no gym A packages', (select count(*) from entitlements), 0);
select pg_temp.expect('owner B sees no gym A audit', (select count(*) from audit_log), 0);
select pg_temp.expect('owner B sees no gym A invites', (select count(*) from gym_invites), 0);
select pg_temp.expect('owner B sees only gym B billing issues', (select count(*) from billing_issues), 1);
select pg_temp.expect('gym A desk could not touch gym B issue', (select count(*) from billing_issues where followup_status = 'contacted'), 0);
select pg_temp.expect('owner B sees no gym A coach ledger', (select count(*) from coach_ledger_entries where gym_id = '10000000-0000-0000-0000-00000000000a'), 0);

-- Cross-tenant write must fail
do $$ begin
  begin
    insert into members(gym_id, first_name, last_name) values ('10000000-0000-0000-0000-00000000000a', 'Evil', 'Insert');
    raise exception 'RLS FAIL: gym B owner inserted into gym A';
  exception when insufficient_privilege then raise notice 'ok  cross-tenant insert blocked';
  end;
end $$;

-- Anonymous storefront
reset request.jwt.claim.sub;
-- ---- manager gym A: manages the team, but never an owner row (0019) ----
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a5';
update gym_users set role = 'manager' where user_id = '00000000-0000-0000-0000-0000000000a1';
delete from gym_users where user_id = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.expect('manager cannot demote or remove an owner', (select count(*) from gym_users where user_id = '00000000-0000-0000-0000-0000000000a1' and role = 'owner'), 1);
do $$ begin
  begin
    update gym_users set role = 'owner' where user_id = '00000000-0000-0000-0000-0000000000a4';
    raise exception 'FAIL: manager granted owner';
  exception when insufficient_privilege then raise notice 'ok  manager cannot grant owner';
  end;
end $$;
update gym_users set role = 'head_coach' where user_id = '00000000-0000-0000-0000-0000000000a4';
select pg_temp.expect('manager can change a non-owner role', (select count(*) from gym_users where user_id = '00000000-0000-0000-0000-0000000000a4' and role = 'head_coach'), 1);
update gym_users set role = 'front_desk' where user_id = '00000000-0000-0000-0000-0000000000a4';
-- ---- owner gym A can still manage owners ----
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
update gym_users set role = 'owner' where user_id = '00000000-0000-0000-0000-0000000000a5';
select pg_temp.expect('owner can make a manager an owner', (select count(*) from gym_users where gym_id = '10000000-0000-0000-0000-00000000000a' and role = 'owner'), 2);
update gym_users set role = 'manager' where user_id = '00000000-0000-0000-0000-0000000000a5';
select pg_temp.expect('owner can demote an owner', (select count(*) from gym_users where gym_id = '10000000-0000-0000-0000-00000000000a' and role = 'owner'), 1);

-- ---- coach and gym write guards (0020) ----
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a3'; -- independent coach, gym A
do $$ begin
  begin
    insert into products(gym_id, coach_id, kind, name, price_cents) values ('10000000-0000-0000-0000-00000000000b', '30000000-0000-0000-0000-000000000001', 'lesson_pack', 'Planted in gym B', 100);
    raise exception 'FAIL: coach planted a product in another gym';
  exception when insufficient_privilege then raise notice 'ok  coach cannot add a product to another gym';
  end;
  begin
    insert into lesson_types(gym_id, coach_id, name, duration_min, price_cents) values ('10000000-0000-0000-0000-00000000000b', '30000000-0000-0000-0000-000000000001', 'Planted', 60, 100);
    raise exception 'FAIL: coach planted a lesson type in another gym';
  exception when insufficient_privilege then raise notice 'ok  coach cannot add a lesson type to another gym';
  end;
  begin
    insert into message_threads(gym_id, coach_id, member_id) values ('10000000-0000-0000-0000-00000000000b', '30000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003');
    raise exception 'FAIL: coach opened a message thread in another gym';
  exception when insufficient_privilege then raise notice 'ok  coach cannot message into another gym';
  end;
  begin
    update coaches set default_coach_split_bps = 10000 where id = '30000000-0000-0000-0000-000000000001';
    raise exception 'FAIL: coach raised their own pay split';
  exception when insufficient_privilege then raise notice 'ok  coach cannot change their own pay split';
  end;
  begin
    update coaches set rent_amount_cents = 0, employment = 'staff' where id = '30000000-0000-0000-0000-000000000001';
    raise exception 'FAIL: coach changed their own rent or employment';
  exception when insufficient_privilege then raise notice 'ok  coach cannot change their own rent or employment';
  end;
end $$;
update coaches set bio = 'Boxing since 2009' where id = '30000000-0000-0000-0000-000000000001';
select pg_temp.expect('coach can edit their own profile', (select count(*) from coaches where id = '30000000-0000-0000-0000-000000000001' and bio = 'Boxing since 2009'), 1);
insert into lesson_types(id, gym_id, coach_id, name, duration_min, price_cents) values ('b1000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', 'Boxing private', 60, 9000);
insert into private_bookings(id, gym_id, coach_id, lesson_type_id, starts_at, ends_at) values ('b2000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '30000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000001', now() + interval '1 day', now() + interval '1 day 1 hour');
select pg_temp.expect('coach can still add a lesson type and booking in their own gym', (select count(*) from private_bookings where id = 'b2000000-0000-0000-0000-000000000001'), 1);
do $$ begin
  begin
    insert into private_booking_participants(gym_id, booking_id, member_id, price_cents) values ('10000000-0000-0000-0000-00000000000a', 'b2000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000003', 0);
    raise exception 'FAIL: coach added a member of another gym to their booking';
  exception when insufficient_privilege then raise notice 'ok  coach cannot add another gym''s member to a booking';
  end;
end $$;
select pg_temp.expect('coach still cannot read the other gym''s member', (select count(*) from members where id = '20000000-0000-0000-0000-000000000003'), 0);

set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1'; -- owner gym A
do $$ begin
  begin
    update gyms set platform_fee_bps = 0 where id = '10000000-0000-0000-0000-00000000000a';
    raise exception 'FAIL: owner zeroed the platform fee';
  exception when insufficient_privilege then raise notice 'ok  owner cannot change the platform fee';
  end;
  begin
    update gyms set stripe_account_id = 'acct_someone_else', stripe_charges_enabled = true where id = '10000000-0000-0000-0000-00000000000a';
    raise exception 'FAIL: owner rewrote the payment account';
  exception when insufficient_privilege then raise notice 'ok  owner cannot rewrite the payment account';
  end;
end $$;
update gyms set name = 'Gym A Renamed' where id = '10000000-0000-0000-0000-00000000000a';
select pg_temp.expect('owner can still rename their gym', (select count(*) from gyms where id = '10000000-0000-0000-0000-00000000000a' and name = 'Gym A Renamed'), 1);
insert into gyms(id, name, slug, platform_fee_bps, stripe_charges_enabled) values ('10000000-0000-0000-0000-00000000000c', 'Gym C', 'gym-c', 0, true);
select pg_temp.expect('a new gym always starts on the standard fee with payments off', (select count(*) from gyms where id = '10000000-0000-0000-0000-00000000000c' and platform_fee_bps = 300 and not stripe_charges_enabled), 1);
set local role postgres;
delete from gyms where id = '10000000-0000-0000-0000-00000000000c';
update gyms set name = 'Gym A' where id = '10000000-0000-0000-0000-00000000000a';

-- 0022: staff limited to a location are blocked from the other locations.
set local role postgres;
insert into locations(id, gym_id, name) values
  ('60000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', 'North'),
  ('60000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000a', 'South');
insert into class_types(id, gym_id, name) values ('61000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', 'BJJ');
insert into class_sessions(id, gym_id, class_type_id, location_id, starts_at, ends_at, capacity) values
  ('62000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '61000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000001', now() + interval '1 day', now() + interval '25 hours', 10),
  ('62000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-00000000000a', '61000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000002', now() + interval '1 day', now() + interval '25 hours', 10),
  ('62000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-00000000000a', '61000000-0000-0000-0000-000000000001', null, now() + interval '1 day', now() + interval '25 hours', 10);
insert into class_bookings(gym_id, session_id, member_id) values
  ('10000000-0000-0000-0000-00000000000a', '62000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002'),
  ('10000000-0000-0000-0000-00000000000a', '62000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002');
update gym_users set location_ids = array['60000000-0000-0000-0000-000000000001']::uuid[] where user_id in ('00000000-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-0000000000a5');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a4';
select pg_temp.expect('limited desk sees its own location and location-free classes only', (select count(*) from class_sessions where gym_id = '10000000-0000-0000-0000-00000000000a'), 2);
select pg_temp.expect('limited desk sees bookings at its own location only', (select count(*) from class_bookings where gym_id = '10000000-0000-0000-0000-00000000000a'), 1);
do $$ begin
  begin
    insert into check_ins(gym_id, member_id, location_id, method) values ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000002', '60000000-0000-0000-0000-000000000002', 'staff');
    raise exception 'FAIL: limited desk checked someone in at another location';
  exception when insufficient_privilege then raise notice 'ok  limited desk cannot check in at another location';
  end;
  begin
    insert into class_bookings(gym_id, session_id, member_id) values ('10000000-0000-0000-0000-00000000000a', '62000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000001');
    raise exception 'FAIL: limited desk booked a class at another location';
  exception when insufficient_privilege then raise notice 'ok  limited desk cannot book a class at another location';
  end;
end $$;
insert into check_ins(gym_id, member_id, location_id, method) values ('10000000-0000-0000-0000-00000000000a', '20000000-0000-0000-0000-000000000002', '60000000-0000-0000-0000-000000000001', 'staff');
select pg_temp.expect('limited desk can check in at its own location', (select count(*) from check_ins where location_id = '60000000-0000-0000-0000-000000000001'), 1);
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a5';
do $$ begin
  begin
    update gym_users set location_ids = null where user_id = '00000000-0000-0000-0000-0000000000a5';
    raise exception 'FAIL: limited manager lifted their own location limit';
  exception when insufficient_privilege then raise notice 'ok  limited manager cannot lift a location limit';
  end;
end $$;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.expect('owner sees every location', (select count(*) from class_sessions where gym_id = '10000000-0000-0000-0000-00000000000a'), 3);
update gym_users set location_ids = null where user_id = '00000000-0000-0000-0000-0000000000a5';
select pg_temp.expect('owner can lift a location limit', (select count(*) from gym_users where user_id = '00000000-0000-0000-0000-0000000000a5' and location_ids is null), 1);
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect('members still see classes at every location', (select count(*) from class_sessions where gym_id = '10000000-0000-0000-0000-00000000000a'), 3);
set local role postgres;
set local request.jwt.claim.sub = '';
update gym_users set location_ids = null where user_id = '00000000-0000-0000-0000-0000000000a4';
delete from check_ins where location_id is not null;
delete from class_bookings where session_id::text like '62000000%';
delete from class_sessions where id::text like '62000000%';

-- 0021: the app saves a history entry and reads it back in one step. That must work for front desk.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a4';
with saved as (
  insert into audit_log(gym_id, actor_user_id, action, entity) values ('10000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a4', 'test.desk_sale', 'transactions') returning id
) select pg_temp.expect('front desk can save a history entry and read it back', (select count(*) from saved), 1);
select pg_temp.expect('front desk reads only the history entries they wrote', (select count(*) from audit_log where actor_user_id is distinct from '00000000-0000-0000-0000-0000000000a4'), 0);
set local role postgres;

set local role anon;
select pg_temp.expect('anon sees public gyms', (select count(*) from gyms), 2);
select pg_temp.expect('anon sees public products', (select count(*) from products), 1);
select pg_temp.expect('anon sees no members', (select count(*) from members), 0);
select pg_temp.expect('anon sees no transactions', (select count(*) from transactions), 0);
select pg_temp.expect('anon sees no invites', (select count(*) from gym_invites), 0);

-- Audit log is append-only
set local role postgres;
select pg_temp.expect('staff names: member cannot rename themselves, owner A cannot rename gym B', (select count(*) from gym_users where display_name in ('Self Named', 'Renamed')), 0);
do $$ begin
  begin
    update audit_log set action = 'tampered';
    raise exception 'FAIL: audit log was mutable';
  exception when raise_exception then
    if sqlerrm like 'FAIL%' then raise; end if;
    raise notice 'ok  audit log immutable';
  end;
end $$;

-- A coach invite must carry a coach profile
do $$ begin
  begin
    insert into gym_invites(gym_id, email, role, token_hash) values ('10000000-0000-0000-0000-00000000000a', 'c@example.com', 'coach', repeat('b', 64));
    raise exception 'FAIL: coach invite without coach_id';
  exception when check_violation then raise notice 'ok  coach invite requires coach profile';
  end;
end $$;

-- Capacity trigger
insert into class_types(id, gym_id, name) values ('60000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', 'Muay Thai');
insert into class_sessions(id, gym_id, class_type_id, starts_at, ends_at, capacity) values
  ('70000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-00000000000a', '60000000-0000-0000-0000-000000000001', now(), now() + interval '1 hour', 1);
insert into class_bookings(gym_id, session_id, member_id) values ('10000000-0000-0000-0000-00000000000a', '70000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001');
do $$ begin
  begin
    insert into class_bookings(gym_id, session_id, member_id) values ('10000000-0000-0000-0000-00000000000a', '70000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002');
    raise exception 'FAIL: overbooked';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'CLASS_FULL' then raise; end if;
    raise notice 'ok  capacity enforced';
  end;
end $$;
rollback;
