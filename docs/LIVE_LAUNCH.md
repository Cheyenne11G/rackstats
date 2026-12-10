# RackStats Live launch runbook

**Nothing in this file has been run against Live.** Every step marked 🔒 needs the owner's explicit approval at the time it is run. Run SQL in the Supabase **SQL Editor** of the named project, pasting **one whole file** per run. Every migration runs as a single transaction and aborts with `ABORTED … Nothing was changed.` if its guard fails. On any error: stop, change nothing else, and report the message.

## Before you start (read-only)
1. **Backup.** Take a fresh `pg_dump -Fc` of Live, as done on 2026-12-09, and keep it outside the repository.
   - The Free plan has no managed backups or PITR.
   - A local restore test restored all tables and row counts. Supabase-specific objects (vault, the API roles) were missing from the restore, so this is not a full recovery proof.
2. **Audit.** Re-run audit v3 on Live and confirm:
   - all migrations show NOT APPLIED;
   - check 2.7 counts are 0, especially the result submissions, since 0002 aborts if any exist.
3. **Dashboard checks.**
   - **Data API → Exposed schemas:** `public` and `graphql_public` only. `rackstats_private` must not be listed.
   - **Vercel:**
     - Production serves `main` (`5746dea`).
     - The production branch is `main`.
     - From this branch on, `npm run build` builds Previews in **Staging** mode (`VERCEL_ENV=preview`). The Preview-scoped `VITE_` variables must therefore be the Staging ones (see E1), or Preview builds fail. Production builds are unchanged (Live).
4. **Quiet window.** Pick a quiet time and tell organisers. **No player or league deletions** from 0004 until 0005 is done, and **no archiving** until 0011 is done.

## Phase A — privilege hardening 🔒 (Live SQL)
Run these files in order, one run per file:
1. `0007_revoke_elevated_table_privileges.sql`
2. `0008_function_privileges.sql`
3. `0009_default_privileges.sql`

Check: the old app (5746dea) still signs in and lists leagues, players and fixtures.

## Phase B — results workflow and subscriptions 🔒 (Live SQL)
4. `0001_organisers_can_view_league_members.sql`
5. `0002_results_schema.sql`
6. `0003_results_functions.sql`
7. `0004_results_enable.sql`
8. `0005_results_audit_privacy.sql` (**immediately** after 0004)
9. `0012_subscriptions_billing.sql`
10. `0013_audit_log_sequence_privileges.sql`: changes nothing on Live, because in this order the audit-log sequence never received API-role grants. Its self-check confirms that no API role holds privileges on any sequence.
11. `0014_billing_grace_from_period_end.sql`: fixes the grace period after a failed payment, so it runs from the period end and a late failure notice cannot restore an expired plan. Replaces one function; no table, price or privilege changes.
12. `0015_my_game_and_organiser_hub.sql`: adds the My Game and Organiser Hub read functions and "Add me as a player". Adds four functions only (signed-in users); no table, policy or price changes.

About step 9:
- It may run any time after 0003, but it is recommended here.
- It is compatible with both 5746dea and the new frontend.
- **Commercial decision before step 9:** 0012 enforces the free allowance of 1 owned league as soon as it is applied, while paid plans can only be bought once live payments are enabled. If you want new second leagues to stay possible until then, approve this one-line data change straight after 0012, and set it back to 1 when payments go live:
  `update public.billing_settings set int_value = 1000 where key = 'free_owned_leagues';`

Checks after Phase B (read-only):
```sql
select plan, billing_interval, amount_cents from public.billing_plans order by sort_order;                    -- 4 rows
select grantee, privilege_type from information_schema.role_table_grants
 where table_schema = 'public' and table_name = 'subscriptions' and grantee in ('anon','authenticated');     -- authenticated SELECT only
select count(*) from public.subscriptions;                                                                   -- unchanged from before 0012
```
In the old app, editing a player's stats is now refused (expected), so keep the gap until Phase C short.

## Phase C — deploy the new frontend 🔒 (GitHub + Vercel)
13. Fast-forward `main` to the verified feature-branch commit and push. Vercel then deploys Production.

