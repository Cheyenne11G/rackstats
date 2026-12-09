-- =============================================================================
-- RackStats — 0016_account_avatars.sql   (private profile pictures)
-- =============================================================================
-- PURPOSE
--   One profile picture per account, shared by all of that account's linked
--   player profiles, stored in a PRIVATE Supabase Storage bucket.
--
--   * Bucket "avatars": private (no public URLs), 2 MB per file, JPEG / PNG /
--     WebP only. The app resizes to 512 px before uploading.
--   * Object names are random UUIDs, never the account id (players.user_id
--     stays private, as 0010 requires).
--   * Upload: begin_avatar_upload() reserves a fresh name for the caller; the
--     storage INSERT policy allows an upload ONLY to the caller's reserved
--     name. commit_avatar_upload() then checks the stored object (owner, size,
--     type) and makes it the account's picture on every linked profile.
--   * View: the storage SELECT policy allows the owner, and members of a
--     league in which the picture's owner has a linked player profile and is
--     still a member. Nobody else: not other leagues, not anon. The app shows
--     pictures through short-lived signed URLs.
--   * Replace / remove: the previous object is retired; only its owner may
--     delete it (DELETE policy). Retired objects are never visible to others.
--   * players.avatar holds 'storage:avatars/<name>' for display only; access
--     is decided from rackstats_private.account_avatars, never from that text.
--     Signed-in users still cannot write players.avatar (0010 grants), so it is
--     only set by these functions and by the trigger that gives a newly linked
--     profile the account's current picture.
--
-- CREATES: table rackstats_private.account_avatars (RLS on, no API access);
--   helper functions rackstats_private.avatar_upload_allowed / avatar_is_mine /
--   can_view_avatar (used by the storage policies); public functions
--   begin_avatar_upload, commit_avatar_upload, clear_my_avatar, my_avatar,
--   forget_avatar_names (authenticated only); trigger
--   _trg_players_account_avatar on public.players; bucket "avatars"; four
--   policies on storage.objects (select, insert, delete; NO update).
--
-- NOT CHANGED: players columns, grants and policies; prices and allowances.
--
-- VERIFY ON STAGING BEFORE LIVE (see docs/LIVE_LAUNCH.md): the storage API's
--   own enforcement (bucket size/type limits, signed URLs) cannot be exercised
--   by the local tests, which emulate storage.objects and its policies only.
--
-- ENVIRONMENTS: Staging first; Live only after the Staging checks pass.
--   Requires 0002 (players.archived_at), 0003 (schema rackstats_private), 0010
--   (players.avatar not writable by signed-in users) and
--   Supabase Storage. Safe to re-run.
-- ROLLBACK: supabase/rollback/0016_down.sql (refuses while pictures exist).
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('storage.objects') is null or to_regclass('storage.buckets') is null then
    raise exception 'ABORTED: Supabase Storage (storage.objects / storage.buckets) not found. Nothing was changed.';
  end if;
  if to_regnamespace('rackstats_private') is null then
    raise exception 'ABORTED: schema rackstats_private not found (migration 0003 is not applied). Nothing was changed.';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'players' and column_name = 'archived_at') then
    raise exception 'ABORTED: players.archived_at not found (migration 0002 is not applied). Nothing was changed.';
  end if;
  -- Before 0010, signed-in users could write players.avatar directly.
  if has_column_privilege('authenticated', 'public.players', 'avatar', 'UPDATE')
     or has_column_privilege('authenticated', 'public.players', 'avatar', 'INSERT') then
    raise exception 'ABORTED: signed-in users can still write players.avatar (apply 0010 first). Nothing was changed.';
  end if;
  if exists (select 1 from storage.buckets b where b.id = 'avatars' and b.public) then
    raise exception 'ABORTED: a PUBLIC bucket named "avatars" already exists. Nothing was changed.';
  end if;
  if exists (select 1 from storage.objects o where o.bucket_id = 'avatars')
     and to_regclass('rackstats_private.account_avatars') is null then
    raise exception 'ABORTED: bucket "avatars" already holds objects not created by this migration. Nothing was changed.';
  end if;
end
$guard$;

