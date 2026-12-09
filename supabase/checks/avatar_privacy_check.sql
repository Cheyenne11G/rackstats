-- =============================================================================
-- RackStats — checks/avatar_privacy_check.sql   (STAGING ONLY, read-only)
-- =============================================================================
-- Verifies the 0016 storage policies on the REAL Supabase storage.objects
-- table: for every profile picture, which Staging test users the policies let
-- see it. Each check runs AS that user (role authenticated + JWT claims) or as
-- anon. It only reads, and it always ENDS WITH AN ERROR on purpose: the error
-- message is the report, and the error guarantees nothing is kept.
--
-- Expected for a picture added by Player A (League A):
--   visible to: organiser, owner, player.a, player.b    hidden from: anon, outsider
-- A replaced (retired) or unfinished upload: visible only to its owner.
--
-- RUN WHOLE in the Staging SQL editor. Refuses to run where the Staging test
-- users do not exist (i.e. on Live).
-- =============================================================================

do $check$
declare
  v_viewer text;
  v_uid    uuid;
  v_obj    record;
  v_seen   boolean;
  v_yes    text[];
  v_no     text[];
  v_report text := '';
begin
  if (select count(*) from auth.users where email in ('owner@rackstats.test', 'organiser@rackstats.test',
        'player.a@rackstats.test', 'player.b@rackstats.test', 'outsider@rackstats.test')) <> 5 then
    raise exception 'ABORTED: the Staging test users were not found. This check is for Staging only.';
  end if;
  for v_obj in
    select o.name, coalesce(u.email, '(unknown owner)') as owner_email
      from storage.objects o left join auth.users u on u.id::text = o.owner_id
     where o.bucket_id = 'avatars'
     order by 2, 1
  loop
    v_yes := '{}';
    v_no := '{}';
    foreach v_viewer in array array['anon', 'organiser', 'outsider', 'owner', 'player.a', 'player.b'] loop
      if v_viewer = 'anon' then
        perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
        set local role anon;
      else
        select id into v_uid from auth.users where email = v_viewer || '@rackstats.test';
        perform set_config('request.jwt.claims', json_build_object('sub', v_uid, 'role', 'authenticated')::text, true);
        set local role authenticated;
      end if;
      select exists (select 1 from storage.objects o where o.bucket_id = 'avatars' and o.name = v_obj.name) into v_seen;
      reset role;
      if v_seen then v_yes := v_yes || v_viewer; else v_no := v_no || v_viewer; end if;
    end loop;
    v_report := v_report || format(E'\n  picture of %s (%s): visible to [%s]; hidden from [%s]',
      v_obj.owner_email, v_obj.name, array_to_string(v_yes, ', '), array_to_string(v_no, ', '));
  end loop;
  raise exception 'CHECK FINISHED, NOTHING WAS CHANGED.%', coalesce(nullif(v_report, ''), E'\n  No pictures in the avatars bucket yet.');
end
$check$;