Checks on https://rackstats.vercel.app:
- Sign in, then confirm leagues, players and fixtures load.
- Submit a result as a participant, confirm it as the opponent, then approve it as an organiser (use a test league).
- The Membership page shows your plan and prices.
- **Subscribe** shows "Payments are not available yet". This is expected: Production has no billing variables yet.

## Phase D — player privacy 🔒 (Live SQL)
14. `0010_players_column_privacy.sql`
15. `0011_players_archive_visibility.sql` (**immediately** after 0010)
16. `0016_account_avatars.sql` (profile pictures), **only after the Staging picture checks in E0 have passed**. It refuses to run before 0010. Until it is applied, the app shows initials and hides the picture controls.
Steps 17–19 run **in this order, and only after every Phase E0b check has passed on Staging**. If any E0b check fails, skip all three; nothing else depends on them.
17. `0017_competitions.sql`: fixture generator (competitions).
18. `0019_competition_events_hardening.sql`, **immediately** after 0017: the competition audit log becomes read-only for the server key (service_role) and cannot be truncated, like the other audit logs. It changes nothing else.
   Check: `select has_table_privilege('service_role', 'public.competition_events', 'SELECT') as can_read, has_table_privilege('service_role', 'public.competition_events', 'INSERT,UPDATE,DELETE,TRUNCATE') as can_change, (select count(*) from pg_trigger where tgname = 'competition_events_no_truncate') as truncate_trigger;` → `true`, `false`, `1`.
19. `0018_league_imports.sql`: imports and documents (requires 0017).
   Check: `select id, public from storage.buckets where id = 'league-documents';` → private. Then, as an organiser on https://rackstats.vercel.app, open Fixture generator and Import & documents for a test league (no publishing on a real league).

Until steps 17–19 are applied, the generator and import pages say they are not available yet; nothing else is affected.

Checks:
- Players load.
- Archive and restore work.
- The browser network tab shows no `email` in player responses.

Ask everyone to reload the app.

## Phase E0 — My Game, Organiser Hub and profile pictures on Staging (before Live)
1. On **Staging**, apply `0015_my_game_and_organiser_hub.sql`, then `0016_account_avatars.sql`, one run per file. Redeploy the Preview.
2. Check (read-only): `select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'avatars';` → private, 2097152, JPEG/PNG/WebP. `select policyname, cmd, roles from pg_policies where schemaname = 'storage' and tablename = 'objects';` → exactly the three "RackStats avatars:" policies (SELECT, INSERT, DELETE), plus any policies you already had.
3. With the Staging test users on the Preview:
   - [ ] Player A: My Game shows only Player A's profile, fixtures and results; Signature Stats, head-to-head and trends are locked without Player Premium.
   - [ ] Owner (no player profile): sees the Organiser Hub but no My Game. "Add me as a player" in League A creates the profile; My Game then appears. Trying the name "Test Player 01" warns about a possible duplicate.
   - [ ] Organiser (plays and organises): sees My Game and the Organiser Hub together.
   - [ ] Outsider: sees only League B in the Hub; nothing from League A.
   - [ ] Player A adds a picture (JPEG, PNG, WebP; a large phone photo is resized). Player B and the organiser see it on Player A's profile; the outsider does not.
   - [ ] **Privacy (storage policies):** in the Staging SQL editor run the whole of `supabase/checks/avatar_privacy_check.sql`. It is read-only and ends with an error on purpose; the message is the report. Player A's picture must be visible to organiser, owner, player.a and player.b, and hidden from anon and outsider.
   - [ ] **Privacy (signed links):** in Player A's browser, open the picture in a new tab and copy its address. It must stop opening after one hour.
   - [ ] Change picture: the old one disappears for others. Remove picture: initials everywhere.
   - [ ] Storage → avatars in the dashboard: after removing, no leftover objects (or only the current one).
4. **Do not apply 0016 on Live unless every check above passes.** If one fails, report it; 0016 can be rolled back with `0016_down.sql` once the bucket is empty.

## Phase E0b — Fixture generator and imports on Staging (must pass before Live steps 17–19)
See `docs/ORGANISER_TOOLS.md` for how the tools work.
1. On **Staging**, after 0016, apply in this order, one run per file (the same order as Live steps 17–19):
   1. `0017_competitions.sql` (applied on Staging 2026-12-10).
   2. `0019_competition_events_hardening.sql`. Check: the query under Live step 18 → `true`, `false`, `1`.
   3. `0018_league_imports.sql`.

   Then redeploy the Preview.
