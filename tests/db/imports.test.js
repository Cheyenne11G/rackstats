// Migration 0018: league documents (private storage) and CSV/PDF imports.
// Storage is emulated as in avatars.test.js: storage.objects is written and
// read AS the signed-in user, so only the storage policies decide.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDb, inTx, expectAbort, privilegeSnapshot, userId, LIVE_SEQUENCE, MIGRATION_0018, DOWN_0018,
  HARDENING, RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016, MIGRATION_0017,
  MIGRATION_0019
} from '../helpers/db.js';
import { seedIds } from '../helpers/results.js';

const as = (ctx, who, sql, params = []) => (who === 'anon' ? ctx.asRole('anon', d => d.query(sql, params)) : ctx.as(who, d => d.query(sql, params)));
const one = async (ctx, who, sql, params) => (await as(ctx, who, sql, params)).rows[0]?.r;
const refused = (p, re) => assert.rejects(p, e => { assert.match(e.message, re); return true; });
const SHA = 'a'.repeat(64);
const begin = (ctx, who, league, { name = 'fixtures.pdf', kind = 'fixtures', source = 'pdf', size = 1000, sha = SHA, replaces = null } = {}) =>
  one(ctx, who, 'select public.begin_document_upload($1, $2, $3, $4, $5, $6, $7) r', [league, name, kind, source, size, sha, replaces]);
async function upload(ctx, who, objectName, { size = 1000, mimetype = 'application/pdf' } = {}) {
  return as(ctx, who, "insert into storage.objects (bucket_id, name, owner_id, metadata) values ('league-documents', $1, $2, $3)",
    [objectName, await userId(ctx.db, who), JSON.stringify({ size, mimetype })]);
}
const commit = (ctx, who, id) => one(ctx, who, 'select public.commit_document_upload($1) r', [id]);
const sees = async (ctx, who, objectName) =>
  (await as(ctx, who, "select count(*)::int n from storage.objects where bucket_id = 'league-documents' and name = $1", [objectName])).rows[0].n === 1;
const imp = (ctx, who, league, kind, rows, { source = 'csv', doc = null, name = null } = {}) =>
  one(ctx, who, 'select public.import_apply($1, $2, $3, $4, $5::jsonb, $6) r', [league, kind, source, doc, JSON.stringify(rows), name]);
const count = (ctx, sql, params = []) => ctx.priv(async d => (await d.query(sql, params)).rows[0].n);

