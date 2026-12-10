-- Staff below manager can write to the history log but could not read it back.
-- The app saves a row and asks for it back in one step (INSERT ... RETURNING),
-- and Postgres refuses that when the saved row isn't readable. The result: a
-- front-desk sale charged the card, then failed before the member got what
-- they paid for. Letting each person read the entries they wrote themselves
-- fixes that without opening the gym's full history to them.
create policy audit_actor_read on public.audit_log for select to authenticated
  using (actor_user_id = auth.uid());
