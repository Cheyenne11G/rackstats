// Unit tests for the fixture helpers in src/fixtures.js (no database).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXTURE_STATUSES, toUiStatus, toDateTimeLocal, mapMatchRow, mapChallengeRow, buildFixtureWrite, fixtureSelectOptions,
  fixtureVenueOptions, isServerId, UNSAVED_VENUE_ERROR
} from '../src/fixtures.js';

const L = '11111111-1111-4111-8111-111111111111';
const T1 = '22222222-2222-4222-8222-222222222221';
const T2 = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333331';
const P2 = '33333333-3333-4333-8333-333333333332';
const V1 = '44444444-4444-4444-8444-444444444441';
const teams = [{ id: T1, name: 'Red' }, { id: T2, name: 'Blue' }];
const players = [{ id: P1, name: 'A' }, { id: P2, name: 'B' }];
const venues = [{ id: V1, name: 'Hall' }];
const ctx = { leagueId: L, teams, players, venues };

const teamForm = (over = {}) => ({ date: '2026-12-05T19:30', homeId: T1, awayId: T2, raceTo: '5', gamesCount: '9',
  venueId: V1, table: '2', queue: '1', status: 'Upcoming', homeScore: '0', awayScore: '0', ...over });
const oneForm = (over = {}) => ({ date: '2026-12-05T19:30', playerAId: P1, playerBId: P2, raceTo: '7',
  venueId: V1, table: '3', queue: '2', status: 'Upcoming', scoreA: '0', scoreB: '0', ...over });

