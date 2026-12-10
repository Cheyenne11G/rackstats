// My Game / Organiser Hub browser helpers (src/myGame.js), profile picture
// helpers (src/avatars.js) and source guards for their use in the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  loadMyGame, loadHubSummary, addMeAsPlayer, playerNameError, mapMyFixture, splitFixtures, personalTotals,
  recentForm, trends, sidebarGroups, organisesAnyLeague, fixturesFor, MY_GAME_UNAVAILABLE, HUB_UNAVAILABLE
} from '../src/myGame.js';
import {
  storedAvatarName, sourceFileError, uploadBlobError, coverCrop, uploadAvatar, removeAvatar, loadMyAvatar,
  createAvatarUrlCache, cleanupAvatars, MAX_UPLOAD_BYTES, AVATAR_UNAVAILABLE
} from '../src/avatars.js';

const src = f => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
const UUID1 = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';

// A fake Supabase client that records calls.
function fakeClient(responses = {}, storage = {}) {
  const calls = [];
  return {
    calls,
    rpc: async (name, args) => { calls.push(['rpc', name, args]); const r = responses[name]; return typeof r === 'function' ? r(args) : (r ?? { data: null, error: null }); },
    storage: {
      from: bucket => ({
        upload: async (name, blob, opts) => { calls.push(['upload', bucket, name, opts]); return storage.upload ?? { data: { path: name }, error: null }; },
        remove: async names => { calls.push(['remove', bucket, names]); return storage.remove ?? { data: [], error: null }; },
        createSignedUrls: async (names, seconds) => {
          calls.push(['sign', bucket, names, seconds]);
          return storage.sign ? storage.sign(names) : { data: names.map(n => ({ path: n, signedUrl: `https://signed/${n}`, error: null })), error: null };
        }
      })
    }
  };
}
const row = (o = {}) => ({ type: 'challenge', id: 'f', league_id: 'L1', league_name: 'League', date: '2026-11-01T18:00:00Z', status: 'Finished',
  my_player_id: 'p', side: 'a', my_score: 5, opponent_score: 3, opponent_name: 'Opp', race_to: 5, venue_name: 'V', table: '1', ...o });

test('loadMyGame calls only the account-scoped functions and maps the rows', async () => {
  const c = fakeClient({
    my_player_profiles: { data: [{ player_id: 'p', league_id: 'L1', league_name: 'A', member_role: 'player', name: 'Me', played: 3, wins: 2, losses: 1, frames_won: 10, frames_lost: 6, form: ['W', 'L', 'x'], avatar: '', archived: false }], error: null },
    my_fixtures: { data: [row()], error: null }
  });
  const r = await loadMyGame(c);
  assert.equal(r.status, 'ready');
  assert.deepEqual(c.calls.map(x => x[1]), ['my_player_profiles', 'my_fixtures']);
  assert.deepEqual(r.profiles[0].form, ['W', 'L']);
  assert.equal(r.fixtures[0].outcome, 'W');
  // Missing function (server without 0015) vs other errors.
  const missing = await loadMyGame(fakeClient({ my_player_profiles: { data: null, error: { code: 'PGRST202', message: 'x' } }, my_fixtures: { data: [] } }));
  assert.deepEqual(missing, { status: 'unavailable', error: MY_GAME_UNAVAILABLE });
  const broken = await loadMyGame(fakeClient({ my_player_profiles: { data: [] }, my_fixtures: { data: null, error: { code: 'XX', message: 'boom' } } }));
  assert.deepEqual(broken, { status: 'error', error: 'boom' });
  assert.deepEqual(await loadHubSummary(fakeClient({ organiser_hub_summary: { data: null, error: { code: '42883' } } })), { status: 'unavailable', error: HUB_UNAVAILABLE });
});