describe('0018 documents', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('the bucket is private (10 MB, PDF/CSV) and only owners and organisers can start an upload', async () => {
    const b = (await db.query("select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'league-documents'")).rows[0];
    assert.deepEqual(b, { public: false, file_size_limit: 10485760, allowed_mime_types: ['application/pdf', 'text/csv'] });
    await inTx(db, async ctx => {
      await refused(begin(ctx, 'player.a', s.la), /owner or organisers/);
      await refused(begin(ctx, 'outsider', s.la), /owner or organisers/);
      await refused(begin(ctx, 'anon', s.la), /permission denied/);
      const r = await begin(ctx, 'organiser', s.la, { name: '../../etc/Fixtures 2027.pdf' });
      assert.match(r.object_name, /^[0-9a-f-]{36}$/);
      const doc = (await ctx.priv(d => d.query('select filename, status from public.league_documents where id = $1', [r.id]))).rows[0];
      assert.deepEqual(doc, { filename: 'Fixtures 2027.pdf', status: 'uploading' }, 'path stripped from the file name');
    });
  });

  test('limits: size by type, file kind, fingerprint, and at most 20 unfinished uploads per league', async () => {
    await inTx(db, async ctx => {
      await refused(begin(ctx, 'owner', s.la, { source: 'csv', size: 1048577 }), /too large/);
      await refused(begin(ctx, 'owner', s.la, { size: 10485761 }), /too large/);
      await refused(begin(ctx, 'owner', s.la, { source: 'exe' }), /Only CSV and PDF/);
      await refused(begin(ctx, 'owner', s.la, { kind: 'malware' }), /Choose what the document contains/);
      await refused(begin(ctx, 'owner', s.la, { sha: 'nope' }), /fingerprint/);
      await refused(begin(ctx, 'owner', s.la, { name: 'a\u0007b.pdf' }), /file name is not valid/);
      for (let i = 0; i < 20; i++) await begin(ctx, 'owner', s.la);
      await refused(begin(ctx, 'owner', s.la), /Too many unfinished uploads/);
    });
  });

  test('uploads only to your own reservation; commit re-checks owner, size and type', async () => {
    await inTx(db, async ctx => {
      const r = await begin(ctx, 'organiser', s.la, { size: 1234 });
      await refused(upload(ctx, 'owner', r.object_name, { size: 1234 }), /row-level security/);   // someone else's reservation
      await refused(upload(ctx, 'organiser', crypto.randomUUID(), { size: 1234 }), /row-level security/);
      await refused(commit(ctx, 'organiser', r.id), /was not found/);
      await upload(ctx, 'organiser', r.object_name, { size: 999 });
      await refused(commit(ctx, 'organiser', r.id), /does not match the file that was checked/);
      const r2 = await begin(ctx, 'organiser', s.la, { size: 50, source: 'csv', name: 'players.csv', kind: 'players' });
      await upload(ctx, 'organiser', r2.object_name, { size: 50, mimetype: 'application/pdf' });
      await refused(commit(ctx, 'organiser', r2.id), /file type does not match/);
      const r3 = await begin(ctx, 'organiser', s.la, { size: 1000 });
      await upload(ctx, 'organiser', r3.object_name);
      await refused(commit(ctx, 'owner', r3.id), /cannot be completed/, 'only the uploader commits');
      await commit(ctx, 'organiser', r3.id);
      await refused(commit(ctx, 'organiser', r3.id), /cannot be completed/);
    });
  });

  test('only the league\'s owner and organisers can see documents; no other league, player or anon', async () => {
    await inTx(db, async ctx => {
      const r = await begin(ctx, 'owner', s.la);
      await upload(ctx, 'owner', r.object_name);
      await commit(ctx, 'owner', r.id);
      for (const who of ['owner', 'organiser']) assert.equal(await sees(ctx, who, r.object_name), true, who);
      for (const who of ['player.a', 'player.b', 'outsider', 'anon']) assert.equal(await sees(ctx, who, r.object_name), false, who);
      assert.equal((await as(ctx, 'player.a', 'select id from public.league_documents')).rows.length, 0);
      assert.equal((await as(ctx, 'outsider', 'select id from public.league_documents')).rows.length, 0);
      assert.equal((await as(ctx, 'organiser', 'select id, filename from public.league_documents')).rows.length, 1);
      await refused(as(ctx, 'organiser', 'select uploaded_by from public.league_documents'), /permission denied/);
      // League B's owner uploads there; League A's organisers cannot see it.
      const rb = await begin(ctx, 'outsider', s.lb);
      await upload(ctx, 'outsider', rb.object_name);
      await commit(ctx, 'outsider', rb.id);
      assert.equal(await sees(ctx, 'owner', rb.object_name), false);
      await refused(one(ctx, 'owner', 'select public.remove_document($1) r', [rb.id]), /owner or organisers/);
    });
  });

  test('remove: hidden from reading, deletable by organisers only, imported records untouched; replacements link back', async () => {
    await inTx(db, async ctx => {
      const r = await begin(ctx, 'owner', s.la, { kind: 'players', source: 'csv', size: 100, name: 'players.csv' });
      await upload(ctx, 'owner', r.object_name, { size: 100, mimetype: 'text/csv' });
      await commit(ctx, 'owner', r.id);
      await imp(ctx, 'owner', s.la, 'players', [{ name: 'Imported Person' }], { doc: r.id });
      assert.equal((await as(ctx, 'player.a', "delete from storage.objects where bucket_id = 'league-documents' and name = $1", [r.object_name])).affectedRows, 0);
      assert.equal((await as(ctx, 'owner', "delete from storage.objects where bucket_id = 'league-documents' and name = $1", [r.object_name])).affectedRows, 0, 'not while it is in use');
      const name = await one(ctx, 'organiser', 'select public.remove_document($1) r', [r.id]);
      assert.equal(name, r.object_name);
      assert.equal((await as(ctx, 'player.b', "delete from storage.objects where bucket_id = 'league-documents' and name = $1", [r.object_name])).affectedRows, 0);
      assert.equal((await as(ctx, 'organiser', "delete from storage.objects where bucket_id = 'league-documents' and name = $1", [r.object_name])).affectedRows, 1);
      assert.equal(await count(ctx, "select count(*)::int n from public.players where name = 'Imported Person'"), 1, 'imported records stay');
      const rep = await begin(ctx, 'owner', s.la, { kind: 'players', source: 'csv', size: 100, name: 'players v2.csv', replaces: r.id });
      assert.equal((await ctx.priv(d => d.query('select replaces_id from public.league_documents where id = $1', [rep.id]))).rows[0].replaces_id, r.id);
      await refused(begin(ctx, 'outsider', s.lb, { replaces: r.id }), /being replaced was not found/);
    });
  });
});