2. Check (read-only): `select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'league-documents';` → private, 10485760, PDF/CSV. `select policyname, cmd from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'RackStats documents:%';` → 3 rows (SELECT, INSERT, DELETE).
3. As **owner** of League A on the Preview (Organiser Hub → League A → Fixture generator):
   - [ ] Round-robin, 5 players: preview shows byes and 10 matches; **Save draft** creates no fixtures (Matches page unchanged); **Publish** creates 10.
   - [ ] Knockout, 4 linked players with third place: publish creates 2 semi-finals only. Submit, confirm and approve one semi-final: the winner appears in the final only after approval; a disputed or rejected result moves nobody.
   - [ ] Reverse that approved semi-final (Manage league → Awaiting review/Results): the unplayed final slot is cleared again.
   - [ ] Groups → knockout: after every group result is approved, the group tables appear; confirm them (a note is required if tied); the knockout fixtures are created.
   - [ ] As **player.a**: Fixture generator and Import & documents are not in the menu, and the Hub does not appear.
4. Import & documents (owner):
   - [ ] Players CSV from the template (add a row `=HYPERLINK("x")`): it is flagged and not imported; the summary lists imported/skipped/rejected; importing the same file again says it was already imported.
   - [ ] 1v1 fixtures CSV: becomes a **draft** in the fixture generator; nothing on the Matches page until published.
   - [ ] Historical results CSV: listed under History as **Unverified**; the fixtures, results and League table do not change.
   - [ ] PDF fixture list: lines are read, unclear lines are listed separately, import creates a draft. A renamed non-PDF file is refused.
   - [ ] Documents: open (link expires after a minute), replace, remove. As **organiser** of League B (outsider): League A's documents are not listed and cannot be opened.
