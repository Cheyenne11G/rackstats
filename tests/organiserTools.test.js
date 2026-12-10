// Organiser tools in the browser: document upload/open/remove helpers
// (src/documents.js), competition API helpers (src/competitionApi.js) and
// source guards for the generator and import screens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { uploadDocument, documentUrl, removeDocument, applyImport, IMPORTS_UNAVAILABLE, SIGNED_DOC_SECONDS } from '../src/documents.js';
import { draftFromRows, saveDraft, publishCompetition, GENERATOR_UNAVAILABLE } from '../src/competitionApi.js';
import { generate, validateDraft } from '../src/competitions.js';
import { sidebarGroups } from '../src/myGame.js';

const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const OBJ = '11111111-1111-4111-8111-111111111111';
function fakeClient(rpc = {}, storage = {}) {
  const calls = [];
  return {
    calls,
    rpc: async (name, args) => { calls.push(['rpc', name, args]); const r = rpc[name]; return typeof r === 'function' ? r(args) : (r ?? { data: null, error: null }); },
    storage: { from: bucket => ({
      upload: async (name, blob, opts) => { calls.push(['upload', bucket, name, opts, blob.size]); return storage.upload ?? { error: null }; },
      remove: async names => { calls.push(['remove', bucket, names]); return storage.remove ?? { error: null }; },
      createSignedUrl: async (name, seconds) => { calls.push(['sign', bucket, name, seconds]); return storage.sign ?? { data: { signedUrl: `https://signed/${name}` }, error: null }; }
    }) }
  };
}