describe('0018 imports', () => {
  let db, s;
  before(async () => { db = await buildDb({ migrations: LIVE_SEQUENCE }); s = await seedIds(db); });

  test('players: valid rows imported; duplicates, existing names, formulas and unknown teams handled; retries change nothing', async () => {
    await inTx(db, async ctx => {
      const before = await count(ctx, 'select count(*)::int n from public.players where league_id = $1', [s.la]);
      const rows = [
        { name: 'Alice Ngcobo', team: 'test team red' },
        { name: 'alice ngcobo' },                  // duplicate in file
        { name: 'Test Player A' },                 // already in the league
        { name: '=HYPERLINK("http://x")' },         // formula
        { name: '' },                              // missing
        { name: 'Bob', team: 'Nonexistent FC' },    // unknown team
        { name: 'Carol  Dlamini' },
        'not an object'
      ];
      const r = await imp(ctx, 'organiser', s.la, 'players', rows);
      assert.equal(r.duplicate, false);
      assert.deepEqual(r.imported.map(x => x.name), ['Alice Ngcobo', 'Carol Dlamini']);
      assert.deepEqual(r.skipped.map(x => [x.row, x.reason]), [[2, 'Listed twice in this file.'], [3, 'Already in this league.']]);
      assert.deepEqual(r.rejected.map(x => x.row), [4, 5, 6, 8]);
      assert.equal(await count(ctx, 'select count(*)::int n from public.players where league_id = $1', [s.la]), before + 2);
      const alice = (await ctx.priv(d => d.query("select p.user_id, t.name team from public.players p left join public.teams t on t.id = p.team_id where p.name = 'Alice Ngcobo'"))).rows[0];
      assert.deepEqual(alice, { user_id: null, team: 'Test Team Red' }, 'unlinked; no account is ever created or linked');
      // Retry: the same rows again → same summary, nothing added.
      const again = await imp(ctx, 'organiser', s.la, 'players', rows);
      assert.equal(again.duplicate, true);
      assert.equal(again.import_id, r.import_id);
      assert.equal(await count(ctx, 'select count(*)::int n from public.players where league_id = $1', [s.la]), before + 2);
    });
  });

  test('permissions, limits and bad input', async () => {
    await inTx(db, async ctx => {
      await refused(imp(ctx, 'player.a', s.la, 'players', [{ name: 'X' }]), /owner or organisers/);
      await refused(imp(ctx, 'outsider', s.la, 'players', [{ name: 'X' }]), /owner or organisers/);
      await refused(imp(ctx, 'anon', s.la, 'players', [{ name: 'X' }]), /permission denied/);
      await refused(imp(ctx, 'owner', s.la, 'players', []), /between 1 and 2000/);
      await refused(imp(ctx, 'owner', s.la, 'players', Array.from({ length: 2001 }, (_, i) => ({ name: `P${i}` }))), /between 1 and 2000/);
      await refused(imp(ctx, 'owner', s.la, 'scores', [{ name: 'X' }]), /Choose what to import/);
      await refused(imp(ctx, 'owner', s.la, 'players', [{ name: 'X' }], { source: 'xlsx' }), /CSV or PDF/);
      const rb = await begin(ctx, 'outsider', s.lb);
      await refused(imp(ctx, 'owner', s.la, 'players', [{ name: 'X' }], { doc: rb.id }), /not found in this league/);
    });
  });

  test('teams import', async () => {
    await inTx(db, async ctx => {
      const r = await imp(ctx, 'owner', s.la, 'teams', [{ name: 'Test Team Red' }, { name: 'Purple Pockets' }, { name: '@cmd' }]);
      assert.deepEqual([r.imported.length, r.skipped.length, r.rejected.length], [1, 1, 1]);
      assert.equal(await count(ctx, "select count(*)::int n from public.teams where name = 'Purple Pockets' and league_id = $1", [s.la]), 1);
    });
  });

  test('fixtures become a DRAFT competition: nothing is published until the organiser publishes it', async () => {
    await inTx(db, async ctx => {
      const fixturesBefore = await count(ctx, 'select count(*)::int n from public.challenges where league_id = $1', [s.la]);
      const day = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
      const existingDay = (await ctx.priv(d => d.query("select match_date::date::text d from public.challenges where legacy_id = 'seed:A:challenge:a-vs-b-race5'"))).rows[0].d;
      const rows = [
        { home: 'Test Player A', away: 'Test Player 01', date: `${day}T18:00:00Z`, race_to: '7', table: '2' },
        { home: 'test player b', away: 'Test Organiser', date: `${day}T19:00:00Z`, race_to: '7' },
        { home: 'Test Player A', away: 'Test Player 01', date: `${day}T18:00:00Z` },      // duplicate in file
        { home: 'Test Player A', away: 'Test Player B', date: `${existingDay}T20:00:00Z` }, // already scheduled that day
        { home: 'Test Player A', away: 'Nobody Here', date: `${day}T18:00:00Z` },          // unknown
        { home: 'Test Player A', away: 'Test Player A' },                                  // self
        { home: 'Test Player 02', away: 'Test Player 03', date: 'next tuesday' },          // bad date
        { home: 'Test Player 02', away: 'Test Player 03', date: '1999-01-01' }             // out of range
      ];
      const r = await imp(ctx, 'owner', s.la, 'fixtures', rows, { name: 'Spring Cup (imported)' });
      assert.equal(r.imported.length, 2);
      assert.deepEqual(r.skipped.map(x => x.reason), ['Listed twice in this file.', 'Already scheduled on that day.']);
      assert.equal(r.rejected.length, 4);
      assert.equal(await count(ctx, 'select count(*)::int n from public.challenges where league_id = $1', [s.la]), fixturesBefore, 'no fixture created yet');
      const comp = (await ctx.priv(d => d.query('select name, format, status, settings, version from public.competitions where id = $1', [r.competition_id]))).rows[0];
      assert.deepEqual([comp.name, comp.format, comp.status, comp.settings.raceTo], ['Spring Cup (imported)', 'imported', 'draft', 7]);
      // Publishing (0017) creates them, once.
      await one(ctx, 'owner', 'select public.competition_publish($1, $2) r', [r.competition_id, comp.version]);
      assert.equal(await count(ctx, 'select count(*)::int n from public.challenges where league_id = $1', [s.la]), fixturesBefore + 2);
      // Nothing importable: no empty draft is left behind.
      const none = await imp(ctx, 'owner', s.la, 'fixtures', [{ home: 'Nobody', away: 'Else' }]);
      assert.equal(none.competition_id, null);
    });
  });

  test('historical results stay UNVERIFIED: no fixture, result or standing changes', async () => {
    await inTx(db, async ctx => {
      const ch = (await ctx.priv(d => d.query("select id, status, score_a, score_b, match_date::date::text d from public.challenges where legacy_id = 'seed:A:challenge:a-vs-b-race5'"))).rows[0];
      const playersBefore = (await ctx.priv(d => d.query('select id, played, wins from public.players where league_id = $1 order by id', [s.la]))).rows;
      const r = await imp(ctx, 'owner', s.la, 'results', [
        { home: 'Test Player A', away: 'Test Player B', date: ch.d, home_score: '5', away_score: '3' },
        { home: 'Test Player 01', away: 'Test Player 02', date: '2026-01-10', home_score: 'five', away_score: '1' },
        { home: 'Test Team Red', away: 'Test Team Blue', type: 'team', home_score: 4, away_score: 2 }
      ]);
      assert.equal(r.imported.length, 2);
      assert.equal(r.imported[0].unverified, true);
      assert.equal(r.imported[0].matched_fixture, true);
      assert.equal(r.rejected.length, 1);
      const after = (await ctx.priv(d => d.query('select status, score_a, score_b from public.challenges where id = $1', [ch.id]))).rows[0];
      assert.deepEqual(after, { status: ch.status, score_a: ch.score_a, score_b: ch.score_b }, 'fixture unchanged');
      assert.equal(await count(ctx, 'select count(*)::int n from public.match_result_submissions'), 0, 'no result versions created');
      assert.deepEqual((await ctx.priv(d => d.query('select id, played, wins from public.players where league_id = $1 order by id', [s.la]))).rows, playersBefore);
      const rows = (await as(ctx, 'organiser', 'select status, challenge_id, home_score from public.league_import_results order by created_at')).rows;
      assert.deepEqual(rows.map(x => x.status), ['unverified', 'unverified']);
      assert.equal(rows[0].challenge_id, ch.id);
      assert.equal((await as(ctx, 'player.a', 'select id from public.league_import_results')).rows.length, 0, 'organisers only');
      await refused(ctx.priv(d => d.query("update public.league_import_results set status = 'unverified'")), /append-only/);
    });
  });

  test('import history: organisers only, append-only, no account ids', async () => {
    await inTx(db, async ctx => {
      await imp(ctx, 'owner', s.la, 'teams', [{ name: 'History FC' }]);
      const h = (await as(ctx, 'organiser', 'select kind, source, summary from public.league_imports')).rows;
      assert.equal(h.length, 1);
      assert.equal(h[0].summary.imported[0].name, 'History FC');
      assert.equal((await as(ctx, 'player.a', 'select id from public.league_imports')).rows.length, 0);
      assert.equal((await as(ctx, 'outsider', 'select id from public.league_imports')).rows.length, 0);
      await refused(as(ctx, 'organiser', 'select created_by from public.league_imports'), /permission denied/);
      await refused(ctx.priv(d => d.query('delete from public.league_imports')), /append-only/);
      await refused(as(ctx, 'owner', "insert into public.league_imports (league_id, kind, source, rows_hash, summary) values ($1, 'teams', 'csv', 'x', '{}')", [s.la]), /permission denied/);
    });
  });
});