test('fixtures: outcome from the caller\'s side, upcoming soonest first, results newest first', () => {
  const f = [
    mapMyFixture(row({ id: 'r1', date: '2026-10-01T18:00:00Z', my_score: 2, opponent_score: 5 })),
    mapMyFixture(row({ id: 'r2', date: '2026-11-01T18:00:00Z' })),
    mapMyFixture(row({ id: 'u1', status: 'Upcoming', date: '2026-12-20T18:00:00Z', my_score: 0, opponent_score: 0 })),
    mapMyFixture(row({ id: 'u2', status: 'scheduled', date: '2026-12-12T18:00:00Z', my_score: null, opponent_score: null, type: 'team' })),
    mapMyFixture(row({ id: 'u3', status: 'In Progress', date: null }))
  ];
  assert.deepEqual(f.map(x => x.outcome), ['L', 'W', null, null, null]);
  const { upcoming, results } = splitFixtures(f);
  assert.deepEqual(upcoming.map(x => x.id), ['u2', 'u1', 'u3']);
  assert.deepEqual(results.map(x => x.id), ['r2', 'r1']);
  assert.deepEqual(recentForm(f), ['W', 'L']);
  assert.deepEqual(fixturesFor(f, 'L2'), []);
  assert.equal(mapMyFixture(row({ my_score: 4, opponent_score: 4 })).outcome, 'D');
});

test('basic statistics add up the selected profiles', () => {
  const t = personalTotals([{ played: 3, wins: 2, losses: 1, framesWon: 10, framesLost: 6 }, { played: 1, wins: 0, losses: 1, framesWon: 2, framesLost: 5 }]);
  assert.deepEqual(t, { played: 4, wins: 2, losses: 2, framesWon: 12, framesLost: 11, winRate: 50, frameDiff: 1 });
  assert.deepEqual(personalTotals([]), { played: 0, wins: 0, losses: 0, framesWon: 0, framesLost: 0, winRate: 0, frameDiff: 0 });
});

test('trends: monthly win rate, streaks and change over the last 10', () => {
  const fx = [];
  // 12 results, oldest first: Sep L L, Oct W W W L, Nov W W W W W L
  const outcomes = [['2026-09-03', 'L'], ['2026-09-10', 'L'], ['2026-10-01', 'W'], ['2026-10-08', 'W'], ['2026-10-15', 'W'], ['2026-10-22', 'L'],
    ['2026-11-01', 'W'], ['2026-11-05', 'W'], ['2026-11-09', 'W'], ['2026-11-13', 'W'], ['2026-11-17', 'W'], ['2026-11-21', 'L']];
  outcomes.forEach(([d, o], i) => fx.push(mapMyFixture(row({ id: `t${i}`, date: `${d}T18:00:00Z`, my_score: o === 'W' ? 5 : 2, opponent_score: o === 'W' ? 2 : 5 }))));
  const t = trends(fx);
  assert.deepEqual(t.months.map(m => [m.month, m.played, m.wins, m.winRate]), [['2026-09', 2, 0, 0], ['2026-10', 4, 3, 75], ['2026-11', 6, 5, 83]]);
  assert.equal(t.longestWinStreak, 5);
  assert.deepEqual(t.currentStreak, { kind: 'L', length: 1 });
  assert.equal(t.last10WinRate, 80);
  assert.equal(t.previous10WinRate, 0);
  assert.equal(t.change, 80);
  assert.deepEqual(trends([]).months, []);
});

test('sidebar groups: each role sees only its own experience; dual-role sees both', () => {
  const ids = o => sidebarGroups(o).map(g => g.id);
  assert.deepEqual(ids({ hasPlayerProfile: true, organisesLeague: false, activeLeagueRole: 'player', hasLeagues: true }), ['my-game', 'league', 'account']);
  assert.deepEqual(ids({ hasPlayerProfile: false, organisesLeague: true, activeLeagueRole: 'owner', hasLeagues: true }), ['league', 'organiser', 'account']);
  assert.deepEqual(ids({ hasPlayerProfile: true, organisesLeague: true, activeLeagueRole: 'organiser', hasLeagues: true }), ['my-game', 'league', 'organiser', 'account']);
  assert.deepEqual(ids({ hasPlayerProfile: false, organisesLeague: false, activeLeagueRole: null, hasLeagues: false }), ['account']);
  // "Manage league" only while the active league is one the account runs.
  const org = (role) => sidebarGroups({ hasPlayerProfile: true, organisesLeague: true, activeLeagueRole: role, hasLeagues: true }).find(g => g.id === 'organiser').items;
  assert.deepEqual(org('owner'), ['hub', 'generator', 'imports', 'admin']);
  assert.deepEqual(org('player'), ['hub']);
  assert.equal(organisesAnyLeague([{ role: 'player' }]), false);
  assert.equal(organisesAnyLeague([{ role: 'player' }, { role: 'organiser' }]), true);
});