5. Live: included in the launch (owner decision, 2026-12-10) as Phase D steps 17–19, **only if every check above passes**. If any check fails, launch without them and add them later; nothing else depends on them. They change no existing table, policy or grant (0019 changes only grants on 0017's own audit table).

## Phase E — payments 🔒 (Staging first, then Live)

### E1. Staging and sandbox (approved as routine testing)
1. Configure Vercel **Preview** environment variables (scope: Preview only), as listed in `.env.example`:
   - the browser app: `VITE_APP_ENV=staging`, `VITE_SUPABASE_PROJECT_REF`, `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` for **Staging**. Preview builds refuse to build otherwise, and refuse the Live project;
   - the functions: **Staging** `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`;
   - `PAYFAST_MODE=sandbox`;
   - the sandbox merchant ID, key and passphrase.
2. Let PayFast's notification through Vercel Authentication **without opening the Preview**:
   - Under **Settings → Deployment Protection → Protection Bypass for Automation**, create a **new, dedicated** secret named e.g. "PayFast sandbox ITN".
   - Copy it into the Preview-only variable `PAYFAST_NOTIFY_PROTECTION_BYPASS`.
   - The server adds it only to the `notify_url` it signs for PayFast. Return and cancel links do not carry it, so the buyer's browser still needs a Vercel login.
   - It is refused in live mode and on Production.
   - **Residual risk:** Vercel bypass secrets are project-wide. Anyone holding this one can open any Preview. It is shown only to people who can already open the Preview (in the checkout form) and to PayFast's sandbox. **Revoke it as soon as sandbox testing ends.**
   - Do not disable protection and do not add a domain exception.
3. On **Staging**, apply `0013_audit_log_sequence_privileges.sql`, then `0012_subscriptions_billing.sql`, one run per file.
   - 0013 removes the stray anon/authenticated privileges on `result_audit_log_id_seq`. They exist only on Staging, because 0002 ran there before 0009.
   - Check: `select relacl from pg_class where oid = 'public.result_audit_log_id_seq'::regclass;` should list only postgres and service_role.
   - Then apply `0014_billing_grace_from_period_end.sql` (after 0012). Check: `select count(*) from public.subscriptions where grace_until > current_period_end + interval '7 days';` should be 0. A non-zero count means a row got grace from the 0012 bug; 0014 does not recalculate existing rows, so report it.
4. Redeploy the branch, since Preview variables apply to new deployments only. On the Preview, the staging banner should show and sign-in should use the Staging test users.
5. On the Preview URL, run through this list. After each step, check `select * from public.billing_events order by id desc limit 5;` on Staging.
   - [ ] Player Premium, monthly: the sandbox payment activates the plan and Signature Stats appear.
   - [ ] Annual Player Premium: the price is R499 and the frequency is annual.
   - [ ] Organiser plan with 2 extra leagues: R349, and a limit of 5 leagues.
   - [ ] Upgrade Organiser → Club: the old sandbox subscription is cancelled at PayFast.
   - [ ] Downgrade Club → Organiser: scheduled, and the PayFast amount is updated in the sandbox dashboard.
   - [ ] Cancel: the plan is kept until the period end, and the PayFast subscription is cancelled.
   - [ ] Cancel at the PayFast checkout: "Payment cancelled", nothing granted.
   - [ ] A failed renewal, if the sandbox can simulate one: `past_due`, then grace. **Confirm the `payment_status` value PayFast sends.**
   - [ ] Confirm the API `amount` is in cents: an update to 14900 shows R149.00 at PayFast.
   - [ ] A renewal ITN: check that it arrives and is `renewed`. The sandbox can trigger a recurring payment from its dashboard. Note whether it carries `m_payment_id`; it is matched by token if not.
   - [ ] If any notification is refused, the Vercel function log says why: `billing notify rejected <reason>`, with reasons signature / merchant / source / confirmation / currency / amount. It never prints the payload. If the reason is `source`, PayFast sent from an address outside its published hostnames; report it rather than relaxing the check.
6. When finished, revoke the bypass secret and delete `PAYFAST_NOTIFY_PROTECTION_BYPASS`.

### E2. Live payments 🔒🔒 (real money)
1. Get PayFast merchant approval. Set the live passphrase and enable recurring billing and the API.
2. If you raised `free_owned_leagues`, set it back to 1 🔒.
3. Configure Vercel **Production** server variables 🔒:
   - Live `SUPABASE_URL`;
   - Live `SUPABASE_PUBLISHABLE_KEY` and `SUPABASE_SECRET_KEY`;
   - `PAYFAST_MODE=live` and `PAYFAST_LIVE_PAYMENTS=enabled`;
   - the live merchant ID, key and passphrase;
   - `APP_BASE_URL=https://rackstats.vercel.app`.

   Then redeploy 🔒.
4. Make one real low-risk purchase, such as Player Premium monthly with the owner's own card. Verify the activation, then cancel it, and refund it in the PayFast dashboard if wanted.

## Rollback
- **Migrations:** run the down files in reverse order.
  - `0012_down` refuses once any billing activity exists: fix forward from then on.
  - `0002_down` and `0004_down` refuse once results or archived players exist.
  - `0011_down` must run before `0010_down`.
  - `0014_down` must run before `0012_down`. It restores 0012's function exactly, which re-introduces the late-failure grace bug, and does not change any rows.
  - `0016_down` refuses while any picture exists (delete them in Storage first; the empty private bucket is left in place). `0015_down` drops its four functions; profiles created with "Add me as a player" stay.
  - `0018_down` refuses while documents or import history exist; `0017_down` refuses once a competition is published (fix forward). Roll back in reverse order: 0018_down, 0019_down, 0017_down. `0019_down` gives service_role ALL on the competition audit log back and removes its TRUNCATE trigger (re-opening the gap 0019 closed).
  - `0013_down` is for Staging only. On Live it would *add* privileges Live never had.
- **Frontend:**
  - Vercel Instant Rollback to 5746dea is safe **only before 0010**.
  - After 0010, roll back the database first (`0011_down`, then `0010_down`), which re-exposes emails. Avoid this.
- **Payments:** remove `PAYFAST_LIVE_PAYMENTS` (or set `PAYFAST_MODE=sandbox`) and redeploy. Checkouts stop at once. Existing PayFast subscriptions keep billing until they are cancelled in PayFast.
