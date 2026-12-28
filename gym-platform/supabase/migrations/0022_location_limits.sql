-- Staff who are limited to certain locations are blocked from the other
-- locations' classes, bookings, check-ins, rooms, stock and belt tests.
--
-- A person is "limited" at a gym when every staff role they hold there lists
-- locations. Owners are never limited. Members, parents and the public are not
-- affected (a member may train at any location). Rows with no location set
-- stay visible to everyone who could see them before.
--
-- These are RESTRICTIVE policies: they never grant access, they only take it
-- away, on top of the existing rules.

create or replace function app.location_ok(p_gym uuid, p_location uuid)
returns boolean language sql stable security definer set search_path = public, app as $$
  select p_location is null
    or not exists (
      select 1 from public.gym_users gu
      where gu.gym_id = p_gym and gu.user_id = auth.uid() and gu.role not in ('member', 'guardian'))
    or exists (
      select 1 from public.gym_users gu
      where gu.gym_id = p_gym and gu.user_id = auth.uid() and gu.role not in ('member', 'guardian')
        and (gu.role = 'owner' or gu.location_ids is null or p_location = any (gu.location_ids)));
$$;

-- A booking belongs to its class's location. Looked up with definer rights so a
-- hidden class can't make its bookings look location-free.
create or replace function app.session_location_ok(p_gym uuid, p_session uuid)
returns boolean language sql stable security definer set search_path = public, app as $$
  select app.location_ok(p_gym, (select s.location_id from public.class_sessions s where s.id = p_session));
$$;

do $$
declare t text;
begin
  foreach t in array array['rooms','class_series','class_sessions','check_ins','coach_availability','inventory_items','testing_events'] loop
    execute format('create policy %I on public.%I as restrictive for all to authenticated using (app.location_ok(gym_id, location_id)) with check (app.location_ok(gym_id, location_id))', t || '_location_limit', t);
  end loop;
end $$;

create policy class_bookings_location_limit on public.class_bookings as restrictive for all to authenticated
  using (app.session_location_ok(gym_id, session_id)) with check (app.session_location_ok(gym_id, session_id));

-- Someone who is limited can't lift (or change) location limits, their own included.
create or replace function app.guard_location_limits()
returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if auth.uid() is null then return new; end if;
  if (tg_op = 'INSERT' and new.location_ids is null) or (tg_op = 'UPDATE' and new.location_ids is not distinct from old.location_ids) then return new; end if;
  if not exists (
    select 1 from public.gym_users gu
    where gu.gym_id = new.gym_id and gu.user_id = auth.uid() and gu.role not in ('member', 'guardian')
      and (gu.role = 'owner' or gu.location_ids is null)) then
    raise exception 'LOCATION_LIMITED' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger gym_users_guard_location_limits before insert or update on public.gym_users
  for each row execute function app.guard_location_limits();
