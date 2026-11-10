-- =============================================================================
-- 0012 — 'alumni' member status
--
-- A member whose PAID membership ends becomes alumni (a win-back audience).
-- Leads and trials who never paid stay prospects. Alumni never count as
-- paying members. Kept alone in this file: a new enum value can't be used in
-- the same transaction that adds it (0013 uses it).
-- =============================================================================
alter type app.member_status add value if not exists 'alumni' after 'cancelled';
