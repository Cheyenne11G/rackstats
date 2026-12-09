-- =============================================================================
-- RackStats — 0013_audit_log_sequence_privileges.sql   (Staging drift fix)
-- =============================================================================
-- PURPOSE
--   Removes every privilege anon and authenticated (and PUBLIC) hold on the
--   sequence behind result_audit_log.id (public.result_audit_log_id_seq).
--
-- WHY THEY EXIST (Staging only)
--   0002 creates result_audit_log with an identity column, which creates the
--   sequence implicitly. On Staging, 0002 ran BEFORE 0009, while postgres's
--   default privileges still granted ALL on new public sequences to anon and
--   authenticated. 0002 revoked the TABLE privileges but not the sequence's,
--   0007 handles tables only, and 0009 changes only FUTURE objects. So Staging
--   kept SELECT, UPDATE, USAGE (rwU) on the sequence for both API roles.
--   In the Live order (0007–0009 first) the sequence never gets these grants:
--   there this migration changes nothing and only verifies.
--
-- RISK IT REMOVES
--   USAGE allows nextval() (burns ids: harmless gaps). UPDATE allows setval():
--   moving the sequence back makes the next audit insert reuse an existing id,
--   which fails the primary key, and every results action that writes the
--   audit log (submit, confirm, review, correct, reverse, archive, opening
--   stats) would then fail until an admin fixes the sequence. Today this is
--   NOT reachable by app users: setval/nextval live in pg_catalog, which the
--   Data API does not expose, and no RackStats function calls them. It is a
--   least-privilege defect, removed before anything could expose it.
--   Billing is unaffected either way: billing_events has its own sequence,
--   which 0012 already revokes from the API roles.
--
-- NOTHING NEEDS THESE GRANTS: audit rows are written only by SECURITY DEFINER
--   functions owned by postgres, and migrations run as postgres.
--
-- ENVIRONMENTS: Staging (fixes) and Live (no-op + verification). Requires 0002.
-- ROLLBACK: supabase/rollback/0013_down.sql. RUN IT WHOLE. Single transaction.
-- =============================================================================

begin;

do $guard$
begin
  if to_regclass('public.result_audit_log_id_seq') is null then
    raise exception 'ABORTED: public.result_audit_log_id_seq not found (migration 0002 is not applied). Nothing was changed.';
  end if;
end
$guard$;

revoke all on sequence public.result_audit_log_id_seq from public, anon, authenticated;

-- Self-check: the API roles hold nothing on ANY sequence RackStats owns.
do $check$
declare
  v_left text;
begin
  select string_agg(format('%s.%s %s', n.nspname, c.relname, x.privilege_type), ', ') into v_left
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    cross join lateral aclexplode(c.relacl) x
   where c.relkind = 'S'
     and n.nspname in ('public', 'rackstats_private')
     and (x.grantee = 0 or x.grantee in ('anon'::regrole, 'authenticated'::regrole));
  if v_left is not null then
    raise exception 'ABORTED: self-check failed (API roles still hold sequence privileges: %). Nothing was changed.', v_left;
  end if;
end
$check$;

commit;
