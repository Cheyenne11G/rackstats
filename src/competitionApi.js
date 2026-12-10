// Competition reads and writes (migration 0017). Every write is a database
// function that checks the caller is the league's owner or an organiser and
// re-validates the draft; nothing here decides results or progression.
const UNAVAILABLE = new Set(['PGRST202', '42883', '42P01', 'PGRST205']);
export const GENERATOR_UNAVAILABLE = 'The fixture generator is not available on this server yet.';
const fail = (error, fallback) => ({ ok: false, error: UNAVAILABLE.has(String(error?.code || '')) ? GENERATOR_UNAVAILABLE : (error?.message || fallback), hint: error?.hint ?? null });

export async function listCompetitions(client, leagueId) {
  const { data, error } = await client.from('competitions')
    .select('id,name,format,participant_type,status,settings,version,created_at,updated_at,published_at')
    .eq('league_id', leagueId).order('created_at', { ascending: false });
  return error ? fail(error, 'Competitions could not be loaded.') : { ok: true, competitions: data ?? [] };
}

export async function loadCompetition(client, id) {
  const [c, e, m] = await Promise.all([
    client.from('competitions').select('id,league_id,name,format,participant_type,status,settings,version,created_at,published_at').eq('id', id).maybeSingle(),
    client.from('competition_entries').select('id,player_id,team_id,seed,group_no').eq('competition_id', id).order('seed'),
    client.from('competition_matches').select('id,stage,group_no,round_no,slot_no,leg,home_entry_id,away_entry_id,home_source,away_source,is_bye,winner_entry_id,loser_entry_id,challenge_id,match_id,scheduled_at,table_number,state,tie_note')
      .eq('competition_id', id).order('round_no').order('slot_no')
  ]);
  const err = c.error || e.error || m.error;
  if (err) return fail(err, 'The competition could not be loaded.');
  if (!c.data) return { ok: false, error: 'Competition not found.' };
  return { ok: true, competition: c.data, entries: e.data ?? [], matches: m.data ?? [] };
}

export async function saveDraft(client, { leagueId, id = null, version = null, name, format, participantType, settings, draft }) {
  const { data, error } = await client.rpc('competition_save_draft', {
    p_league_id: leagueId, p_competition_id: id, p_expected_version: version, p_name: name, p_format: format,
    p_participant_type: participantType, p_settings: settings, p_entries: draft.entries, p_matches: draft.matches
  });
  return error ? fail(error, 'The draft could not be saved.') : { ok: true, id: data.id, version: data.version };
}

export async function publishCompetition(client, id, version) {
  const { data, error } = await client.rpc('competition_publish', { p_competition_id: id, p_expected_version: version });
  return error ? fail(error, 'The competition could not be published.') : { ok: true, fixturesCreated: data.fixtures_created };
}

export async function deleteDraft(client, id) {
  const { error } = await client.rpc('competition_delete_draft', { p_competition_id: id });
  return error ? fail(error, 'The draft could not be deleted.') : { ok: true };
}

export async function setGroupQualifiers(client, id, order, note) {
  const { data, error } = await client.rpc('competition_set_group_qualifiers', { p_competition_id: id, p_order: order, p_tie_note: note || null });
  return error ? fail(error, 'The group tables could not be confirmed.') : { ok: true, knockoutFixtures: data.knockout_fixtures };
}

export async function resolveTie(client, competitionMatchId, winnerParticipantId, reason) {
  const { error } = await client.rpc('competition_resolve_tie', { p_competition_match_id: competitionMatchId, p_winner_participant_id: winnerParticipantId, p_reason: reason });
  return error ? fail(error, 'The decision could not be saved.') : { ok: true };
}

export async function recreateFixture(client, competitionMatchId) {
  const { error } = await client.rpc('competition_recreate_fixture', { p_competition_match_id: competitionMatchId });
  return error ? fail(error, 'The fixture could not be recreated.') : { ok: true };
}

// A saved draft back into the shape competition_save_draft takes, so dates,
// tables and race-to can be edited (row ids become the match keys).
export function draftFromRows(entries, matches) {
  const pid = new Map(entries.map(e => [e.id, e.player_id ?? e.team_id]));
  const side = (entryId, source) => {
    if (entryId) return { entry: pid.get(entryId) };
    if (!source) return null;
    if (source.winnerOf) return { winnerOf: source.winnerOf };
    if (source.loserOf) return { loserOf: source.loserOf };
    if (source.group) return { group: source.group, position: source.position };
    return null;
  };
  return {
    entries: entries.map(e => ({ participantId: pid.get(e.id), seed: e.seed, groupNo: e.group_no })),
    matches: matches.map(m => ({
      key: m.id, stage: m.stage, groupNo: m.group_no, roundNo: m.round_no, slotNo: m.slot_no, leg: m.leg,
      home: side(m.home_entry_id, m.home_source), away: side(m.away_entry_id, m.away_source), bye: m.is_bye,
      scheduledAt: m.scheduled_at, tableNumber: m.table_number
    }))
  };
}
