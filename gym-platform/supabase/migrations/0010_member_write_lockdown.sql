-- =============================================================================
-- 0010 — Lock down member writes
--
-- Before: members could UPDATE every column of their own members row (status,
-- tags, notes…) and INSERT/UPDATE their own class_bookings directly (e.g. set
-- status = 'attended' or fee_cents = 0) through the Supabase REST API.
--
-- After:
--  * members may change only self-serve profile columns on their own row
--    (enforced by a trigger, so it holds no matter which policy let the UPDATE in);
--  * member bookings, cancellations, purchases and waiver signing go through the
--    app's server actions, which check ownership and then write with the
--    service role. Members keep read access to their own rows.
-- =============================================================================

drop policy if exists class_bookings_self_insert on public.class_bookings;
drop policy if exists class_bookings_self_update on public.class_bookings;

create or replace function app.guard_member_self_update()
returns trigger language plpgsql security definer set search_path = public, app as $$
declare
  self_serve constant text[] := array['first_name', 'last_name', 'email', 'phone', 'emergency_contact', 'sms_opt_in', 'email_opt_in', 'updated_at'];
begin
  -- Service role / migrations (no JWT), updates made by other triggers
  -- (e.g. last_attended_at on check-in), and staff who may edit members.
  if auth.uid() is null or pg_trigger_depth() > 1 or app.is_desk(old.gym_id)
     or app.has_role(old.gym_id, array['head_coach', 'coach']::app.staff_role[]) then
    return new;
  end if;
  if (to_jsonb(new) - self_serve) is distinct from (to_jsonb(old) - self_serve) then
    raise exception 'MEMBER_FIELD_LOCKED' using errcode = '42501',
      hint = 'Members can change only their name, email, phone, emergency contact and message preferences.';
  end if;
  return new;
end $$;

create trigger members_guard_self_update before update on public.members
  for each row execute function app.guard_member_self_update();

comment on function app.guard_member_self_update() is
  'Members may update only self-serve profile columns of their own row; status, tags, notes, billing and links are staff-only.';
