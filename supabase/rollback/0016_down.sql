-- =============================================================================
-- RackStats — rollback/0016_down.sql   (reverses 0016)
-- =============================================================================
-- Removes the avatar storage policies, the players trigger, the avatar
-- functions and rackstats_private.account_avatars.
-- REFUSES (changing nothing) while any picture exists: any object in the
-- "avatars" bucket or any account with a current or pending picture. Storage
-- files cannot be deleted with SQL; delete them in the dashboard (Storage →
-- avatars) or have users remove their pictures first.
-- LIMITATIONS:
--   * The bucket itself is left in place (private and empty); delete it from
--     the dashboard if wanted.
--   * Roll back the FRONTEND first: the app at this commit calls these
--     functions (it then shows initials instead of pictures).
-- RUN IT WHOLE. Single transaction. Safe to re-run.
-- =============================================================================

begin;

do $guard$
begin
  if exists (select 1 from storage.objects o where o.bucket_id = 'avatars') then
    raise exception 'ABORTED: the avatars bucket still holds pictures. Delete them first. Nothing was changed.';
  end if;
  -- Nested so the table is only referenced when it exists (re-runs).
  if to_regclass('rackstats_private.account_avatars') is not null then
    if exists (select 1 from rackstats_private.account_avatars a where a.object_name is not null or a.pending_name is not null) then
      raise exception 'ABORTED: accounts still have a current or pending picture. Nothing was changed.';
    end if;
  end if;
end
$guard$;

drop policy if exists "RackStats avatars: view" on storage.objects;
drop policy if exists "RackStats avatars: upload own reserved name" on storage.objects;
drop policy if exists "RackStats avatars: delete own" on storage.objects;

drop trigger if exists players_account_avatar on public.players;
drop function if exists public._trg_players_account_avatar();
drop function if exists public.begin_avatar_upload();
drop function if exists public.commit_avatar_upload();
drop function if exists public.clear_my_avatar();
drop function if exists public.my_avatar();
drop function if exists public.forget_avatar_names(text[]);
drop function if exists rackstats_private.can_view_avatar(text);
drop function if exists rackstats_private.avatar_is_mine(text);
drop function if exists rackstats_private.avatar_upload_allowed(text);
drop table if exists rackstats_private.account_avatars;

update public.players set avatar = '' where avatar like 'storage:avatars/%';

commit;