test('add me as a player: name rules and duplicate warning are passed through', async () => {
  assert.equal(playerNameError('  '), 'Enter your player name (1 to 80 characters).');
  assert.equal(playerNameError('x'.repeat(81)), 'Enter your player name (1 to 80 characters).');
  assert.equal(playerNameError('Sam'), '');
  const dup = await addMeAsPlayer(fakeClient({ add_me_as_player: { data: null, error: { message: 'A player named "Sam" already exists', hint: 'possible_duplicate' } } }), { leagueId: 'L', name: 'Sam' });
  assert.deepEqual(dup, { ok: false, possibleDuplicate: true, error: 'A player named "Sam" already exists' });
  const c = fakeClient({ add_me_as_player: { data: 'new-id', error: null } });
  assert.deepEqual(await addMeAsPlayer(c, { leagueId: 'L', name: 'Sam', allowSimilar: true }), { ok: true, playerId: 'new-id' });
  assert.deepEqual(c.calls[0], ['rpc', 'add_me_as_player', { p_league_id: 'L', p_name: 'Sam', p_allow_similar: true }]);
});

test('picture values and files: only our own stored names; JPEG/PNG/WebP; 2 MB upload limit', () => {
  assert.equal(storedAvatarName(`storage:avatars/${UUID1}`), UUID1);
  for (const bad of ['', null, 'data:image/png;base64,AAA', 'https://evil.example/x.png', `storage:avatars/${UUID1}/../x`, 'storage:avatars/abc', `storage:other/${UUID1}`]) {
    assert.equal(storedAvatarName(bad), null, String(bad));
  }
  assert.equal(sourceFileError({ type: 'image/gif', size: 10 }), 'Choose a JPEG, PNG or WebP picture.');
  assert.equal(sourceFileError({ type: 'image/svg+xml', size: 10 }), 'Choose a JPEG, PNG or WebP picture.');
  assert.equal(sourceFileError({ type: 'image/jpeg', size: 16 * 1024 * 1024 }), 'That picture is too large. Choose one under 15 MB.');
  assert.equal(sourceFileError({ type: 'image/png', size: 5 * 1024 * 1024 }), '', 'large photos are resized before upload');
  assert.equal(uploadBlobError({ type: 'image/webp', size: MAX_UPLOAD_BYTES }), '');
  assert.equal(uploadBlobError({ type: 'image/webp', size: MAX_UPLOAD_BYTES + 1 }), 'The picture must be 2 MB or smaller.');
  assert.deepEqual(coverCrop(1200, 800), { sx: 200, sy: 0, side: 800, size: 512 });
  assert.deepEqual(coverCrop(300, 400), { sx: 0, sy: 50, side: 300, size: 300 }, 'never upscaled');
});

test('upload: reserve, upload to the reserved name (no overwrite), commit, then delete the retired picture', async () => {
  const c = fakeClient({
    begin_avatar_upload: { data: UUID2, error: null },
    commit_avatar_upload: { data: { avatar: `storage:avatars/${UUID2}`, delete: [UUID1] }, error: null }
  });
  const r = await uploadAvatar(c, { type: 'image/webp', size: 40000 });
  assert.deepEqual(r, { ok: true, avatar: `storage:avatars/${UUID2}` });
  assert.deepEqual(c.calls.map(x => x.slice(0, 3)), [
    ['rpc', 'begin_avatar_upload', undefined], ['upload', 'avatars', UUID2], ['rpc', 'commit_avatar_upload', undefined],
    ['remove', 'avatars', [UUID1]], ['rpc', 'forget_avatar_names', { p_names: [UUID1] }]
  ]);
  assert.deepEqual(c.calls[1][3], { contentType: 'image/webp', upsert: false, cacheControl: '3600' });
  // Too large: nothing is called.
  const big = fakeClient();
  assert.equal((await uploadAvatar(big, { type: 'image/webp', size: MAX_UPLOAD_BYTES + 1 })).ok, false);
  assert.deepEqual(big.calls, []);
  // Commit refused: the uploaded file is cleaned up and the message shown.
  const refused = fakeClient({ begin_avatar_upload: { data: UUID2 }, commit_avatar_upload: { data: null, error: { message: 'The picture must be 2 MB or smaller.' } } });
  assert.deepEqual(await uploadAvatar(refused, { type: 'image/png', size: 1000 }), { ok: false, error: 'The picture must be 2 MB or smaller.' });
  assert.deepEqual(refused.calls.find(x => x[0] === 'remove'), ['remove', 'avatars', [UUID2]]);
  // Server without 0016.
  const missing = fakeClient({ begin_avatar_upload: { data: null, error: { code: 'PGRST202' } } });
  assert.deepEqual(await uploadAvatar(missing, { type: 'image/png', size: 1000 }), { ok: false, error: AVATAR_UNAVAILABLE });
  assert.deepEqual(await loadMyAvatar(fakeClient({ my_avatar: { data: null, error: { code: 'PGRST202' } } })), { status: 'unavailable', error: AVATAR_UNAVAILABLE });
});