test('document upload: fingerprint, reserved name, declared type, never overwrite, then commit', async () => {
  const c = fakeClient({ begin_document_upload: { data: { id: 'doc1', object_name: OBJ } } });
  const bytes = new TextEncoder().encode('Name\nAnn\n');
  const r = await uploadDocument(c, { leagueId: 'L', bytes, filename: 'players.csv', kind: 'players', source: 'csv' });
  assert.deepEqual(r, { ok: true, id: 'doc1', objectName: OBJ });
  const begin = c.calls[0][2];
  assert.equal(begin.p_size, bytes.length);
  assert.match(begin.p_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(c.calls[1].slice(0, 4), ['upload', 'league-documents', OBJ, { contentType: 'text/csv', upsert: false }]);
  assert.deepEqual(c.calls[2], ['rpc', 'commit_document_upload', { p_document_id: 'doc1' }]);
});

test('document upload failures leave nothing half-done', async () => {
  const upFail = fakeClient({ begin_document_upload: { data: { id: 'doc1', object_name: OBJ } } }, { upload: { error: { message: 'x' } } });
  assert.equal((await uploadDocument(upFail, { leagueId: 'L', bytes: new Uint8Array([37, 80, 68, 70]), filename: 'a.pdf', kind: 'rules', source: 'pdf' })).ok, false);
  assert.deepEqual(upFail.calls.at(-1), ['rpc', 'remove_document', { p_document_id: 'doc1' }]);
  const commitFail = fakeClient({ begin_document_upload: { data: { id: 'doc1', object_name: OBJ } }, commit_document_upload: { error: { message: 'The uploaded file type does not match.' } }, remove_document: { data: OBJ } });
  const r = await uploadDocument(commitFail, { leagueId: 'L', bytes: new Uint8Array([1]), filename: 'a.pdf', kind: 'rules', source: 'pdf' });
  assert.deepEqual(r, { ok: false, error: 'The uploaded file type does not match.' });
  assert.deepEqual(commitFail.calls.slice(-2), [['rpc', 'remove_document', { p_document_id: 'doc1' }], ['remove', 'league-documents', [OBJ]]]);
  const missing = fakeClient({ begin_document_upload: { error: { code: 'PGRST202' } } });
  assert.deepEqual(await uploadDocument(missing, { leagueId: 'L', bytes: new Uint8Array([1]), filename: 'a.csv', kind: 'players', source: 'csv' }), { ok: false, error: IMPORTS_UNAVAILABLE });
});

test('documents open through short-lived signed URLs; removal deletes the file', async () => {
  const c = fakeClient({ remove_document: { data: OBJ } });
  assert.deepEqual(await documentUrl(c, OBJ), { ok: true, url: `https://signed/${OBJ}` });
  assert.equal(SIGNED_DOC_SECONDS, 60);
  assert.deepEqual(c.calls[0], ['sign', 'league-documents', OBJ, 60]);
  assert.deepEqual(await removeDocument(c, 'doc1'), { ok: true });
  assert.deepEqual(c.calls.at(-1), ['remove', 'league-documents', [OBJ]]);
  const denied = fakeClient({}, { sign: { data: null, error: { message: 'not found' } } });
  assert.deepEqual(await documentUrl(denied, OBJ), { ok: false, error: 'You cannot open this document.' });
  const imp = fakeClient({ import_apply: { error: { message: 'Only the league\'s owner or organisers can do this.' } } });
  assert.match((await applyImport(imp, { leagueId: 'L', kind: 'players', source: 'csv', documentId: null, rows: [] })).error, /owner or organisers/);
});

test('a saved draft converts back to the same draft (for edits before publishing)', () => {
  const d = generate('group_knockout', ['a', 'b', 'c', 'd', 'e', 'f'], { groupCount: 2, qualifiersPerGroup: 2, thirdPlace: true });
  // Simulate what the database stores: entries and matches with ids.
  const entries = d.entries.map((e, i) => ({ id: `E${i}`, player_id: e.participantId, team_id: null, seed: e.seedNo ?? e.seed, group_no: e.groupNo }));
  const eid = new Map(entries.map(e => [e.player_id, e.id]));
  const rows = d.matches.map(m => ({
    id: m.key, stage: m.stage, group_no: m.groupNo, round_no: m.roundNo, slot_no: m.slotNo, leg: m.leg, is_bye: m.bye, scheduled_at: null, table_number: null,
    home_entry_id: m.home?.entry ? eid.get(m.home.entry) : null, away_entry_id: m.away?.entry ? eid.get(m.away.entry) : null,
    home_source: m.home?.entry ? null : m.home, away_source: m.away?.entry ? null : m.away
  }));
  const back = draftFromRows(entries, rows);
  assert.deepEqual(validateDraft('group_knockout', back), []);
  assert.deepEqual(back.matches.map(m => [m.home, m.away]), d.matches.map(m => [m.home, m.away]));
});

test('competition API passes the version for safe saves and reports missing server features clearly', async () => {
  const c = fakeClient({ competition_save_draft: { data: { id: 'c1', version: 3 } }, competition_publish: { data: { fixtures_created: 6 } } });
  assert.deepEqual(await saveDraft(c, { leagueId: 'L', id: 'c1', version: 2, name: 'Cup', format: 'round_robin', participantType: 'player', settings: {}, draft: { entries: [], matches: [] } }), { ok: true, id: 'c1', version: 3 });
  assert.equal(c.calls[0][2].p_expected_version, 2);
  assert.deepEqual(await publishCompetition(c, 'c1', 3), { ok: true, fixturesCreated: 6 });
  const missing = fakeClient({ competition_publish: { error: { code: 'PGRST202' } } });
  assert.equal((await publishCompetition(missing, 'c1', 3)).error, GENERATOR_UNAVAILABLE);
});

test('source guards: no direct writes, private files only, PDF content never executed', () => {
  const gen = src('FixtureGenerator.jsx');
  const imp = src('ImportCenter.jsx');
  for (const [name, code] of [['FixtureGenerator', gen], ['ImportCenter', imp], ['competitionApi', src('competitionApi.js')], ['documents', src('documents.js')]]) {
    assert.doesNotMatch(code, /\.(insert|update|upsert|delete)\(/, `${name} never writes tables directly`);
    assert.doesNotMatch(code, /getPublicUrl|upsert: true/, `${name} keeps files private and never overwrites`);
    assert.doesNotMatch(code, /dangerouslySetInnerHTML|eval\(|new Function/, `${name} never runs or injects file content`);
  }
  const pdf = src('pdfImport.js');
  assert.match(pdf, /isEvalSupported: false/);
  assert.match(pdf, /enableXfa: false/);
  assert.match(pdf, /disableFontFace: true/);
  assert.doesNotMatch(src('pdfLoader.js'), /https?:\/\//, 'pdf.js and its worker come from the app build, not a CDN');
  assert.match(gen, /Random draw/);
  assert.match(gen, /crypto\.getRandomValues/, 'random draws use a secure source');
  // The organiser tools are only reachable for owners and organisers of the active league.
  const app = src('RackStats.jsx');
  assert.match(app, /page === 'generator' && \(currentRole === 'owner' \|\| currentRole === 'organiser'\)/);
  assert.match(app, /page === 'imports' && \(currentRole === 'owner' \|\| currentRole === 'organiser'\)/);
  assert.deepEqual(sidebarGroups({ hasPlayerProfile: true, organisesLeague: true, activeLeagueRole: 'player', hasLeagues: true }).find(g => g.id === 'organiser').items, ['hub']);
});