describe('status and dates', () => {
  test('database statuses map to the three UI labels', () => {
    for (const [db, ui] of [['scheduled', 'Upcoming'], ['Upcoming', 'Upcoming'], [null, 'Upcoming'],
      ['In Progress', 'In Progress'], ['in_progress', 'In Progress'], ['live', 'In Progress'],
      ['Finished', 'Finished'], ['completed', 'Finished']]) assert.equal(toUiStatus(db), ui, String(db));
  });
  test('the app may only write Upcoming and In Progress', () => {
    assert.deepEqual(FIXTURE_STATUSES, ['Upcoming', 'In Progress']);
  });
  test('toDateTimeLocal round-trips to the same instant; invalid or missing gives blank', () => {
    const iso = '2026-12-05T17:30:00.000Z';
    assert.equal(new Date(toDateTimeLocal(iso)).toISOString(), iso);
    assert.match(toDateTimeLocal(iso), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(toDateTimeLocal(null), '');
    assert.equal(toDateTimeLocal('not a date'), '');
  });
});

describe('row mapping', () => {
  test('race_to and games_count NULL stay "not set" (never a default of 5)', () => {
    assert.equal(mapChallengeRow({ id: 'c', race_to: null }).raceTo, null);
    assert.equal(mapChallengeRow({ id: 'c', race_to: 0 }).raceTo, null);
    assert.equal(mapChallengeRow({ id: 'c', race_to: 7 }).raceTo, 7);
    const m = mapMatchRow({ id: 'm', race_to: null, games_count: null });
    assert.equal(m.raceTo, null);
    assert.equal(m.gamesCount, null);
    const m2 = mapMatchRow({ id: 'm', race_to: 3, games_count: 9 });
    assert.equal(m2.raceTo, 3);
    assert.equal(m2.gamesCount, 9);
  });
  test('legacy team-name rows still resolve team ids', () => {
    const m = mapMatchRow({ id: 'm', home_team: 'Red', away_team: 'Blue' }, teams);
    assert.equal(m.homeId, T1);
    assert.equal(m.awayId, T2);
  });
});

describe('new fixtures', () => {
  test('team fixture: every column, including the NOT NULL team names', () => {
    const w = buildFixtureWrite({ ...ctx, isChallenge: false, form: teamForm() });
    assert.equal(w.table, 'matches');
    assert.deepEqual(w.values, {
      league_id: L, match_date: new Date('2026-12-05T19:30').toISOString(), venue_id: V1, table_number: '2',
      queue: 1, status: 'Upcoming', race_to: 5, home_team_id: T1, away_team_id: T2, games_count: 9,
      home_score: 0, away_score: 0, home_team: 'Red', away_team: 'Blue'
    });
  });
  test('1v1 fixture: every column; blank race to is NULL', () => {
    const w = buildFixtureWrite({ ...ctx, isChallenge: true, form: oneForm({ raceTo: '' }) });
    assert.equal(w.table, 'challenges');
    assert.deepEqual(w.values, {
      league_id: L, match_date: new Date('2026-12-05T19:30').toISOString(), venue_id: V1, table_number: '3',
      queue: 2, status: 'Upcoming', race_to: null, player_a_id: P1, player_b_id: P2, score_a: 0, score_b: 0
    });
  });
  test('blank venue, table and queue are NULL', () => {
    const w = buildFixtureWrite({ ...ctx, isChallenge: true, form: oneForm({ venueId: '', table: '', queue: '' }) });
    assert.equal(w.values.venue_id, null);
    assert.equal(w.values.table_number, null);
    assert.equal(w.values.queue, null);
  });
  test('invalid input is refused before anything is sent', () => {
    const cases = [
      [false, teamForm({ awayId: T1 }), /two different teams/],
      [false, teamForm({ homeId: 'x' }), /two teams in this league/],
      [true, oneForm({ playerBId: P1 }), /two different players/],
      [true, oneForm({ playerAId: 'x' }), /two players in this league/],
      [true, oneForm({ raceTo: '0' }), /Race to must be a whole number of at least 1/],
      [true, oneForm({ raceTo: '2.5' }), /Race to/],
      [false, teamForm({ gamesCount: '-1' }), /Games count/],
      [true, oneForm({ table: '0' }), /Table number/],
      [true, oneForm({ queue: 'abc' }), /Queue position/],
      [true, oneForm({ scoreA: '-1' }), /Player A score/],
      [false, teamForm({ awayScore: '1.5' }), /Away score/],
      [true, oneForm({ date: '' }), /valid date/],
      [true, oneForm({ venueId: 'other' }), /venue in this league/],
      [true, oneForm({ status: 'Finished' }), /only when its result is approved/],
      [false, teamForm({ status: 'Cancelled' }), /only when its result is approved/]
    ];
    for (const [isChallenge, form, re] of cases) {
      const w = buildFixtureWrite({ ...ctx, isChallenge, form });
      assert.match(w.error || '', re, JSON.stringify(form));
      assert.equal(w.values, undefined);
    }
  });
});

describe('edits send only changed columns', () => {
  const current = mapMatchRow({ id: 'm', league_id: L, match_date: '2026-12-05T19:30:00Z', home_team_id: T1,
    away_team_id: T2, home_score: null, away_score: null, venue_id: V1, table_number: '2', queue: 1,
    status: 'scheduled', race_to: 5, games_count: 9 });
  const formFor = f => teamForm({ date: toDateTimeLocal(f.date), homeId: f.homeId, awayId: f.awayId,
    raceTo: String(f.raceTo ?? ''), gamesCount: String(f.gamesCount ?? ''), venueId: f.venueId,
    table: String(f.table || ''), queue: String(f.queue || ''), status: f.status,
    homeScore: String(f.homeScore || 0), awayScore: String(f.awayScore || 0) });

  test('an unchanged form changes nothing (NULL scores are not turned into 0)', () => {
    const w = buildFixtureWrite({ ...ctx, isChallenge: false, form: formFor(current), current });
    assert.equal(w.unchanged, true);
    assert.deepEqual(w.values, {});
  });
  test('only the edited columns are sent; team names follow a team change', () => {
    let w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(current), queue: '3' }, current });
    assert.deepEqual(w.values, { queue: 3 });
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(current), status: 'In Progress' }, current });
    assert.deepEqual(w.values, { status: 'In Progress' });
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(current), homeId: T2, awayId: T1 }, current });
    assert.deepEqual(w.values, { home_team_id: T2, away_team_id: T1, home_team: 'Blue', away_team: 'Red' });
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(current), raceTo: '' }, current });
    assert.deepEqual(w.values, { race_to: null });
  });
  test('a finished fixture can be edited with Finished unchanged; Finished cannot be newly set', () => {
    const done = { ...current, status: 'Finished' };
    const w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(done), queue: '4' }, current: done });
    assert.deepEqual(w.values, { queue: 4 });
    const w2 = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...formFor(current), status: 'Finished' }, current });
    assert.match(w2.error, /only when its result is approved/);
  });
  test('the date is compared to the minute', () => {
    const withSeconds = { ...current, date: '2026-12-05T19:30:42Z' };
    const w = buildFixtureWrite({ ...ctx, isChallenge: false, form: formFor(withSeconds), current: withSeconds });
    assert.equal(w.unchanged, true);
  });
});