test('remove and cleanup touch only valid object names', async () => {
  const c = fakeClient({ clear_my_avatar: { data: { avatar: null, delete: [UUID1, '../etc', 'x'] }, error: null } });
  assert.deepEqual(await removeAvatar(c), { ok: true });
  assert.deepEqual(c.calls.filter(x => x[0] === 'remove'), [['remove', 'avatars', [UUID1]]]);
  const none = fakeClient();
  await cleanupAvatars(none, []);
  assert.deepEqual(none.calls, []);
});

test('signed URLs are cached, requested once, and refused names get none', async () => {
  let t = 0;
  const c = fakeClient({}, { sign: names => ({ data: names.map(n => (n === UUID2 ? { path: n, signedUrl: null, error: 'Object not found' } : { path: n, signedUrl: `https://signed/${n}`, error: null })), error: null }) });
  const cache = createAvatarUrlCache(c, { now: () => t, seconds: 3600 });
  assert.equal(await cache.resolve([UUID1, UUID2, UUID1, 'not-a-name']), true);
  assert.deepEqual(c.calls, [['sign', 'avatars', [UUID1, UUID2], 3600]]);
  assert.equal(cache.get(UUID1), `https://signed/${UUID1}`);
  assert.equal(cache.get(UUID2), null);
  await cache.resolve([UUID1]);
  assert.equal(c.calls.length, 1, 'cached');
  t = 3600 * 1000;  // expired
  assert.equal(cache.get(UUID1), null);
  await cache.resolve([UUID1]);
  assert.equal(c.calls.length, 2);
});

test('source guards: no local-only photo upload; pictures only via the private bucket; My Game uses scoped data', () => {
  const app = src('RackStats.jsx');
  assert.doesNotMatch(app, /readAsDataURL/, 'the old upload only changed local state and was offered on every profile');
  assert.doesNotMatch(app, /update\('players',[^)]*avatar/);
  assert.match(app, /function PlayerAvatar\(\{p,size='md'\}\)\{const stored=storedAvatarName\(p\?\.avatar\)/);
  assert.match(app, /sidebarGroups\(\{hasPlayerProfile:myGame\.profiles\.length>0,organisesLeague:organisesAnyLeague\(data\.leagues\)/);
  const page = src('MyGamePage.jsx');
  assert.doesNotMatch(page, /\.from\(/, 'My Game never queries tables directly');
  assert.doesNotMatch(page, /data\.(players|teams|matches|challenges)/, 'My Game never uses league-wide lists');
  assert.match(page, /const premium = billing\?\.status\?\.entitlements\?\.player_premium === true;/);
  assert.doesNotMatch(page, /organiser_plan/, 'My Game depends on Player Premium only');
  const hubPage = src('OrganiserHub.jsx');
  assert.doesNotMatch(hubPage, /player_premium/, 'the Hub depends on the organiser plan only');
  assert.doesNotMatch(hubPage, /\.from\(/);
  const avatars = src('avatars.js');
  assert.doesNotMatch(avatars, /getPublicUrl|upsert: true/, 'private bucket, never overwritten');
});
