import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, GitBranch, Grid3x3, Repeat, Shuffle, Trash2, Trophy } from 'lucide-react';
import {
  FORMATS, TIE_BREAKERS, DEFAULT_TIE_BREAKERS, generate, checkOptions, expectedMatchCount, schedule, scheduleConflicts,
  validateDraft, standings, roundName, slotLabel
} from './competitions.js';
import {
  listCompetitions, loadCompetition, saveDraft, publishCompetition, deleteDraft, setGroupQualifiers, resolveTie,
  recreateFixture, draftFromRows
} from './competitionApi.js';

// Organiser Hub › Fixture generator. Drafts create no fixtures; publishing
// creates ordinary fixtures once. Results, approvals and standings stay in the
// existing workflow: a knockout winner goes through only when an organiser
// approves the result. The database enforces all of this.
const cx = (...v) => v.filter(Boolean).join(' ');
const MAX_MATCHES = 3000;
const STEP_LABELS = ['Format', 'Participants', 'Options', 'Schedule', 'Preview'];
const STATE_TEXT = { draft: 'Draft', waiting: 'Waiting for earlier round', scheduled: 'Scheduled', bye: 'Bye', decided: 'Result approved', tied: 'Drawn — decide who goes through' };
const fmtDateTime = iso => (iso ? new Date(iso).toLocaleString('en-ZA', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : 'Date to be set');
const toLocalInput = iso => {
  if (!iso) return '';
  const d = new Date(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const groupLetter = n => String.fromCharCode(64 + n);
const secureShuffle = list => {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    const j = r[0] % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

function blankWizard(prefill) {
  prefill = prefill || {};  // the app passes null until a rules PDF suggests a race-to
  return {
    id: null, version: null, step: 0, name: '', format: 'round_robin', type: 'player', participants: [],
    legs: 1, thirdPlace: false, groupCount: 2, qualifiersPerGroup: 2, tieBreakers: [...DEFAULT_TIE_BREAKERS], tieConfirmed: false,
    raceTo: prefill.raceTo ?? 5, gamesCount: '', startDate: '', time: '19:00', daysBetween: 7, tables: 1, venueId: '', edits: {}
  };
}

export default function FixtureGenerator({ supabase, league, players, teams, venues, challenges, matches, onChanged, onOpenFixture, setToast, prefill }) {
  const [view, setView] = useState({ kind: 'list' });
  const [list, setList] = useState({ status: 'loading', competitions: [] });
  const [busy, setBusy] = useState('');
  const reloadList = async () => {
    const r = await listCompetitions(supabase, league.id);
    setList(r.ok ? { status: 'ready', competitions: r.competitions } : { status: 'error', error: r.error, competitions: [] });
  };
  useEffect(() => { setView({ kind: 'list' }); reloadList(); }, [league.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (prefill?.raceTo && view.kind === 'list') setToast(`Race to ${prefill.raceTo} from your rules document will be suggested.`); }, [prefill?.raceTo]); // eslint-disable-line react-hooks/exhaustive-deps

  const nameOf = useMemo(() => {
    const m = new Map([...players.map(p => [p.id, p.name]), ...teams.map(t => [t.id, t.name])]);
    return id => m.get(id) || 'Unknown';
  }, [players, teams]);

  const run = async (key, fn) => {
    if (busy) return;
    setBusy(key);
    try { await fn(); } finally { setBusy(''); }
  };

  if (view.kind === 'wizard') {
    return <Wizard supabase={supabase} league={league} players={players} teams={teams} venues={venues} challenges={challenges} matches={matches}
      initial={view.wizard} nameOf={nameOf} setToast={setToast} busy={busy} run={run}
      onCancel={() => setView(view.back || { kind: 'list' })}
      onSaved={async (id, published) => { await reloadList(); if (published) await onChanged(); setView({ kind: 'detail', id }); }}/>;
  }
  if (view.kind === 'detail') {
    return <Detail supabase={supabase} league={league} id={view.id} nameOf={nameOf} challenges={challenges} matches={matches} venues={venues}
      setToast={setToast} busy={busy} run={run} onOpenFixture={onOpenFixture} onChanged={onChanged}
      onBack={() => { reloadList(); setView({ kind: 'list' }); }}
      onEdit={wizard => setView({ kind: 'wizard', wizard, back: { kind: 'detail', id: view.id } })}/>;
  }

  return <div className="page-stack">
    <div className="section-title"><div><span className="eyebrow">ORGANISER HUB · {league.name}</span><h2>Fixture generator</h2><p>Create a round-robin, knockout or group-stage competition. Drafts are private until you publish them.</p></div>
      <button className="primary-btn" onClick={() => setView({ kind: 'wizard', wizard: blankWizard(prefill) })}>+ New competition</button></div>
    {list.status === 'loading' && <div className="panel"><p className="muted-copy">Loading competitions…</p></div>}
    {list.status === 'error' && <div className="panel"><p className="muted-copy">{list.error}</p></div>}
    {list.status === 'ready' && !list.competitions.length && <div className="panel empty-state">
      <Trophy size={22}/><strong>No competitions yet</strong>
      <p className="muted-copy">Pick a format, choose who plays, preview the schedule, then publish. Imported schedules also appear here as drafts.</p></div>}
    {list.competitions.map(c => <button type="button" className="panel gen-card" key={c.id} onClick={() => setView({ kind: 'detail', id: c.id })}>
      <div><span className="eyebrow">{c.format === 'imported' ? 'IMPORTED SCHEDULE' : FORMATS[c.format]?.label.toUpperCase()} · {c.participant_type === 'team' ? 'TEAMS' : 'PLAYERS'}</span>
        <strong>{c.name}</strong><small>{c.status === 'draft' ? `Draft · saved ${fmtDateTime(c.updated_at)}` : `Published ${fmtDateTime(c.published_at)}`}</small></div>
      <span className={cx('pill', c.status === 'draft' ? 'warning-pill' : c.status === 'completed' ? '' : 'green-pill')}>{c.status === 'draft' ? 'Draft' : c.status === 'completed' ? 'Completed' : 'In progress'}</span>
    </button>)}
  </div>;
}

// ---------------------------------------------------------------------------
// Wizard
// ---------------------------------------------------------------------------
function Wizard({ supabase, league, players, teams, venues, challenges, matches, initial, nameOf, setToast, busy, run, onCancel, onSaved }) {
  const [w, setW] = useState(initial);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const set = patch => setW(prev => ({ ...prev, ...patch }));
  const pool = (w.type === 'player' ? players.filter(p => !p.archivedAt) : teams).slice().sort((a, b) => a.name.localeCompare(b.name));
  const count = w.participants.length;
  const options = { legs: Number(w.legs), thirdPlace: w.thirdPlace, groupCount: Number(w.groupCount), qualifiersPerGroup: Number(w.qualifiersPerGroup), tieBreakers: w.format === 'group_knockout' && w.tieConfirmed ? w.tieBreakers : (w.format === 'group_knockout' ? undefined : w.tieBreakers) };
  const check = checkOptions(w.format, count, options);
  const expected = check.errors.length ? 0 : expectedMatchCount(w.format, count, options);
  if (expected > MAX_MATCHES) check.errors.push(`That is ${expected} matches; the limit is ${MAX_MATCHES}. Use groups or fewer participants.`);
  if (w.type === 'player' && !(Number(w.raceTo) >= 1 && Number(w.raceTo) <= 99)) check.errors.push('Set the race-to (1 to 99).');

  const draft = useMemo(() => {
    if (check.errors.length || count < 2) return null;
    const g = generate(w.format, w.participants, options);
    const scheduled = schedule(g.matches, { startDate: w.startDate, time: w.time, daysBetweenRounds: w.daysBetween, tables: w.tables })
      .map(m => ({ ...m, ...(w.edits[m.key] || {}) }));
    return { ...g, matches: scheduled };
  }, [w.format, w.participants.join(','), w.legs, w.thirdPlace, w.groupCount, w.qualifiersPerGroup, w.startDate, w.time, w.daysBetween, w.tables, JSON.stringify(w.edits), check.errors.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const existing = useMemo(() => [
    ...challenges.map(c => ({ date: c.date, participantIds: [c.playerAId, c.playerBId] })),
    ...matches.map(m => ({ date: m.date, participantIds: [m.homeId, m.awayId] }))], [challenges, matches]);
  const conflicts = draft ? scheduleConflicts(draft.matches, existing) : [];
  const structural = draft ? validateDraft(w.format, draft) : [];

  const settings = () => ({
    legs: Number(w.legs), thirdPlace: !!w.thirdPlace, raceTo: w.type === 'player' ? Number(w.raceTo) : (Number(w.raceTo) || null),
    gamesCount: w.type === 'team' && w.gamesCount ? Number(w.gamesCount) : null, venueId: w.venueId || null,
    ...(w.format === 'group_knockout' ? { groupCount: Number(w.groupCount), qualifiersPerGroup: Number(w.qualifiersPerGroup), tieBreakers: w.tieBreakers } : {}),
    wizard: { participants: w.participants, startDate: w.startDate, time: w.time, daysBetween: Number(w.daysBetween), tables: Number(w.tables) }
  });
  const save = async publish => {
    const s = await saveDraft(supabase, { leagueId: league.id, id: w.id, version: w.version, name: w.name.trim(), format: w.format, participantType: w.type, settings: settings(), draft });
    if (!s.ok) { setToast(s.error); return; }
    set({ id: s.id, version: s.version });
    if (!publish) { setToast('Draft saved. No fixtures have been created.'); await onSaved(s.id, false); return; }
    const p = await publishCompetition(supabase, s.id, s.version);
    if (!p.ok) { setToast(p.error); await onSaved(s.id, false); return; }
    setToast(`Published: ${p.fixturesCreated} fixture${p.fixturesCreated === 1 ? '' : 's'} created.`);
    await onSaved(s.id, true);
  };

  const canNext = [
    () => w.name.trim().length >= 1 && w.name.trim().length <= 80,
    () => count >= 2,
    () => !check.errors.length && (w.format !== 'group_knockout' || w.tieConfirmed),
    () => true,
    () => false
  ][w.step]();
  const move = (i, d) => { const a = [...w.participants]; const j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; set({ participants: a, edits: {} }); };

  return <div className="page-stack">
    <button className="back-link" onClick={onCancel}><ArrowLeft size={16}/> Back</button>
    <div className="section-title"><div><span className="eyebrow">{w.id ? 'EDIT DRAFT' : 'NEW COMPETITION'} · {league.name}</span><h2>{w.name || 'Fixture generator'}</h2></div></div>
    <ol className="gen-steps">{STEP_LABELS.map((l, i) => <li key={l} className={cx(i === w.step && 'active', i < w.step && 'done')}><span>{i < w.step ? <Check size={12}/> : i + 1}</span>{l}</li>)}</ol>

    {w.step === 0 && <section className="panel">
      <label className="form-field"><span>Competition name</span><input className="input" maxLength={80} value={w.name} onChange={e => set({ name: e.target.value })} placeholder="e.g. Summer Singles Cup"/></label>
      <div className="gen-formats">{Object.entries(FORMATS).map(([k, f]) => <button type="button" key={k} className={cx('gen-format', w.format === k && 'active')} onClick={() => set({ format: k, edits: {} })}>
        {k === 'round_robin' ? <Repeat size={18}/> : k === 'knockout' ? <GitBranch size={18}/> : <Grid3x3 size={18}/>}<strong>{f.label}</strong><small>{f.blurb}</small></button>)}</div>
      <div className="segmented"><button className={w.type === 'player' ? 'active' : ''} onClick={() => set({ type: 'player', participants: [], edits: {} })}>Players (1v1)</button>
        <button className={w.type === 'team' ? 'active' : ''} onClick={() => set({ type: 'team', participants: [], edits: {} })}>Teams</button></div>
    </section>}

    {w.step === 1 && <div className="profile-stats-grid">
      <section className="panel"><div className="admin-head"><div><h3>{w.type === 'player' ? 'Players' : 'Teams'} in {league.name}</h3><p>{pool.length} available{w.type === 'player' ? ' (archived players are left out)' : ''}</p></div>
        <button className="secondary-btn" onClick={() => set({ participants: pool.map(p => p.id), edits: {} })}>Select all</button></div>
        {!pool.length && <p className="muted-copy">No {w.type === 'player' ? 'players' : 'teams'} yet. Add or import them first.</p>}
        <div className="gen-pick">{pool.map(p => <label key={p.id} className="gen-check"><input type="checkbox" checked={w.participants.includes(p.id)}
          onChange={e => set({ participants: e.target.checked ? [...w.participants, p.id] : w.participants.filter(x => x !== p.id), edits: {} })}/>{p.name}</label>)}</div>
      </section>
      <section className="panel"><div className="admin-head"><div><h3>Seeding · {count} selected</h3><p>Seed 1 is the strongest. Knockout byes go to the top seeds; groups are filled in snake order.</p></div>
        <button className="secondary-btn" disabled={count < 2} onClick={() => set({ participants: secureShuffle(w.participants), edits: {} })}><Shuffle size={14}/> Random draw</button></div>
        <ol className="gen-seeds">{w.participants.map((id, i) => <li key={id}><span className="pill">{i + 1}</span><span>{nameOf(id)}</span>
          <button className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={14}/></button>
          <button className="icon-btn" aria-label="Move down" disabled={i === count - 1} onClick={() => move(i, 1)}><ArrowDown size={14}/></button></li>)}</ol>
      </section>
    </div>}

    {w.step === 2 && <section className="panel">
      <div className="form-grid">
        {w.format !== 'knockout' && <label className="form-field"><span>Each pairing plays</span><select className="select" value={w.legs} onChange={e => set({ legs: Number(e.target.value), edits: {} })}>
          <option value={1}>Once (single round-robin)</option><option value={2}>Twice, home and away (double round-robin)</option></select></label>}
        {w.format === 'group_knockout' && <>
          <label className="form-field"><span>Number of groups</span><input className="input" type="number" min={2} max={16} value={w.groupCount} onChange={e => set({ groupCount: e.target.value, edits: {} })}/></label>
          <label className="form-field"><span>Go through from each group</span><input className="input" type="number" min={1} max={8} value={w.qualifiersPerGroup} onChange={e => set({ qualifiersPerGroup: e.target.value, edits: {} })}/></label>
        </>}
        {w.format !== 'round_robin' && <label className="gen-check"><input type="checkbox" checked={w.thirdPlace} onChange={e => set({ thirdPlace: e.target.checked, edits: {} })}/>Third-place playoff between the semi-final losers</label>}
        <label className="form-field"><span>{w.type === 'player' ? 'Race to (frames to win)' : 'Race to per game (optional)'}</span><input className="input" type="number" min={1} max={99} value={w.raceTo} onChange={e => set({ raceTo: e.target.value })}/></label>
        {w.type === 'team' && <label className="form-field"><span>Games per team match (optional)</span><input className="input" type="number" min={1} max={50} value={w.gamesCount} onChange={e => set({ gamesCount: e.target.value })}/></label>}
      </div>
      {w.format === 'group_knockout' && <div className="gen-tiebreak">
        <h3>Group table tie-breaks</h3>
        <p className="form-hint">Places are decided by wins from approved results. When wins are equal, these rules apply in order. The League table already uses frame difference after points. Ties the rules cannot separate are never decided at random: you will be asked to decide them, with a note that is kept in the history.</p>
        <ol className="gen-seeds">{w.tieBreakers.map((r, i) => <li key={r}><span className="pill">{i + 1}</span><span>{TIE_BREAKERS[r]}</span>
          <button className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={() => { const a = [...w.tieBreakers]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; set({ tieBreakers: a, tieConfirmed: false }); }}><ArrowUp size={14}/></button>
          <button className="icon-btn" aria-label="Remove" onClick={() => set({ tieBreakers: w.tieBreakers.filter(x => x !== r), tieConfirmed: false })}><Trash2 size={14}/></button></li>)}</ol>
        <div className="admin-head-actions">{Object.keys(TIE_BREAKERS).filter(r => !w.tieBreakers.includes(r)).map(r => <button key={r} className="secondary-btn" onClick={() => set({ tieBreakers: [...w.tieBreakers, r], tieConfirmed: false })}>+ {TIE_BREAKERS[r]}</button>)}</div>
        <label className="gen-check"><input type="checkbox" checked={w.tieConfirmed} onChange={e => set({ tieConfirmed: e.target.checked })}/>I confirm these tie-break rules for this competition</label>
      </div>}
      <Notes errors={check.errors} warnings={check.warnings}/>
      {!check.errors.length && <p className="form-hint">{count} participants · {expected} matches{w.format === 'group_knockout' ? ' (groups and knockout)' : ''}.</p>}
    </section>}

    {w.step === 3 && <section className="panel">
      <p className="form-hint">Optional. Each round is given its own day; tables are used in turn. You can change any match in the preview.</p>
      <div className="form-grid">
        <label className="form-field"><span>First round date</span><input className="input" type="date" value={w.startDate} onChange={e => set({ startDate: e.target.value, edits: {} })}/></label>
        <label className="form-field"><span>Start time</span><input className="input" type="time" value={w.time} onChange={e => set({ time: e.target.value, edits: {} })}/></label>
        <label className="form-field"><span>Days between rounds</span><input className="input" type="number" min={0} max={60} value={w.daysBetween} onChange={e => set({ daysBetween: e.target.value, edits: {} })}/></label>
        <label className="form-field"><span>Tables available</span><input className="input" type="number" min={1} max={50} value={w.tables} onChange={e => set({ tables: e.target.value, edits: {} })}/></label>
        <label className="form-field"><span>Venue</span><select className="select" value={w.venueId} onChange={e => set({ venueId: e.target.value })}><option value="">No venue</option>{venues.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}</select></label>
      </div>
    </section>}

    {w.step === 4 && draft && <>
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">PREVIEW</span><h3>{w.name}</h3>
        <p>{FORMATS[w.format].label} · {count} {w.type === 'player' ? 'players' : 'teams'} · {draft.matches.filter(m => !m.bye).length} matches{draft.bracketSize ? ` · bracket of ${draft.bracketSize}` : ''}</p></div></div>
        <Notes errors={structural} warnings={[...check.warnings, ...conflicts.map(c => c.type === 'existing_fixture'
          ? `${nameOf(c.participantId)} already has a fixture on ${c.day}.` : `${nameOf(c.participantId)} plays twice on ${c.day}.`)]}/>
        {draft.byes?.length > 0 && <p className="form-hint">Sitting out (bye): {draft.byes.map(b => `${nameOf(b.entry)} in round ${b.roundNo}${b.groupNo ? ` (group ${groupLetter(b.groupNo)})` : ''}`).join(', ')}.</p>}
      </section>
      {draft.groups && <section className="panel"><h3>Groups</h3><div className="gen-groups">{draft.groups.map((g, i) => <div key={i}><strong>Group {groupLetter(i + 1)}</strong><ol>{g.map(id => <li key={id}>{nameOf(id)}</li>)}</ol></div>)}</div></section>}
      <Rounds matches={draft.matches} format={w.format} totalRounds={draft.totalRounds} sideName={s => sideLabel(s, draft.matches, nameOf)} editable
        onEdit={(key, patch) => set({ edits: { ...w.edits, [key]: { ...(w.edits[key] || {}), ...patch } } })}/>
      <div className="panel gen-actions">
        <p className="form-hint">Saving a draft creates no fixtures. Publishing creates {draft.matches.filter(m => !m.bye && m.home?.entry && m.away?.entry).length} fixtures now{w.format !== 'round_robin' ? '; later rounds are created as approved results come in' : ''}. Published competitions cannot be regenerated.</p>
        <div className="admin-head-actions">
          <button className="secondary-btn" disabled={!!busy || structural.length > 0} onClick={() => run('save', () => save(false))}>{busy === 'save' ? 'Saving…' : 'Save draft'}</button>
          <button className="primary-btn" disabled={!!busy || structural.length > 0} onClick={() => setConfirmPublish(true)}>Publish…</button>
        </div>
        {confirmPublish && <div className="gen-confirm" role="alertdialog" aria-label="Confirm publishing">
          <strong>Publish “{w.name}” to {league.name}?</strong>
          <p>Fixtures are created and every member can see them. This cannot be undone by regenerating; unplayed fixtures can still be deleted one by one.</p>
          <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setConfirmPublish(false)}>Cancel</button>
            <button className="primary-btn" disabled={!!busy} onClick={() => run('publish', async () => { await save(true); setConfirmPublish(false); })}>{busy === 'publish' ? 'Publishing…' : 'Yes, publish'}</button></div>
        </div>}
      </div>
    </>}

    <div className="gen-nav">
      <button className="secondary-btn" disabled={w.step === 0} onClick={() => set({ step: w.step - 1 })}><ArrowLeft size={14}/> Back</button>
      {w.step < 4 && <button className="primary-btn" disabled={!canNext} onClick={() => set({ step: w.step + 1 })}>Next <ArrowRight size={14}/></button>}
    </div>
  </div>;
}

function Notes({ errors = [], warnings = [] }) {
  if (!errors.length && !warnings.length) return null;
  return <div className="gen-notes">{errors.map(e => <p key={e} className="gen-error" role="alert">{e}</p>)}{warnings.map(x => <p key={x} className="gen-warning">{x}</p>)}</div>;
}

function sideLabel(side, all, nameOf) {
  if (!side) return '—';
  if (side.entry) return nameOf(side.entry);
  const ref = all.find(m => m.key === (side.winnerOf ?? side.loserOf));
  if (ref) return `${side.winnerOf ? 'Winner' : 'Loser'} of ${slotLabel(ref, all)}`;
  if (side.group) return `Group ${groupLetter(side.group)} #${side.position}`;
  return 'To be decided';
}

function Rounds({ matches, format, totalRounds, sideName, editable = false, onEdit, extra }) {
  const blocks = [];
  const keyOf = m => `${m.stage}|${m.groupNo ?? ''}|${m.roundNo}`;
  for (const m of matches) {
    const k = keyOf(m);
    let b = blocks.find(x => x.k === k);
    if (!b) { b = { k, m, items: [] }; blocks.push(b); }
    b.items.push(m);
  }
  const firstKo = Math.min(...matches.filter(m => m.stage === 'knockout').map(m => m.roundNo));
  const title = m => {
    if (m.stage === 'third_place') return 'Third-place playoff';
    if (m.stage === 'knockout') return roundName(m.roundNo - firstKo + 1, totalRounds ?? (Math.max(...matches.filter(x => x.stage === 'knockout').map(x => x.roundNo)) - firstKo + 1));
    if (m.stage === 'group') return `Group ${groupLetter(m.groupNo)} · Round ${m.roundNo}`;
    return `Round ${m.roundNo}${m.leg === 2 ? ' (return leg)' : ''}`;
  };
  return <div className={cx('gen-rounds', format !== 'round_robin' && format !== 'imported' && 'gen-bracket')}>{blocks.map(b => <section className="panel" key={b.k}>
    <h3>{title(b.m)}</h3>
    <div className="history-list">{b.items.map(m => <div className="history-row gen-match" key={m.key}>
      <div><strong>{m.bye ? `${sideName(m.home ?? m.away)} — bye` : `${sideName(m.home)} v ${sideName(m.away)}`}</strong>
        {!editable && <small>{fmtDateTime(m.scheduledAt)}{m.tableNumber ? ` · Table ${m.tableNumber}` : ''}</small>}</div>
      {editable && !m.bye && <div className="gen-edit">
        <input className="input" type="datetime-local" aria-label="Date and time" value={toLocalInput(m.scheduledAt)} onChange={e => onEdit(m.key, { scheduledAt: e.target.value ? new Date(e.target.value).toISOString() : null })}/>
        <input className="input" aria-label="Table" placeholder="Table" maxLength={10} value={m.tableNumber ?? ''} onChange={e => onEdit(m.key, { tableNumber: e.target.value || null })}/>
      </div>}
      {extra?.(m)}
    </div>)}</div>
  </section>)}</div>;
}

// ---------------------------------------------------------------------------
// Detail: drafts (edit, publish, delete) and published competitions.
// ---------------------------------------------------------------------------
function Detail({ supabase, league, id, nameOf, challenges, matches, setToast, busy, run, onOpenFixture, onChanged, onBack, onEdit }) {
  const [state, setState] = useState({ status: 'loading' });
  const [edits, setEdits] = useState({});
  const [raceTo, setRaceTo] = useState('');
  const [order, setOrder] = useState(null);
  const [note, setNote] = useState('');
  const [tie, setTie] = useState({});
  const [confirm, setConfirm] = useState('');
  const load = async () => {
    const r = await loadCompetition(supabase, id);
    setState(r.ok ? { status: 'ready', ...r } : { status: 'error', error: r.error });
    if (r.ok) { setEdits({}); setRaceTo(r.competition.settings?.raceTo ?? ''); setOrder(null); }
  };
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (state.status !== 'ready') return <div className="page-stack"><button className="back-link" onClick={onBack}><ArrowLeft size={16}/> All competitions</button>
    <div className="panel"><p className="muted-copy">{state.status === 'loading' ? 'Loading…' : state.error}</p></div></div>;
  const { competition: c, entries, matches: rows } = state;
  const pid = new Map(entries.map(e => [e.id, e.player_id ?? e.team_id]));
  const fixtureOf = m => (m.challenge_id ? challenges.find(x => x.id === m.challenge_id) : m.match_id ? matches.find(x => x.id === m.match_id) : null);
  const score = m => { const f = fixtureOf(m); if (!f || f.status !== 'Finished') return null; return m.challenge_id ? [f.scoreA, f.scoreB] : [f.homeScore, f.awayScore]; };
  const ui = rows.map(m => ({
    key: m.id, row: m, stage: m.stage, groupNo: m.group_no, roundNo: m.round_no, slotNo: m.slot_no, leg: m.leg, bye: m.is_bye,
    home: m.home_entry_id ? { entry: pid.get(m.home_entry_id) } : m.home_source, away: m.away_entry_id ? { entry: pid.get(m.away_entry_id) } : m.away_source,
    scheduledAt: edits[m.id]?.scheduledAt !== undefined ? edits[m.id].scheduledAt : m.scheduled_at,
    tableNumber: edits[m.id]?.tableNumber !== undefined ? edits[m.id].tableNumber : m.table_number
  }));
  const side = s => {
    if (s?.winnerOf || s?.loserOf) { const ref = ui.find(r => r.key === (s.winnerOf ?? s.loserOf)); return ref ? `${s.winnerOf ? 'Winner' : 'Loser'} of ${slotLabel(ref, ui)}` : 'To be decided'; }
    return sideLabel(s, [], nameOf);
  };
  const draft = c.status === 'draft';

  const saveEdits = async publish => {
    const d = draftFromRows(entries, rows);
    d.matches = d.matches.map(m => ({ ...m, ...(edits[m.key] || {}) }));
    const settings = { ...c.settings, raceTo: raceTo === '' ? null : Number(raceTo) };
    const s = await saveDraft(supabase, { leagueId: league.id, id: c.id, version: c.version, name: c.name, format: c.format, participantType: c.participant_type, settings, draft: d });
    if (!s.ok) { setToast(s.error); return; }
    if (publish) {
      const p = await publishCompetition(supabase, c.id, s.version);
      setToast(p.ok ? `Published: ${p.fixturesCreated} fixtures created.` : p.error);
      if (p.ok) await onChanged();
    } else setToast('Draft saved. No fixtures have been created.');
    await load();
  };

  // Group tables (published group stage).
  const groups = [...new Set(entries.filter(e => e.group_no).map(e => e.group_no))].sort((a, b) => a - b);
  const groupRows = rows.filter(m => m.stage === 'group');
  const groupsDone = groupRows.length > 0 && groupRows.every(m => m.state === 'decided');
  const koFilled = rows.some(m => m.stage === 'knockout' && ((m.home_source?.group && m.home_entry_id) || (m.away_source?.group && m.away_entry_id)));
  const tables = groups.map(g => {
    const ids = entries.filter(e => e.group_no === g).map(e => e.id);
    const res = groupRows.filter(m => m.group_no === g).map(m => { const s = score(m); return { home: m.home_entry_id, away: m.away_entry_id, decided: m.state === 'decided' && !!s, homeScore: s?.[0] ?? 0, awayScore: s?.[1] ?? 0, winner: m.winner_entry_id }; });
    return { g, ...standings(ids, res, c.settings?.tieBreakers ?? []) };
  });
  const currentOrder = order ?? Object.fromEntries(tables.map(t => [t.g, t.rows.map(r => r.id)]));
  const anyTies = tables.some(t => t.ties.length > 0);

  return <div className="page-stack">
    <button className="back-link" onClick={onBack}><ArrowLeft size={16}/> All competitions</button>
    <div className="section-title"><div><span className="eyebrow">{c.format === 'imported' ? 'IMPORTED SCHEDULE' : FORMATS[c.format]?.label.toUpperCase()} · {c.participant_type === 'team' ? 'TEAMS' : 'PLAYERS'} · {draft ? 'DRAFT' : c.status === 'completed' ? 'COMPLETED' : 'IN PROGRESS'}</span>
      <h2>{c.name}</h2><p>{entries.length} participants · {rows.filter(m => !m.is_bye).length} matches{c.settings?.raceTo ? ` · race to ${c.settings.raceTo}` : ''}</p></div>
      {draft && <div className="admin-head-actions">
        {c.settings?.wizard && <button className="secondary-btn" onClick={() => onEdit({ ...blankWizard(), id: c.id, version: c.version, step: 1, name: c.name, format: c.format, type: c.participant_type,
          participants: c.settings.wizard.participants, legs: c.settings.legs ?? 1, thirdPlace: !!c.settings.thirdPlace, groupCount: c.settings.groupCount ?? 2,
          qualifiersPerGroup: c.settings.qualifiersPerGroup ?? 2, tieBreakers: c.settings.tieBreakers ?? [...DEFAULT_TIE_BREAKERS], tieConfirmed: true, raceTo: c.settings.raceTo ?? 5,
          gamesCount: c.settings.gamesCount ?? '', venueId: c.settings.venueId ?? '', startDate: c.settings.wizard.startDate ?? '', time: c.settings.wizard.time ?? '19:00',
          daysBetween: c.settings.wizard.daysBetween ?? 7, tables: c.settings.wizard.tables ?? 1 })}><Repeat size={14}/> Change and regenerate</button>}
        <button className="secondary-btn" disabled={!!busy} onClick={() => setConfirm('delete')}><Trash2 size={14}/> Delete draft</button>
      </div>}</div>

    {draft && <section className="panel">
      <p className="form-hint">This draft is private and has created no fixtures. Adjust dates, tables and the race-to below, then publish.</p>
      <div className="form-grid"><label className="form-field"><span>Race to</span><input className="input" type="number" min={1} max={99} value={raceTo ?? ''} onChange={e => setRaceTo(e.target.value)}/></label></div>
      <div className="admin-head-actions">
        <button className="secondary-btn" disabled={!!busy} onClick={() => run('save', () => saveEdits(false))}>{busy === 'save' ? 'Saving…' : 'Save changes'}</button>
        <button className="primary-btn" disabled={!!busy} onClick={() => setConfirm('publish')}>Publish…</button>
      </div>
      {confirm === 'publish' && <div className="gen-confirm" role="alertdialog" aria-label="Confirm publishing"><strong>Publish “{c.name}”?</strong><p>Fixtures are created for every match whose players are known, and every member can see them.</p>
        <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setConfirm('')}>Cancel</button><button className="primary-btn" disabled={!!busy} onClick={() => run('publish', async () => { await saveEdits(true); setConfirm(''); })}>Yes, publish</button></div></div>}
      {confirm === 'delete' && <div className="gen-confirm" role="alertdialog" aria-label="Confirm deleting"><strong>Delete this draft?</strong><p>No fixtures exist yet, so nothing else changes.</p>
        <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setConfirm('')}>Cancel</button><button className="primary-btn" disabled={!!busy} onClick={() => run('delete', async () => { const r = await deleteDraft(supabase, c.id); setToast(r.ok ? 'Draft deleted.' : r.error); if (r.ok) onBack(); })}>Delete draft</button></div></div>}
    </section>}

    {!draft && groups.length > 0 && <section className="panel">
      <div className="admin-head"><div><span className="eyebrow">GROUP TABLES · APPROVED RESULTS ONLY</span><h3>Groups</h3>
        <p>Wins, then {(c.settings?.tieBreakers ?? []).map(r => TIE_BREAKERS[r].toLowerCase()).join(', then ') || 'no tie-break rules'}.</p></div></div>
      <div className="gen-groups">{tables.map(t => <div key={t.g}><strong>Group {groupLetter(t.g)}</strong>
        <ol>{currentOrder[t.g].map((eid, i) => { const r = t.rows.find(x => x.id === eid); return <li key={eid} className={cx(r?.tied && 'gen-tied', i < (c.settings?.qualifiersPerGroup ?? 0) && 'gen-qualify')}>
          <span>{nameOf(pid.get(eid))}</span><small>{r.wins}W {r.losses}L · {r.framesFor}-{r.framesAgainst}</small>
          {groupsDone && !koFilled && <span className="gen-move">
            <button className="icon-btn" aria-label="Move up" disabled={i === 0} onClick={() => { const a = [...currentOrder[t.g]]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; setOrder({ ...currentOrder, [t.g]: a }); }}><ArrowUp size={12}/></button>
            <button className="icon-btn" aria-label="Move down" disabled={i === currentOrder[t.g].length - 1} onClick={() => { const a = [...currentOrder[t.g]]; [a[i + 1], a[i]] = [a[i], a[i + 1]]; setOrder({ ...currentOrder, [t.g]: a }); }}><ArrowDown size={12}/></button></span>}
        </li>; })}</ol>
        {t.ties.length > 0 && <p className="gen-warning">Tied: {t.ties.map(x => x.map(e => nameOf(pid.get(e))).join(' / ')).join('; ')}</p>}</div>)}</div>
      {!groupsDone && <p className="form-hint">The knockout is filled once every group fixture has an approved result.</p>}
      {groupsDone && !koFilled && <div className="gen-confirm">
        <strong>Send the top {c.settings?.qualifiersPerGroup} of each group to the knockout</strong>
        <p>The tables follow the approved results and your tie-break rules. {anyTies ? 'Some places are tied: put them in the right order and explain how they were decided (e.g. head-to-head or a play-off frame).' : 'Check the order, then confirm.'}</p>
        <label className="form-field"><span>How ties were decided{anyTies ? '' : ' (only if you changed the order)'}</span><textarea className="input" rows={2} maxLength={500} value={note} onChange={e => setNote(e.target.value)}/></label>
        <button className="primary-btn" disabled={!!busy} onClick={() => run('groups', async () => { const r = await setGroupQualifiers(supabase, c.id, currentOrder, note.trim()); setToast(r.ok ? `Knockout filled: ${r.knockoutFixtures} fixture${r.knockoutFixtures === 1 ? '' : 's'} created.` : r.error); if (r.ok) { await onChanged(); await load(); } })}>Confirm tables and fill the knockout</button>
      </div>}
    </section>}

    <Rounds matches={ui} format={c.format} sideName={side} editable={draft} onEdit={(key, patch) => setEdits({ ...edits, [key]: { ...(edits[key] || {}), ...patch } })}
      extra={draft ? null : m => {
        const r = m.row;
        const s = score(r);
        const f = fixtureOf(r);
        return <div className="gen-state">
          {s && <span className="history-score"><b>{s[0]}</b><span>–</span><b>{s[1]}</b></span>}
          <span className={cx('pill', r.state === 'decided' ? 'green-pill' : r.state === 'tied' ? 'warning-pill' : '')}>{r.state === 'scheduled' && !f && !r.challenge_id && !r.match_id ? 'Fixture deleted' : STATE_TEXT[r.state]}</span>
          {f && <button className="text-action" onClick={() => onOpenFixture(r.challenge_id ? 'challenge' : 'team', f.id)}>Open <ArrowRight size={12}/></button>}
          {r.state === 'scheduled' && !r.challenge_id && !r.match_id && <button className="text-action" disabled={!!busy} onClick={() => run('recreate', async () => { const x = await recreateFixture(supabase, r.id); setToast(x.ok ? 'Fixture recreated.' : x.error); if (x.ok) { await onChanged(); await load(); } })}>Recreate fixture</button>}
          {r.state === 'tied' && <div className="gen-edit">
            <select className="select" aria-label="Who goes through" value={tie[r.id]?.winner ?? ''} onChange={e => setTie({ ...tie, [r.id]: { ...tie[r.id], winner: e.target.value } })}>
              <option value="">Who goes through?</option>{[r.home_entry_id, r.away_entry_id].map(eid => <option key={eid} value={pid.get(eid)}>{nameOf(pid.get(eid))}</option>)}</select>
            <input className="input" placeholder="Reason (e.g. won the decider frame)" maxLength={300} value={tie[r.id]?.reason ?? ''} onChange={e => setTie({ ...tie, [r.id]: { ...tie[r.id], reason: e.target.value } })}/>
            <button className="secondary-btn" disabled={!!busy || !tie[r.id]?.winner} onClick={() => run('tie', async () => { const x = await resolveTie(supabase, r.id, tie[r.id].winner, tie[r.id].reason ?? ''); setToast(x.ok ? 'Decision saved.' : x.error); if (x.ok) { await onChanged(); await load(); } })}>Save decision</button>
          </div>}
        </div>;
      }}/>
  </div>;
}