describe('F2: blank or missing venue, team and player selections stay as they are', () => {
  const GONE = '55555555-5555-4555-8555-555555555555';
  const list = [{ value: T1, label: 'Red' }, { value: T2, label: 'Blue' }];

  test('select options: new fixtures get the plain list; edits get "Not set" first and keep a missing value', () => {
    assert.deepEqual(fixtureSelectOptions(list, '', { isEdit: false }), list);
    assert.deepEqual(fixtureSelectOptions(list, T1, { isEdit: true }), [{ value: '', label: '— Not set —' }, ...list]);
    assert.deepEqual(fixtureSelectOptions(list, '', { isEdit: true }), [{ value: '', label: '— Not set —' }, ...list]);
    assert.deepEqual(fixtureSelectOptions(list, null, { isEdit: true }), [{ value: '', label: '— Not set —' }, ...list]);
    assert.deepEqual(fixtureSelectOptions(list, GONE, { isEdit: true }),
      [{ value: '', label: '— Not set —' }, { value: GONE, label: 'Unknown (no longer available)' }, ...list]);
  });

  // An existing team fixture with no venue, no away team (team deleted) and a
  // home team that is no longer listed. The form shows each value unchanged.
  const current = mapMatchRow({ id: 'm', league_id: L, match_date: '2026-12-05T19:30:00Z', home_team_id: GONE,
    away_team_id: null, venue_id: null, table_number: '2', queue: 1, status: 'scheduled', race_to: 5, games_count: 9 });
  const form = { date: toDateTimeLocal(current.date), homeId: GONE, awayId: '', venueId: '', raceTo: '5', gamesCount: '9',
    table: '2', queue: '1', status: 'Upcoming', homeScore: '0', awayScore: '0' };

  test('editing an unrelated field sends only that field', () => {
    assert.equal(buildFixtureWrite({ ...ctx, isChallenge: false, form, current }).unchanged, true);
    const w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, queue: '4' }, current });
    assert.deepEqual(w.values, { queue: 4 });
  });

  test('a valid new selection is saved normally (team name included); clearing a team is refused', () => {
    let w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, awayId: T2 }, current });
    assert.deepEqual(w.values, { away_team_id: T2, away_team: 'Blue' });
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, venueId: V1 }, current });
    assert.deepEqual(w.values, { venue_id: V1 });
    const listed = { ...current, homeId: T1 };
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, homeId: '' }, current: listed });
    assert.match(w.error, /two teams in this league/);
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, homeId: 'not-listed' }, current });
    assert.match(w.error, /two teams in this league/);
  });

  test('clearing a venue is an explicit change; an unlisted venue is kept only when unchanged', () => {
    const withVenue = { ...current, venueId: V1 };
    let w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, venueId: '' }, current: withVenue });
    assert.deepEqual(w.values, { venue_id: null });
    const goneVenue = { ...current, venueId: GONE };
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, venueId: GONE, queue: '3' }, current: goneVenue });
    assert.deepEqual(w.values, { queue: 3 });
    w = buildFixtureWrite({ ...ctx, isChallenge: false, form: { ...form, venueId: GONE } , current });
    assert.match(w.error, /venue in this league/);
  });

  test('1v1: a blank player stays blank on an unrelated edit; two blank players are not "the same player"', () => {
    const c = mapChallengeRow({ id: 'c', league_id: L, match_date: '2026-12-05T19:30:00Z', player_a_id: null,
      player_b_id: null, race_to: 5, status: 'Upcoming', venue_id: V1, table_number: '1', queue: 1 });
    const f = { date: toDateTimeLocal(c.date), playerAId: '', playerBId: '', raceTo: '5', venueId: V1, table: '1',
      queue: '2', status: 'Upcoming', scoreA: '0', scoreB: '0' };
    assert.deepEqual(buildFixtureWrite({ ...ctx, isChallenge: true, form: f, current: c }).values, { queue: 2 });
    assert.deepEqual(buildFixtureWrite({ ...ctx, isChallenge: true, form: { ...f, queue: '1', playerAId: P1 }, current: c }).values,
      { player_a_id: P1 });
  });

  test('new fixtures still require two listed teams or players', () => {
    assert.match(buildFixtureWrite({ ...ctx, isChallenge: false, form: teamForm({ awayId: '' }) }).error, /two teams/);
    assert.match(buildFixtureWrite({ ...ctx, isChallenge: true, form: oneForm({ playerBId: '' }) }).error, /two players/);
  });
});

