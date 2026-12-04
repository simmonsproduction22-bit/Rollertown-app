-- =============================================================================
-- 0019 — Only an owner can change or remove an owner
-- Managers manage the team (gym_users_manager_write, 0007), and that policy
-- already stops them from granting the owner role. These restrictive policies
-- close the other half: a manager can no longer demote or delete an owner row.
-- The app enforces the same rule in src/lib/services/team.ts.
-- =============================================================================

create policy gym_users_owner_only_update on public.gym_users as restrictive for update to authenticated
  using (role <> 'owner' or app.has_role(gym_id, array['owner']::app.staff_role[]))
  with check (role <> 'owner' or app.has_role(gym_id, array['owner']::app.staff_role[]));

create policy gym_users_owner_only_delete on public.gym_users as restrictive for delete to authenticated
  using (role <> 'owner' or app.has_role(gym_id, array['owner']::app.staff_role[]));