-- -----------------------------------------------------------------------------
-- 1. Bucket (private, 2 MB, JPEG/PNG/WebP)
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 2097152, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
  set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- -----------------------------------------------------------------------------
-- 2. Which object is whose (private schema, no API access)
-- -----------------------------------------------------------------------------
create table if not exists rackstats_private.account_avatars (
  user_id       uuid primary key references auth.users(id) on delete cascade,
  object_name   text unique,
  pending_name  text unique,
  retired_names text[] not null default '{}',
  updated_at    timestamptz not null default now(),
  constraint account_avatars_object_name_check  check (object_name  is null or object_name  ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  constraint account_avatars_pending_name_check check (pending_name is null or pending_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
);
alter table rackstats_private.account_avatars enable row level security;
revoke all on table rackstats_private.account_avatars from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. Helpers used by the storage policies (SECURITY DEFINER, read-only)
-- -----------------------------------------------------------------------------
create or replace function rackstats_private.avatar_upload_allowed(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from rackstats_private.account_avatars a
                  where a.user_id = (select auth.uid()) and a.pending_name = p_name);
$function$;

create or replace function rackstats_private.avatar_is_mine(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select exists (select 1 from rackstats_private.account_avatars a
                  where a.user_id = (select auth.uid())
                    and (a.object_name = p_name or a.pending_name = p_name or p_name = any (a.retired_names)));
$function$;

-- The owner, or a member of a league in which the picture's owner has a
-- linked player profile and is still a member. Only the CURRENT picture.
create or replace function rackstats_private.can_view_avatar(p_name text)
 returns boolean
 language sql
 stable security definer
 set search_path to ''
as $function$
  select (select auth.uid()) is not null and (
    rackstats_private.avatar_is_mine(p_name)
    or exists (
      select 1
        from rackstats_private.account_avatars a
        join public.players p on p.user_id = a.user_id
        join public.league_members owner_m on owner_m.league_id = p.league_id and owner_m.user_id = a.user_id
        join public.league_members viewer_m on viewer_m.league_id = p.league_id and viewer_m.user_id = (select auth.uid())
       where a.object_name = p_name));
$function$;

-- -----------------------------------------------------------------------------
-- 4. Public functions (signed-in users only)
-- -----------------------------------------------------------------------------
create or replace function public.begin_avatar_upload()
 returns text
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid  uuid := (select auth.uid());
  v_name text := gen_random_uuid()::text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  -- Bounds what one account can leave in storage: retired or abandoned
  -- pictures must be deleted (the app does this) before more uploads start.
  if (select coalesce(cardinality(a.retired_names), 0) from rackstats_private.account_avatars a where a.user_id = v_uid) >= 20 then
    raise exception 'Too many unfinished picture changes. Please reload the page and try again.';
  end if;
  insert into rackstats_private.account_avatars as a (user_id, pending_name)
  values (v_uid, v_name)
  on conflict (user_id) do update
    set retired_names = case when a.pending_name is null then a.retired_names
                             else array_append(a.retired_names, a.pending_name) end,
        pending_name = excluded.pending_name, updated_at = now();
  return v_name;
end;
$function$;

create or replace function public.commit_avatar_upload()
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid  uuid := (select auth.uid());
  v_a    rackstats_private.account_avatars;
  v_o    record;
  v_size bigint;
  v_marker text;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_a from rackstats_private.account_avatars a where a.user_id = v_uid for update;
  if not found or v_a.pending_name is null then
    raise exception 'No picture upload is in progress.';
  end if;
  select o.owner_id, o.metadata into v_o from storage.objects o
   where o.bucket_id = 'avatars' and o.name = v_a.pending_name;
  if not found then
    raise exception 'The uploaded picture was not found. Please try again.';
  end if;
  if v_o.owner_id is distinct from v_uid::text then
    raise exception 'The uploaded picture does not belong to this account.';
  end if;
  begin
    v_size := (v_o.metadata ->> 'size')::bigint;
  exception when others then
    v_size := null;
  end;
  if v_size is null or v_size <= 0 or v_size > 2097152 then
    raise exception 'The picture must be 2 MB or smaller.';
  end if;
  if coalesce(v_o.metadata ->> 'mimetype', '') not in ('image/jpeg', 'image/png', 'image/webp') then
    raise exception 'The picture must be a JPEG, PNG or WebP image.';
  end if;

  v_marker := 'storage:avatars/' || v_a.pending_name;
  update rackstats_private.account_avatars a
     set retired_names = case when a.object_name is null then a.retired_names else array_append(a.retired_names, a.object_name) end,
         object_name = a.pending_name, pending_name = null, updated_at = now()
   where a.user_id = v_uid
  returning * into v_a;
  update public.players p set avatar = v_marker where p.user_id = v_uid and p.avatar is distinct from v_marker;
  return jsonb_build_object('avatar', v_marker, 'delete', to_jsonb(v_a.retired_names));
end;
$function$;

create or replace function public.clear_my_avatar()
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_a   rackstats_private.account_avatars;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  update rackstats_private.account_avatars a
     set retired_names = case when a.object_name is null then a.retired_names else array_append(a.retired_names, a.object_name) end,
         object_name = null, updated_at = now()
   where a.user_id = v_uid
  returning * into v_a;
  update public.players p set avatar = '' where p.user_id = v_uid and p.avatar like 'storage:avatars/%';
  return jsonb_build_object('avatar', null, 'delete', coalesce(to_jsonb(v_a.retired_names), '[]'::jsonb));
end;
$function$;

create or replace function public.my_avatar()
 returns jsonb
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_a   rackstats_private.account_avatars;
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  select * into v_a from rackstats_private.account_avatars a where a.user_id = v_uid;
  return jsonb_build_object(
    'avatar', case when v_a.object_name is not null then 'storage:avatars/' || v_a.object_name end,
    'delete', coalesce(to_jsonb(v_a.retired_names), '[]'::jsonb));
end;
$function$;

-- Forgets retired names whose objects are gone (the app deletes them first).
create or replace function public.forget_avatar_names(p_names text[])
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception 'You must be logged in.';
  end if;
  update rackstats_private.account_avatars a
     set retired_names = coalesce((select array_agg(n) from unnest(a.retired_names) n
                                    where not (n = any (coalesce(p_names, '{}')))
                                       or exists (select 1 from storage.objects o where o.bucket_id = 'avatars' and o.name = n)), '{}'),
         updated_at = now()
   where a.user_id = v_uid;
end;
$function$;

-- -----------------------------------------------------------------------------
-- 5. A newly linked profile shows the account's picture; an unlinked one none.
-- -----------------------------------------------------------------------------
create or replace function public._trg_players_account_avatar()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if new.user_id is null then
    if tg_op = 'UPDATE' and old.user_id is not null then
      new.avatar := '';
    end if;
    return new;
  end if;
  new.avatar := coalesce((select 'storage:avatars/' || a.object_name from rackstats_private.account_avatars a
                           where a.user_id = new.user_id and a.object_name is not null), '');
  return new;
end;
$function$;

drop trigger if exists players_account_avatar on public.players;
create trigger players_account_avatar
  before insert or update of user_id on public.players
  for each row execute function public._trg_players_account_avatar();

-- -----------------------------------------------------------------------------
-- 6. Privileges
-- -----------------------------------------------------------------------------
revoke all on function rackstats_private.avatar_upload_allowed(text) from public, anon, authenticated, service_role;
revoke all on function rackstats_private.avatar_is_mine(text) from public, anon, authenticated, service_role;
revoke all on function rackstats_private.can_view_avatar(text) from public, anon, authenticated, service_role;
grant execute on function rackstats_private.avatar_upload_allowed(text) to authenticated;
grant execute on function rackstats_private.avatar_is_mine(text) to authenticated;
grant execute on function rackstats_private.can_view_avatar(text) to authenticated;

revoke all on function public.begin_avatar_upload() from public, anon, authenticated, service_role;
revoke all on function public.commit_avatar_upload() from public, anon, authenticated, service_role;
revoke all on function public.clear_my_avatar() from public, anon, authenticated, service_role;
revoke all on function public.my_avatar() from public, anon, authenticated, service_role;
revoke all on function public.forget_avatar_names(text[]) from public, anon, authenticated, service_role;
revoke all on function public._trg_players_account_avatar() from public, anon, authenticated, service_role;
grant execute on function public.begin_avatar_upload() to authenticated;
grant execute on function public.commit_avatar_upload() to authenticated;
grant execute on function public.clear_my_avatar() to authenticated;
grant execute on function public.my_avatar() to authenticated;
grant execute on function public.forget_avatar_names(text[]) to authenticated;

-- -----------------------------------------------------------------------------
-- 7. Storage policies (authenticated only; there is deliberately no UPDATE
--    policy: every upload goes to a fresh name, so nothing is overwritten).
-- -----------------------------------------------------------------------------
drop policy if exists "RackStats avatars: view" on storage.objects;
drop policy if exists "RackStats avatars: upload own reserved name" on storage.objects;
drop policy if exists "RackStats avatars: delete own" on storage.objects;

create policy "RackStats avatars: view" on storage.objects
  as permissive for select to authenticated
  using (bucket_id = 'avatars' and rackstats_private.can_view_avatar(name));

create policy "RackStats avatars: upload own reserved name" on storage.objects
  as permissive for insert to authenticated
  with check (bucket_id = 'avatars' and rackstats_private.avatar_upload_allowed(name));

create policy "RackStats avatars: delete own" on storage.objects
  as permissive for delete to authenticated
  using (bucket_id = 'avatars' and rackstats_private.avatar_is_mine(name));

-- -----------------------------------------------------------------------------
-- 8. Self-check
-- -----------------------------------------------------------------------------
do $check$
declare
  v_fn text;
begin
  if not exists (select 1 from storage.buckets b
                  where b.id = 'avatars' and not b.public and b.file_size_limit = 2097152
                    and b.allowed_mime_types @> array['image/jpeg', 'image/png', 'image/webp']
                    and b.allowed_mime_types <@ array['image/jpeg', 'image/png', 'image/webp']) then
    raise exception 'ABORTED: self-check failed (bucket "avatars" is not private with the 2 MB JPEG/PNG/WebP limits). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_policies p
       where p.schemaname = 'storage' and p.tablename = 'objects' and p.policyname like 'RackStats avatars:%') <> 3
     or exists (select 1 from pg_catalog.pg_policies p
                 where p.schemaname = 'storage' and p.tablename = 'objects' and p.policyname like 'RackStats avatars:%'
                   and (p.roles <> array['authenticated']::name[] or p.cmd not in ('SELECT', 'INSERT', 'DELETE'))) then
    raise exception 'ABORTED: self-check failed (avatar storage policies). Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_policies p
              where p.schemaname = 'storage' and p.tablename = 'objects'
                and p.policyname not like 'RackStats avatars:%'
                and (p.qual like '%avatars%' or p.with_check like '%avatars%')) then
    raise exception 'ABORTED: self-check failed (another storage policy mentions the avatars bucket). Nothing was changed.';
  end if;
  foreach v_fn in array array['public.begin_avatar_upload()', 'public.commit_avatar_upload()', 'public.clear_my_avatar()',
                              'public.my_avatar()', 'public.forget_avatar_names(text[])',
                              'rackstats_private.avatar_upload_allowed(text)', 'rackstats_private.avatar_is_mine(text)',
                              'rackstats_private.can_view_avatar(text)'] loop
    if has_function_privilege('anon', v_fn, 'EXECUTE') or not has_function_privilege('authenticated', v_fn, 'EXECUTE') then
      raise exception 'ABORTED: self-check failed (% must be executable by authenticated only). Nothing was changed.', v_fn;
    end if;
  end loop;
  if has_table_privilege('authenticated', 'rackstats_private.account_avatars', 'SELECT')
     or has_table_privilege('anon', 'rackstats_private.account_avatars', 'SELECT') then
    raise exception 'ABORTED: self-check failed (account_avatars must not be readable by API roles). Nothing was changed.';
  end if;
  if has_column_privilege('authenticated', 'public.players', 'avatar', 'UPDATE')
     or has_column_privilege('authenticated', 'public.players', 'avatar', 'INSERT') then
    raise exception 'ABORTED: self-check failed (signed-in users can write players.avatar). Nothing was changed.';
  end if;
end
$check$;

commit;
