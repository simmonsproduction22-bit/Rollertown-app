-- =============================================================================
-- 0020 — Close write gaps for coaches and gym managers
--
-- Anyone signed in can call the database API directly with their own token, so
-- these rules must hold in the database, not only in the app.
--
-- Before:
--  * The coach "own rows" policies checked only coach_id, never gym_id. A user
--    who was a coach in one gym (anyone can create a gym) could insert
--    products, lesson types, bookings and message threads into ANY gym.
--  * A coach could update every column of their own coaches row: pay split,
--    rent, employment, even gym_id.
--  * A coach could add any member, from any gym, as a participant of their
--    own private booking, which also made that member's record readable.
--  * A gym owner or manager could change platform_fee_bps, the Stripe account
--    fields and tier on their own gym, at insert or update.
--
-- After:
--  * Coach policies require the row's gym_id to be the coach's own gym.
--  * Coaches may change only profile columns on their own row.
--  * Participants must belong to the booking's gym.
--  * Platform-controlled gym columns can only be written by the server.
-- =============================================================================

-- 1. Coach "own rows" policies: the coach AND the gym must match -------------
create or replace function app.is_my_coach(p_coach uuid, p_gym uuid)
returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from public.coaches c where c.id = p_coach and c.gym_id = p_gym and c.user_id = auth.uid());
$$;

do $$
declare t text;
begin
  foreach t in array array['lesson_types','products','coach_availability','coach_time_off','private_bookings','message_threads'] loop
    execute format('drop policy if exists %I on public.%I', t || '_own_coach', t);
    execute format('create policy %I on public.%I for all to authenticated using (app.is_my_coach(coach_id, gym_id)) with check (app.is_my_coach(coach_id, gym_id))', t || '_own_coach', t);
  end loop;
end $$;

-- Messages in a coach's thread must carry that thread's gym.
create or replace function app.is_my_coach_thread(p_thread uuid, p_gym uuid)
returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from public.message_threads t where t.id = p_thread and t.gym_id = p_gym and app.is_my_coach(t.coach_id, t.gym_id));
$$;
drop policy if exists messages_own_coach on public.messages;
create policy messages_own_coach on public.messages for all to authenticated
  using (app.is_my_coach_thread(thread_id, gym_id)) with check (app.is_my_coach_thread(thread_id, gym_id));

-- 2. Private-lesson participants: same gym as the booking and the member ------
create or replace function app.is_my_coach_participant(p_booking uuid, p_member uuid, p_gym uuid)
returns boolean language sql stable security definer set search_path = public, app as $$
  select exists (select 1 from public.private_bookings b where b.id = p_booking and b.gym_id = p_gym and app.is_my_coach(b.coach_id, b.gym_id))
     and exists (select 1 from public.members m where m.id = p_member and m.gym_id = p_gym);
$$;
drop policy if exists pbp_own_coach on public.private_booking_participants;
create policy pbp_own_coach on public.private_booking_participants for all to authenticated
  using (booking_id in (select app.my_coach_booking_ids()))
  with check (app.is_my_coach_participant(booking_id, member_id, gym_id));

-- 3. A coach may change only profile columns on their own row ----------------
create or replace function app.guard_coach_self_update()
returns trigger language plpgsql security definer set search_path = public, app as $$
declare
  profile constant text[] := array['display_name', 'email', 'phone', 'bio', 'specialties', 'photo_path', 'color', 'accepts_privates'];
begin
  -- Server (no JWT), updates made by other triggers, and gym managers.
  if auth.uid() is null or pg_trigger_depth() > 1 or app.is_manager(old.gym_id) then
    return new;
  end if;
  if (to_jsonb(new) - profile) is distinct from (to_jsonb(old) - profile) then
    raise exception 'COACH_FIELD_LOCKED' using errcode = '42501',
      hint = 'Coaches can change only their own profile. Pay split, rent and employment are set by the gym.';
  end if;
  return new;
end $$;
drop trigger if exists coaches_guard_self_update on public.coaches;
create trigger coaches_guard_self_update before update on public.coaches
  for each row execute function app.guard_coach_self_update();

-- 4. Platform-controlled gym columns: server only ----------------------------
create or replace function app.guard_gym_platform_columns()
returns trigger language plpgsql security definer set search_path = public, app as $$
begin
  if auth.uid() is null then return new; end if;  -- server / migrations
  if tg_op = 'INSERT' then
    new.platform_fee_bps := 300;
    new.stripe_account_id := null;
    new.stripe_charges_enabled := false;
    new.stripe_payouts_enabled := false;
    new.tier := 'premium';
    return new;
  end if;
  if new.platform_fee_bps is distinct from old.platform_fee_bps
     or new.stripe_account_id is distinct from old.stripe_account_id
     or new.stripe_charges_enabled is distinct from old.stripe_charges_enabled
     or new.stripe_payouts_enabled is distinct from old.stripe_payouts_enabled
     or new.tier is distinct from old.tier then
    raise exception 'GYM_FIELD_LOCKED' using errcode = '42501',
      hint = 'The platform fee, payment account and plan are set by the platform.';
  end if;
  return new;
end $$;
drop trigger if exists gyms_guard_platform_columns on public.gyms;
create trigger gyms_guard_platform_columns before insert or update on public.gyms
  for each row execute function app.guard_gym_platform_columns();

comment on function app.guard_coach_self_update() is 'Coaches may update only profile columns of their own row; pay terms are manager-only.';
comment on function app.guard_gym_platform_columns() is 'platform_fee_bps, Stripe account fields and tier can only be written by the server (service role).';
