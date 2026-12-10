import React, { useState } from 'react';
import { ArrowRight, Award, CalendarDays, ClipboardCheck, FileUp, GitBranch, Settings, ShieldCheck, UserPlus, Users } from 'lucide-react';
import { addMeAsPlayer, playerNameError } from './myGame.js';
import { PLAN_COPY } from './billing.js';

// Organiser Hub: the leagues this account owns or organises (from
// organiser_hub_summary, scoped by the database), shortcuts into each
// league's management tabs, organiser details and the organiser plan.
// Management itself is the existing league Admin page; every action is still
// enforced by RLS and the database functions.
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);

function Count({ label, value, warn }) {
  return <div className="stat-card"><div className="stat-top"><span>{label}</span></div><strong className={warn ? 'red' : ''}>{value}</strong></div>;
}

export default function OrganiserHub({ supabase, hub, reload, billing, user, onManage, onOpenTool, onCreateLeague, onMembership, onAddedAsPlayer, setToast }) {
  const [adding, setAdding] = useState(null);   // { leagueId, name, duplicate, busy, error }
  const ent = billing?.status?.entitlements;
  const plan = ent?.organiser_plan;
  const planLabel = PLAN_COPY[plan]?.label ?? 'Organiser Free';
  const accountName = String(user?.user_metadata?.full_name || '').trim();

  if (hub.status === 'loading' || hub.status === 'idle') return <div className="page-stack"><div className="panel"><p className="muted-copy">Loading your leagues…</p></div></div>;
  if (hub.status !== 'ready') {
    return <div className="page-stack"><div className="panel"><p className="muted-copy">{hub.error}</p>{hub.status === 'error' && <button className="secondary-btn" onClick={reload}>Try again</button>}</div></div>;
  }

  const submitAdd = async allowSimilar => {
    const bad = playerNameError(adding.name);
    if (bad) { setAdding(a => ({ ...a, error: bad })); return; }
    setAdding(a => ({ ...a, busy: true, error: '' }));
    const r = await addMeAsPlayer(supabase, { leagueId: adding.leagueId, name: adding.name.trim(), allowSimilar });
    if (!r.ok) {
      setAdding(a => ({ ...a, busy: false, duplicate: r.possibleDuplicate, error: r.error }));
      return;
    }
    setAdding(null);
    setToast('You are now a player in this league');
    await onAddedAsPlayer(adding.leagueId);
  };

  return <div className="page-stack">
    <div className="section-title"><div><span className="eyebrow">ORGANISER HUB</span><h2>Your leagues</h2><p>Leagues you own or organise, with what needs your attention.</p></div>
      <button className="primary-btn" onClick={onCreateLeague}>+ Create league</button></div>

    <div className="profile-stats-grid">
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">ORGANISER</span><h3>Your details</h3></div><ShieldCheck size={18}/></div>
        <div className="settings-line"><span>Name</span><strong>{accountName || 'Not set'}</strong></div>
        <div className="settings-line"><span>Email</span><strong>{user?.email || '—'}</strong></div>
        <p className="form-hint">Only you can see your email here.</p>
      </section>
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">SUBSCRIPTION</span><h3>{planLabel}</h3></div><Award size={18}/></div>
        {ent ? <div className="settings-line"><span>Leagues you own</span><strong>{ent.owned_leagues} of {ent.league_limit ?? 'unlimited'}</strong></div> : <p className="muted-copy">Loading your plan…</p>}
        <button className="text-action" onClick={onMembership}>Manage organiser plan <ArrowRight size={13}/></button>
      </section>
    </div>

    {!hub.leagues.length && <div className="panel"><p className="muted-copy">You don't own or organise a league yet.</p></div>}
    {hub.leagues.map(l => {
      const openResults = l.resultsPendingConfirmation + l.resultsConfirmed + l.resultsDisputed;
      const total = l.fixturesUpcoming + l.fixturesFinished;
      return <section className="panel" key={l.leagueId}>
        <div className="admin-head"><div><span className="eyebrow">{l.role === 'owner' ? 'OWNER' : 'ORGANISER'} · {l.season || 'Current season'}</span><h3>{l.name}</h3></div>
          <div className="admin-head-actions">
            {l.resultsConfirmed + l.resultsDisputed > 0 && <span className="pill warning-pill">{l.resultsConfirmed + l.resultsDisputed} to review</span>}
            <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Awaiting review')}><ClipboardCheck size={15}/> Review results</button>
          </div></div>
        <div className="stat-grid four">
          <Count label="Awaiting approval" value={l.resultsConfirmed} warn={l.resultsConfirmed > 0}/>
          <Count label="Disputed" value={l.resultsDisputed} warn={l.resultsDisputed > 0}/>
          <Count label="Awaiting confirmation" value={l.resultsPendingConfirmation}/>
          <Count label="Upcoming fixtures" value={l.fixturesUpcoming}/>
        </div>
        <div className="settings-line"><span>League insights</span><strong>{l.fixturesFinished} of {total} fixtures played ({pct(l.fixturesFinished, total)}%) · {openResults} open result{openResults === 1 ? '' : 's'} · {l.playersActive} active player{l.playersActive === 1 ? '' : 's'}{l.playersArchived ? `, ${l.playersArchived} archived` : ''} · {l.teams} team{l.teams === 1 ? '' : 's'} · {l.members} member{l.members === 1 ? '' : 's'}</strong></div>
        <div className="admin-head-actions">
          <button className="secondary-btn" onClick={() => onOpenTool(l.leagueId, 'generator')}><GitBranch size={15}/> Fixture generator</button>
          <button className="secondary-btn" onClick={() => onOpenTool(l.leagueId, 'imports')}><FileUp size={15}/> Import &amp; documents</button>
          <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Matches')}><CalendarDays size={15}/> Fixtures</button>
          <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Players')}><Users size={15}/> Players</button>
          <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Teams')}><Users size={15}/> Teams</button>
          <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Members')}><Users size={15}/> Members</button>
          <button className="secondary-btn" onClick={() => onManage(l.leagueId, 'Settings')}><Settings size={15}/> Settings</button>
          {!l.iPlayHere && <button className="secondary-btn" onClick={() => setAdding({ leagueId: l.leagueId, name: accountName, duplicate: false, busy: false, error: '' })}><UserPlus size={15}/> Add me as a player</button>}
        </div>
        {adding?.leagueId === l.leagueId && <div className="form-grid">
          <label className="form-field"><span>Your player name</span>
            <input className="input" value={adding.name} maxLength={80} onChange={e => setAdding(a => ({ ...a, name: e.target.value, duplicate: false, error: '' }))}/></label>
          <p className="form-hint">This creates your own player profile in {l.name}, linked to your account, so you can play and appear in My Game. Your organiser role does not change, and you cannot review results of fixtures you play in.</p>
          {adding.error && <p className="form-hint" role="alert"><strong>{adding.error}</strong></p>}
          <div className="admin-head-actions">
            <button className="secondary-btn" disabled={adding.busy} onClick={() => setAdding(null)}>Cancel</button>
            {adding.duplicate
              ? <button className="primary-btn" disabled={adding.busy} onClick={() => submitAdd(true)}>That's not me — create my profile</button>
              : <button className="primary-btn" disabled={adding.busy} onClick={() => submitAdd(false)}>{adding.busy ? 'Adding…' : 'Add me as a player'}</button>}
          </div>
        </div>}
      </section>;
    })}
  </div>;
}
