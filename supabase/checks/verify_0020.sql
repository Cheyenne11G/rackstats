-- RackStats — read-only verification of 0020 (imported result verification).
-- Run it whole in the SQL editor of the project you applied 0020 to. It never
-- errors and changes nothing: missing objects are reported as MISSING.
-- Every row should say OK.
with
fn(sig, public_api) as (values
  ('public.organiser_link_imported_result(uuid,uuid)', true),
  ('public.organiser_submit_imported_result(uuid,uuid,integer,text)', true),
  ('public.organiser_dismiss_imported_result(uuid,text)', true),
  ('public.league_imported_results(uuid)', true),
  ('public.my_import_submissions(uuid)', true),
  ('public.import_apply(uuid,text,text,uuid,jsonb,text)', true),
  ('rackstats_private.import_result_state(uuid)', false),
  ('rackstats_private.import_result_for_action(uuid)', false),
  ('rackstats_private.import_check_fixture(uuid,uuid,uuid,uuid)', false),
  ('public._league_import_actions_immutable()', false),
  ('public._trg_import_no_self_override()', false)),
trg(tbl, name) as (values
  ('public.league_import_result_actions', 'league_import_result_actions_no_change'),
  ('public.league_import_result_actions', 'league_import_result_actions_no_truncate'),
  ('public.league_imports', 'league_imports_no_truncate'),
  ('public.league_import_results', 'league_import_results_no_truncate'),
  ('public.match_result_submissions', 'match_result_submissions_import_no_self_override')),
tbl(name) as (values ('public.league_import_result_actions'), ('public.league_imports'), ('public.league_import_results')),
checks(n, area, check_name, result, expected) as (
  select 10, 'table', 'public.league_import_result_actions',
         case when to_regclass('public.league_import_result_actions') is null then 'MISSING'
              when (select relrowsecurity from pg_class where oid = to_regclass('public.league_import_result_actions')) then 'present, RLS on'
              else 'present, RLS OFF' end, 'present, RLS on'
  union all select 11, 'privileges', name || ' (anon / authenticated write)',
         case when to_regclass(name) is null then 'MISSING'
              when has_table_privilege('anon', to_regclass(name), 'INSERT,UPDATE,DELETE,TRUNCATE')
                or has_table_privilege('authenticated', to_regclass(name), 'INSERT,UPDATE,DELETE,TRUNCATE') then 'API ROLES CAN WRITE' else 'none' end, 'none' from tbl
  union all select 12, 'privileges', name || ' (service_role)',
         case when to_regclass(name) is null then 'MISSING'
              when has_table_privilege('service_role', to_regclass(name), 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') then 'CAN CHANGE'
              when has_table_privilege('service_role', to_regclass(name), 'SELECT') then 'read only' else 'no access' end, 'read only' from tbl
  union all select 13, 'privileges', 'public.league_import_result_actions readable by members',
         coalesce(has_table_privilege('authenticated', to_regclass('public.league_import_result_actions'), 'SELECT')::text, 'MISSING'), 'false'
  union all select 20, 'function', sig,
         case when to_regprocedure(sig) is null then 'MISSING'
              else concat_ws(', ',
                case when has_function_privilege('anon', to_regprocedure(sig), 'EXECUTE') then 'ANON CAN CALL' else 'anon cannot call' end,
                case when has_function_privilege('authenticated', to_regprocedure(sig), 'EXECUTE') = public_api then 'members ok' else 'MEMBERS WRONG' end) end,
         'anon cannot call, members ok' from fn
  union all select 30, 'trigger', tbl || ': ' || name,
         case when exists (select 1 from pg_trigger t where not t.tgisinternal and t.tgrelid = to_regclass(tbl) and t.tgname = name and t.tgenabled <> 'D')
              then 'present, enabled' else 'MISSING' end, 'present, enabled' from trg
  union all select 40, 'constraint', 'mrs_created_via_check allows organiser_import',
         coalesce((select (pg_get_constraintdef(oid) like '%organiser_import%')::text from pg_constraint
                    where conname = 'mrs_created_via_check' and conrelid = 'public.match_result_submissions'::regclass), 'MISSING'), 'true'
  union all select 41, 'constraint', 'mrs_import_check',
         case when exists (select 1 from pg_constraint where conname = 'mrs_import_check' and conrelid = 'public.match_result_submissions'::regclass)
              then 'present' else 'MISSING' end, 'present'
  union all select 50, 'import_apply', 'links only when exactly one fixture matches',
         case when to_regprocedure('public.import_apply(uuid,text,text,uuid,jsonb,text)') is null then 'MISSING'
              when (select prosrc from pg_proc where oid = to_regprocedure('public.import_apply(uuid,text,text,uuid,jsonb,text)')) like '%count(*) = 1%' then 'fixed'
              else 'OLD VERSION' end, 'fixed'
  -- my_import_submissions: SECURITY DEFINER, empty search_path, callable by signed-in users only.
  union all select 60, 'my_import_submissions', '1 exists',
         case when to_regprocedure('public.my_import_submissions(uuid)') is null then 'MISSING' else 'present' end, 'present'
  union all select 60, 'my_import_submissions', '2 SECURITY DEFINER',
         coalesce((select prosecdef::text from pg_proc where oid = to_regprocedure('public.my_import_submissions(uuid)')), 'MISSING'), 'true'
  union all select 60, 'my_import_submissions', '3 search_path is empty',
         coalesce((select coalesce(proconfig = array['search_path=""'], false)::text from pg_proc
                    where oid = to_regprocedure('public.my_import_submissions(uuid)')), 'MISSING'), 'true'
  union all select 60, 'my_import_submissions', '4 authenticated can execute',
         coalesce(has_function_privilege('authenticated', to_regprocedure('public.my_import_submissions(uuid)'), 'EXECUTE')::text, 'MISSING'), 'true'
  union all select 60, 'my_import_submissions', '5 anon cannot execute',
         coalesce(has_function_privilege('anon', to_regprocedure('public.my_import_submissions(uuid)'), 'EXECUTE')::text, 'MISSING'), 'false'
  union all select 60, 'my_import_submissions', '6 service_role cannot execute',
         coalesce(has_function_privilege('service_role', to_regprocedure('public.my_import_submissions(uuid)'), 'EXECUTE')::text, 'MISSING'), 'false'
  union all select 60, 'my_import_submissions', '7 PUBLIC cannot execute',
         coalesce(has_function_privilege('public', to_regprocedure('public.my_import_submissions(uuid)'), 'EXECUTE')::text, 'MISSING'), 'false'
)
select n, area, check_name, result, expected, case when result = expected then 'OK' when result = 'MISSING' then 'MISSING' else 'CHECK' end as status
from checks order by n, check_name;