describe('unsaved (browser-only) venues are never written to a fixture', () => {
  // Admin → Add venue keeps a new venue in this browser only, with a short
  // local id (uid(): 7 base-36 characters). Writing it to matches.venue_id
  // failed with "invalid input syntax for type uuid".
  const LOCAL = 'oc9f0li';
  const withLocal = { ...ctx, venues: [...venues, { id: LOCAL, name: 'New hall (unsaved)' }] };
  const current = mapMatchRow({ id: 'cccccccc-0000-4000-8000-000000000001', league_id: L, match_date: '2026-12-05T17:30:00Z',
    home_team_id: T1, away_team_id: T2, home_score: 0, away_score: 0, venue_id: V1, table_number: '2', queue: 1,
    status: 'scheduled', race_to: 3, games_count: 5 });
  const editForm = over => ({ date: toDateTimeLocal(current.date), homeId: T1, awayId: T2, venueId: V1, raceTo: '3', gamesCount: '5',
    table: '2', queue: '1', status: 'Upcoming', homeScore: '0', awayScore: '0', ...over });

  test('the message is exact', () => {
    assert.equal(UNSAVED_VENUE_ERROR, 'This venue has not been saved to the server yet. Choose another venue.');
  });

  test('creating a team fixture or a 1v1 with an unsaved venue is refused', () => {
    assert.deepEqual(buildFixtureWrite({ ...withLocal, isChallenge: false, form: teamForm({ venueId: LOCAL }) }), { error: UNSAVED_VENUE_ERROR });
    assert.deepEqual(buildFixtureWrite({ ...withLocal, isChallenge: true, form: oneForm({ venueId: LOCAL }) }), { error: UNSAVED_VENUE_ERROR });
  });

  test('editing a fixture to use an unsaved venue is refused', () => {
    assert.deepEqual(buildFixtureWrite({ ...withLocal, isChallenge: false, form: editForm({ venueId: LOCAL }), current }), { error: UNSAVED_VENUE_ERROR });
  });

  test('a saved venue (UUID) is accepted for new and edited fixtures', () => {
    assert.equal(buildFixtureWrite({ ...withLocal, isChallenge: false, form: teamForm({ venueId: V1 }) }).values.venue_id, V1);
    const V2 = '44444444-4444-4444-8444-444444444442';
    const two = { ...withLocal, venues: [...withLocal.venues, { id: V2, name: 'Annex' }] };
    assert.deepEqual(buildFixtureWrite({ ...two, isChallenge: false, form: editForm({ venueId: V2 }), current }).values, { venue_id: V2 });
  });

  test("editing other fields keeps the fixture's saved venue unchanged (not sent)", () => {
    const w = buildFixtureWrite({ ...withLocal, isChallenge: false, form: editForm({ queue: '4', table: '3' }), current });
    assert.deepEqual(w.values, { table_number: '3', queue: 4 });
    assert.ok(!('venue_id' in w.values));
  });

  test('the fixture Venue dropdown lists only saved venues', () => {
    assert.deepEqual(fixtureVenueOptions(withLocal.venues), [{ value: V1, label: 'Hall' }]);
    assert.deepEqual(fixtureVenueOptions([]), []);
    assert.deepEqual(fixtureVenueOptions(undefined), []);
    // With the edit form's extra options, the unsaved venue still never appears.
    const opts = fixtureSelectOptions(fixtureVenueOptions(withLocal.venues), V1, { isEdit: true });
    assert.ok(!opts.some(o => o.value === LOCAL));
    assert.equal(isServerId(LOCAL), false);
    assert.equal(isServerId(V1), true);
  });
});