describe('0018 migration', () => {
  // Approved order: 0017 → 0019 → 0018.
  const BEFORE = [...HARDENING, ...RESULTS, MIGRATION_0010, MIGRATION_0011, MIGRATION_0012, MIGRATION_0013, MIGRATION_0014, MIGRATION_0015, MIGRATION_0016, MIGRATION_0017, MIGRATION_0019];

  test('changes no existing privilege; rollback restores exactly and refuses once imports exist', async () => {
    const d = await buildDb({ migrations: BEFORE });
    const snap = await privilegeSnapshot(d);
    await d.exec(MIGRATION_0018);
    const after = await privilegeSnapshot(d);
    assert.deepEqual(snap.filter(x => !after.includes(x)), []);
    assert.match(await expectAbort(d, MIGRATION_0018), /already exists/);
    await d.exec(DOWN_0018);
    assert.deepEqual(await privilegeSnapshot(d), snap);
    assert.equal((await d.query("select count(*)::int n from pg_policies where schemaname = 'storage' and policyname like 'RackStats documents:%'")).rows[0].n, 0);
    await d.query("delete from storage.buckets where id = 'league-documents'");
    await d.exec(MIGRATION_0018);
    const s = await seedIds(d);
    await d.query("insert into public.league_imports (league_id, kind, source, rows_hash, summary) values ($1, 'teams', 'csv', 'h', '{}')", [s.la]);
    assert.match(await expectAbort(d, DOWN_0018), /documents or import history exist/);
  });

  test('aborts without 0017', async () => {
    const d = await buildDb({ migrations: [...HARDENING, ...RESULTS] });
    assert.match(await expectAbort(d, MIGRATION_0018), /0017/);
  });
});
