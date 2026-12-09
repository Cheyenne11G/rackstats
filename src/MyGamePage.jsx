import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowRight, Crown, Flame, Gauge, ImagePlus, Target, Trash2, TrendingUp, Trophy, Zap } from 'lucide-react';
import { fixturesFor, personalTotals, recentForm, splitFixtures, trends } from './myGame.js';
import { resizeImage, sourceFileError, storedAvatarName, uploadAvatar, removeAvatar } from './avatars.js';
import { loadInsights } from './billing.js';

// My Game: the signed-in player's OWN profiles, fixtures, results and
// statistics. Data comes only from my_player_profiles / my_fixtures (scoped to
// the account by the database) — never from league-wide lists.
// Free: fixtures, results, basic statistics, recent form, submitting and
// confirming results (from Match details). Player Premium: Signature Stats and
// head-to-head (get_player_insights, enforced by the database) and advanced trends.
const cx = (...v) => v.filter(Boolean).join(' ');
const fmt = d => (d ? new Date(d).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short' }) : 'Date TBC');
const fmtTime = d => (d ? new Date(d).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
const monthName = key => new Date(`${key}-01T00:00:00`).toLocaleDateString('en-ZA', { month: 'short', year: 'numeric' });

function Stat({ label, value, icon: Icon, accent, sub }) {
  return <div className="stat-card"><div className="stat-top"><span>{label}</span>{Icon && <Icon size={16}/>}</div><strong className={accent ? 'green' : ''}>{value}</strong>{sub && <small>{sub}</small>}</div>;
}
function Form({ form }) {
  return form.length ? <div className="form-strip">{form.map((f, i) => <span key={i} className={f === 'W' ? 'form-win' : 'form-loss'}>{f}</span>)}</div> : <span className="muted-copy">No results yet</span>;
}

export default function MyGamePage({ supabase, myGame, reload, billing, avatar, avatarUrl, onAvatarChanged, onOpenFixture, onSeePlans, setToast, displayName }) {
  const [leagueId, setLeagueId] = useState(null);
  const [busy, setBusy] = useState('');
  const [insights, setInsights] = useState({ key: null, state: 'idle', data: null, error: null });
  const fileRef = useRef(null);
  const premium = billing?.status?.entitlements?.player_premium === true;
  const profiles = myGame.status === 'ready' ? myGame.profiles : [];
  const allFixtures = myGame.status === 'ready' ? myGame.fixtures : [];

  useEffect(() => {
    if (leagueId && !profiles.some(p => p.leagueId === leagueId)) setLeagueId(null);
  }, [leagueId, profiles]);

  const shownProfiles = leagueId ? profiles.filter(p => p.leagueId === leagueId) : profiles;
  const fixtures = fixturesFor(allFixtures, leagueId);
  const { upcoming, results } = useMemo(() => splitFixtures(fixtures), [fixtures]);
  const totals = personalTotals(shownProfiles);
  const form = recentForm(fixtures, 5);
  const trend = useMemo(() => (premium ? trends(fixtures) : null), [premium, fixtures]);
  // Signature Stats and head-to-head are per league profile.
  const insightProfile = shownProfiles.length === 1 ? shownProfiles[0] : null;

  useEffect(() => {
    if (!premium || !insightProfile) return undefined;
    let cancelled = false;
    const key = insightProfile.playerId;
    setInsights({ key, state: 'loading', data: null, error: null });
    loadInsights(supabase, key).then(r => {
      if (cancelled) return;
      setInsights(r.ok ? { key, state: 'ready', data: r.insights, error: null }
        : { key, state: r.premiumRequired ? 'premium_required' : 'error', data: null, error: r.error });
    });
    return () => { cancelled = true; };
  }, [premium, insightProfile?.playerId, supabase]); // eslint-disable-line react-hooks/exhaustive-deps

  if (myGame.status === 'loading' || myGame.status === 'idle') return <div className="page-stack"><div className="panel"><p className="muted-copy">Loading My Game…</p></div></div>;
  if (myGame.status !== 'ready') {
    return <div className="page-stack"><div className="panel"><p className="muted-copy">{myGame.error}</p>{myGame.status === 'error' && <button className="secondary-btn" onClick={reload}>Try again</button>}</div></div>;
  }
  if (!profiles.length) {
    return <div className="page-stack"><div className="panel"><h3>You're not linked to a player profile yet</h3><p className="muted-copy">Join a league with an invitation code to start your player profile. Organisers can add themselves as a player from the Organiser Hub.</p></div></div>;
  }

  const name = profiles[0]?.name || displayName || 'Player';
  const pictureName = avatar.status === 'ready' ? storedAvatarName(avatar.value) : null;
  const pictureUrl = pictureName ? avatarUrl(pictureName) : null;
  const initials = name.split(' ').map(x => x[0]).slice(0, 2).join('').toUpperCase();

  const choosePicture = async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || busy) return;
    const bad = sourceFileError(file);
    if (bad) { setToast(bad); return; }
    setBusy('picture');
    try {
      const blob = await resizeImage(file);
      const r = await uploadAvatar(supabase, blob);
      if (!r.ok) { setToast(r.error); return; }
      setToast('Profile picture updated');
      await onAvatarChanged();
    } catch (err) {
      setToast(err?.message || 'That picture could not be used.');
    } finally {
      setBusy('');
    }
  };
  const deletePicture = async () => {
    if (busy || !window.confirm('Remove your profile picture from all your leagues?')) return;
    setBusy('remove');
    const r = await removeAvatar(supabase);
    setBusy('');
    setToast(r.ok ? 'Profile picture removed' : r.error);
    if (r.ok) await onAvatarChanged();
  };

  const fixtureRow = f => {
    const finished = f.status === 'Finished';
    return <button type="button" className="history-row open-match" key={`${f.type}:${f.id}:${f.myPlayerId}`} onClick={() => onOpenFixture(f)}>
      <div><strong>{f.type === 'team' ? `Team vs ${f.opponentName}` : `vs ${f.opponentName}`}</strong>
        <small>{fmt(f.date)}{f.date ? ` · ${fmtTime(f.date)}` : ''} · {f.leagueName}{f.venueName ? ` · ${f.venueName}` : ''}{f.type === 'challenge' && f.raceTo ? ` · Race to ${f.raceTo}` : ''}</small></div>
      {finished && f.myScore != null ? <div className="history-score"><b>{f.myScore}</b><span>–</span><b>{f.opponentScore}</b></div> : <div className="history-score"><span>{f.type === 'team' ? 'TEAM' : '1V1'}</span></div>}
      <span className={cx('result-tag', !finished ? 'tag-upcoming' : f.outcome === 'W' ? 'tag-win' : 'tag-loss')}>{!finished ? f.status.toUpperCase() : f.outcome === 'W' ? 'WIN' : f.outcome === 'L' ? 'LOSS' : 'DRAW'}</span>
    </button>;
  };

  const locked = text => <div className="muted-copy">{text} <button className="text-action" onClick={onSeePlans}>See plans <ArrowRight size={13}/></button></div>;
  const x = insights.key === insightProfile?.playerId ? insights.data : null;

  return <div className="page-stack">
    <div className="profile-hero">
      <div className="profile-main">
        <div className="my-avatar-wrap">
          <div className="avatar avatar-lg" style={pictureUrl ? { backgroundImage: `url(${JSON.stringify(pictureUrl)})` } : {}}>{!pictureUrl && initials}</div>
        </div>
        <div>
          <div className="eyebrow">MY GAME</div>
          <h1>{name}</h1>
          <p>{profiles.length === 1 ? `${profiles[0].teamName || 'No team'} · ${profiles[0].leagueName}` : `${profiles.length} leagues`}</p>
          <div className="profile-form"><span>RECENT FORM</span><Form form={form}/></div>
        </div>
      </div>
      {avatar.status === 'ready' && <div className="admin-head-actions">
        <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={choosePicture}/>
        <button className="secondary-btn" disabled={!!busy} onClick={() => fileRef.current?.click()}><ImagePlus size={15}/> {busy === 'picture' ? 'Uploading…' : pictureName ? 'Change picture' : 'Add picture'}</button>
        {pictureName && <button className="secondary-btn" disabled={!!busy} onClick={deletePicture}><Trash2 size={15}/> {busy === 'remove' ? 'Removing…' : 'Remove'}</button>}
      </div>}
    </div>
    {avatar.status === 'ready' && <p className="form-hint">Your picture is shown on your player profiles to members of leagues you play in. JPEG, PNG or WebP; it is resized to 512 px before upload.</p>}

    {profiles.length > 1 && <div className="segmented">
      <button className={leagueId === null ? 'active' : ''} onClick={() => setLeagueId(null)}>All leagues</button>
      {profiles.map(p => <button key={p.playerId} className={leagueId === p.leagueId ? 'active' : ''} onClick={() => setLeagueId(p.leagueId)}>{p.leagueName}</button>)}
    </div>}
    {shownProfiles.some(p => p.archived) && <p className="form-hint">An organiser has archived your profile in {shownProfiles.filter(p => p.archived).map(p => p.leagueName).join(', ')}. Your history is kept.</p>}

    <div className="stat-grid four">
      <Stat label="Win rate" value={`${totals.winRate}%`} icon={Target} accent sub={`${totals.wins} wins from ${totals.played} matches`}/>
      <Stat label="Matches played" value={totals.played} icon={Activity} sub={`${totals.losses} ${totals.losses === 1 ? 'loss' : 'losses'}`}/>
      <Stat label="Frames won" value={totals.framesWon} icon={Trophy} sub={`${totals.framesLost} frames lost`}/>
      <Stat label="Frame difference" value={`${totals.frameDiff > 0 ? '+' : ''}${totals.frameDiff}`} icon={Gauge} accent={totals.frameDiff > 0} sub="Frames won − frames lost"/>
    </div>

    <div className="profile-stats-grid">
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">ON THE CALENDAR</span><h3>My fixtures</h3></div><span className="pill">{upcoming.length}</span></div>
        <div className="history-list">{upcoming.length ? upcoming.slice(0, 8).map(fixtureRow) : <p className="muted-copy">No upcoming fixtures.</p>}</div></section>
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">RECENT ACTION</span><h3>My results</h3></div><span className="pill">{results.length}</span></div>
        <div className="history-list">{results.length ? results.slice(0, 8).map(fixtureRow) : <p className="muted-copy">No results yet.</p>}</div>
        <p className="form-hint">Open a fixture to submit or confirm its result.</p></section>
    </div>

    <section className="panel"><div className="admin-head"><div><span className="eyebrow">PLAYER PREMIUM</span><h3>Signature Stats</h3></div><Crown size={18}/></div>
      {!premium ? locked('Unlock Signature Stats — golden breaks, run-outs, break and pot success rates — with Player Premium.')
        : !insightProfile ? <p className="muted-copy">Signature Stats are kept per league. Choose a league above.</p>
        : insights.state === 'premium_required' ? locked('Player Premium is required to view Signature Stats.')
        : insights.state === 'error' ? <p className="muted-copy">{insights.error}</p>
        : !x ? <p className="muted-copy">Loading Signature Stats…</p>
        : <div className="signature-grid">
            <Stat label="Golden breaks" value={x.golden_breaks} icon={Crown} accent/>
            <Stat label="Run out BnF" value={x.run_out_bnf} icon={Flame}/>
            <Stat label="Successful breaks" value={x.successful_breaks} icon={Zap} accent sub={x.break_success_pct == null ? 'No breaks yet' : `${x.break_success_pct}% success`}/>
            <Stat label="Pots made" value={x.pots_made} icon={Target} accent sub={x.pot_success_pct == null ? 'No shots yet' : `${x.pot_success_pct}% of shots`}/>
            <Stat label="Frames per match" value={x.frames_per_match ?? '—'} icon={Activity}/>
            <Stat label="Frame win rate" value={x.frame_win_pct == null ? '—' : `${x.frame_win_pct}%`} icon={Gauge}/>
          </div>}
    </section>

    <div className="profile-stats-grid">
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">PLAYER PREMIUM</span><h3>Head-to-head</h3></div></div>
        {!premium ? locked('See your record against every 1v1 opponent with Player Premium.')
          : !insightProfile ? <p className="muted-copy">Head-to-head records are kept per league. Choose a league above.</p>
          : !x ? <p className="muted-copy">{insights.state === 'error' ? insights.error : 'Loading…'}</p>
          : (x.head_to_head || []).length ? <div className="history-list">{x.head_to_head.map(h => <div className="history-row" key={h.opponent}><div><strong>{h.opponent}</strong><small>{h.played} played</small></div><div className="history-score"><b>{h.wins}</b><span>–</span><b>{h.losses}</b></div><span className={cx('result-tag', h.wins >= h.losses ? 'tag-win' : 'tag-loss')}>{h.wins >= h.losses ? 'AHEAD' : 'BEHIND'}</span></div>)}</div>
          : <p className="muted-copy">No finished 1v1 matches yet.</p>}
      </section>
      <section className="panel"><div className="admin-head"><div><span className="eyebrow">PLAYER PREMIUM</span><h3>Trends</h3></div><TrendingUp size={18}/></div>
        {!premium ? locked('Track your win rate by month, streaks and recent change with Player Premium.')
          : !trend.months.length ? <p className="muted-copy">Trends appear once you have finished matches.</p>
          : <>
              <div className="stat-grid four">
                <Stat label="Last 10" value={trend.last10WinRate == null ? '—' : `${trend.last10WinRate}%`} icon={Target} accent sub={trend.change == null ? 'Win rate' : `${trend.change >= 0 ? '+' : ''}${trend.change} pts vs previous 10`}/>
                <Stat label="Current streak" value={trend.currentStreak.length ? `${trend.currentStreak.length}${trend.currentStreak.kind}` : '—'} icon={Flame}/>
                <Stat label="Best win streak" value={trend.longestWinStreak} icon={Trophy}/>
              </div>
              <div className="history-list">{[...trend.months].reverse().slice(0, 6).map(m => <div className="history-row" key={m.month}><div><strong>{monthName(m.month)}</strong><small>{m.played} played · frames {m.framesFor}–{m.framesAgainst}</small></div><div className="history-score"><b>{m.winRate}%</b></div><span className={cx('result-tag', m.winRate >= 50 ? 'tag-win' : 'tag-loss')}>{m.wins}W</span></div>)}</div>
            </>}
      </section>
    </div>
  </div>;
}
