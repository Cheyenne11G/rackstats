-- =============================================================================
-- RackStats — rollback/0010_down.sql   (reverses 0010_players_column_privacy.sql)
-- =============================================================================
-- Removes the 36 column grants created by 0010 and restores table-level
-- SELECT, INSERT and UPDATE on public.players for authenticated.
--
-- WARNING: after this rollback every league member can again read players'
-- email addresses through the Data API. Roll back the DATABASE before any
-- frontend rollback: the explicit-column frontend works either way, the old
-- select('*') frontend only works after this rollback.
-- RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.players') is null then
    raise exception 'ABORTED: public.players not found. Nothing was changed.';
  end if;
  if exists (select 1 from pg_catalog.pg_class c, aclexplode(c.relacl) x
              where c.oid = 'public.players'::regclass
                and x.grantee = 'authenticated'::regrole and x.privilege_type in ('SELECT', 'INSERT', 'UPDATE')) then
    raise exception 'ABORTED: migration 0010 is not applied (authenticated has table-level access to public.players). Nothing was changed.';
  end if;
  if (select count(*) from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
       where a.attrelid = 'public.players'::regclass and a.attnum > 0
         and x.grantee = 'authenticated'::regrole and not x.is_grantable
         and ((x.privilege_type = 'SELECT' and a.attname in ('id', 'league_id', 'name', 'team_id', 'rank', 'played', 'wins',
                 'losses', 'frames_won', 'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks',
                 'successful_breaks', 'pots_made', 'shots_taken', 'avatar', 'form'))
           or (x.privilege_type = 'INSERT' and a.attname in ('league_id', 'team_id', 'name', 'rank'))
           or (x.privilege_type = 'UPDATE' and a.attname in ('name', 'team_id', 'rank', 'played', 'wins', 'losses',
                 'frames_won', 'frames_lost', 'golden_breaks', 'run_out_bnf', 'dry_breaks', 'successful_breaks',
                 'pots_made', 'shots_taken')))) <> 36
     or (select count(*) from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
          where a.attrelid = 'public.players'::regclass and a.attnum > 0) <> 36 then
    raise exception 'ABORTED: public.players column privileges are not exactly those created by 0010. Nothing was changed.';
  end if;
end
$guard$;

create temporary table _d0010_before on commit drop as
select x.grantor, x.grantee, x.privilege_type, x.is_grantable
  from pg_catalog.pg_class c, aclexplode(c.relacl) x
 where c.oid = 'public.players'::regclass;

-- Column grants first (a later table-level grant would not remove them).
revoke select (id, league_id, name, team_id, rank, played, wins, losses, frames_won, frames_lost,
               golden_breaks, run_out_bnf, dry_breaks, successful_breaks, pots_made, shots_taken, avatar, form),
       insert (league_id, team_id, name, rank),
       update (name, team_id, rank, played, wins, losses, frames_won, frames_lost, golden_breaks, run_out_bnf,
               dry_breaks, successful_breaks, pots_made, shots_taken)
    on table public.players from authenticated;

grant select, insert, update on table public.players to authenticated;

do $check$
begin
  if exists (select 1 from pg_catalog.pg_attribute a, aclexplode(a.attacl) x
              where a.attrelid = 'public.players'::regclass and a.attnum > 0) then
    raise exception 'ABORTED: self-check failed (column-level privileges remain). Nothing was changed.';
  end if;
  if not (has_table_privilege('authenticated', 'public.players', 'SELECT')
          and has_table_privilege('authenticated', 'public.players', 'INSERT')
          and has_table_privilege('authenticated', 'public.players', 'UPDATE')) then
    raise exception 'ABORTED: self-check failed (table-level access not restored). Nothing was changed.';
  end if;
  -- Table ACL: the previous entries plus exactly the 3 restored ones.
  if exists ((select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass)
             except all
             (select * from _d0010_before
              union all
              select c.relowner, 'authenticated'::regrole::oid, p.priv, false
                from pg_catalog.pg_class c, unnest(array['SELECT', 'INSERT', 'UPDATE']) p(priv)
               where c.oid = 'public.players'::regclass))
     or exists ((select * from _d0010_before
                 union all
                 select c.relowner, 'authenticated'::regrole::oid, p.priv, false
                   from pg_catalog.pg_class c, unnest(array['SELECT', 'INSERT', 'UPDATE']) p(priv)
                  where c.oid = 'public.players'::regclass)
                except all
                (select x.grantor, x.grantee, x.privilege_type, x.is_grantable
                   from pg_catalog.pg_class c, aclexplode(c.relacl) x where c.oid = 'public.players'::regclass)) then
    raise exception 'ABORTED: self-check failed (unexpected table-level privilege change). Nothing was changed.';
  end if;
end
$check$;

commit;
