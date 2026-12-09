-- =============================================================================
-- RackStats — rollback/0015_down.sql   (reverses 0015)
-- =============================================================================
-- Drops my_player_profiles, my_fixtures, organiser_hub_summary and
-- add_me_as_player. Nothing else changes.
-- LIMITATIONS:
--   * Player profiles created with add_me_as_player are NOT removed: they are
--     ordinary linked players and may already have results.
--   * Roll back the FRONTEND first: the app at this commit calls these
--     functions (My Game, Organiser Hub).
-- RUN IT WHOLE. Single transaction. Safe to re-run.
-- =============================================================================

begin;

drop function if exists public.my_player_profiles();
drop function if exists public.my_fixtures(integer);
drop function if exists public.organiser_hub_summary();
drop function if exists public.add_me_as_player(uuid, text, boolean);

commit;
