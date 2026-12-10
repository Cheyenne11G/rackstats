import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, ArrowDownRight, ArrowRight, ArrowUpRight, Award, Bell, CalendarDays,
  Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Clock3, Crown,
  Download, Flame, Gauge, LayoutDashboard, ListOrdered, MapPin, Menu, Plus,
  Search, Settings, ShieldCheck, Swords, Table2, Target, Trophy, UserRound,
  Users, X, Zap, ImagePlus, SlidersHorizontal, Pencil, Trash2, Play, Flag,
  CalendarPlus, Share2, Mail, CheckCircle2, Archive, GitBranch, FileUp
} from 'lucide-react';
import { supabase, supabaseEnv } from './supabase';
import { canViewLeagueMembers, canManageLeagueMembers, canManageFixtures } from './permissions.js';
import { FIXTURE_STATUSES, toDateTimeLocal, mapMatchRow, mapChallengeRow, buildFixtureWrite, fixtureSelectOptions, fixtureVenueOptions } from './fixtures.js';
import { createResultsLoader, fixtureResults, resultDetailKey, awaitingReview, IDLE_RESULTS, IDLE_RESULT_DETAIL } from './results.js';
import { respondToMatchResult, canRespondTo, waitingSides, disputeReasonError, OPPOSING_SIDE_NOTE } from './resultResponses.js';
import { buildResultSubmission, submitMatchResult, submissionAvailability, teamRoster, teamScore } from './resultSubmission.js';
import { approveResult, overrideApproveResult, rejectResult, reviewActions, reviewReasonError, REVIEW_PARTICIPANT_NOTE, OWN_IMPORT_OVERRIDE_NOTE } from './resultReview.js';
import { loadMyImportSubmissions } from './importedResults.js';
import { mapPlayerRow, createPlayerLoader, isArchived, activePlayers, visiblePlayers, archivedPlayerIds, playerOptions, leaguePlayers, resolvePlayerTeam, NO_TEAM_OPTION } from './players.js';
import { approvedChallengeResults, playerStandings, teamStandings } from './standings.js';
import MembershipPage from './MembershipPage.jsx';
import MyGamePage from './MyGamePage.jsx';
import OrganiserHub from './OrganiserHub.jsx';
import FixtureGenerator from './FixtureGenerator.jsx';
import ImportCenter from './ImportCenter.jsx';
import { loadPdfjs } from './pdfLoader.js';
import { loadMyGame, loadHubSummary, sidebarGroups, organisesAnyLeague } from './myGame.js';
import { createAvatarUrlCache, loadMyAvatar, storedAvatarName } from './avatars.js';
import { loadBilling, loadInsights, takeBillingReturn } from './billing.js';
import { OPENING_STAT_KEYS, fetchOpeningStats, setOpeningStats, archivePlayer, restorePlayer, openingStatsReasonError, archiveReasonError, restoreReasonError } from './playerAdmin.js';

const initial = {
  league: "Leonardo's Guest House League",
  leagues: [
    {id:'l1', name:"Leonardo's Guest House League", season:'2026 Season'},
    {id:'l2', name:'Johannesburg 8-Ball Series', season:'2026 Season'}
  ],
  teams: [
    {id:'t1',name:'Black Aces',leagueId:'l1',players:['p1','p2','p3'],played:8,wins:6,losses:2,points:18},
    {id:'t2',name:'Cue Masters',leagueId:'l1',players:['p4','p5','p6'],played:8,wins:5,losses:3,points:15},
    {id:'t3',name:'Break Point',leagueId:'l1',players:['p7','p8','p9'],played:7,wins:4,losses:3,points:12},
    {id:'t4',name:'Pocket Rockets',leagueId:'l1',players:['p10','p11','p12'],played:7,wins:3,losses:4,points:9},
    {id:'t5',name:'The Bankers',leagueId:'l1',players:['p13','p14','p15'],played:8,wins:2,losses:6,points:6},
    {id:'t6',name:'Corner Kings',leagueId:'l2',players:['p16','p17','p18'],played:3,wins:2,losses:1,points:6}
  ],
  players: [
    {id:'p1',name:'Craig Padayachee',teamId:'t1',rank:1,played:23,wins:17,losses:6,framesWon:91,framesLost:54,goldenBreaks:2,runOutBnF:7,dryBreaks:6,successfulBreaks:17,potsMade:384,shotsTaken:502,email:'',avatar:'',form:['W','W','L','W','W']},
    {id:'p2',name:'Leonard Peters',teamId:'t1',rank:2,played:19,wins:13,losses:6,framesWon:74,framesLost:51,goldenBreaks:1,runOutBnF:5,dryBreaks:5,successfulBreaks:14,potsMade:305,shotsTaken:421,email:'',avatar:'',form:['W','L','W','W','L']},
    {id:'p3',name:'Lance Pillay',teamId:'t1',rank:3,played:21,wins:14,losses:7,framesWon:80,framesLost:58,goldenBreaks:0,runOutBnF:4,dryBreaks:8,successfulBreaks:13,potsMade:329,shotsTaken:462,email:'',avatar:'',form:['W','W','W','L','W']},
    {id:'p4',name:'Oscar Peters',teamId:'t2',rank:4,played:20,wins:12,losses:8,framesWon:70,framesLost:62,goldenBreaks:1,runOutBnF:3,dryBreaks:7,successfulBreaks:12,potsMade:288,shotsTaken:415,email:'',avatar:'',form:['L','W','W','L','W']},
    {id:'p5',name:'Jeremy Gout',teamId:'t2',rank:5,played:17,wins:10,losses:7,framesWon:62,framesLost:50,goldenBreaks:0,runOutBnF:2,dryBreaks:5,successfulBreaks:11,potsMade:241,shotsTaken:360,email:'',avatar:'',form:['W','L','W','W','L']},
    {id:'p6',name:'Wayne Predator',teamId:'t2',rank:6,played:18,wins:9,losses:9,framesWon:59,framesLost:58,goldenBreaks:0,runOutBnF:2,dryBreaks:9,successfulBreaks:9,potsMade:233,shotsTaken:351,email:'',avatar:'',form:['L','W','L','W','L']},
    {id:'p7',name:'Ben Ortiz',teamId:'t3',rank:7,played:16,wins:9,losses:7,framesWon:55,framesLost:49,goldenBreaks:1,runOutBnF:3,dryBreaks:4,successfulBreaks:12,potsMade:220,shotsTaken:322,email:'',avatar:'',form:['W','W','L','W','L']},
    {id:'p8',name:'Miguel Pillay',teamId:'t3',rank:8,played:12,wins:7,losses:5,framesWon:41,framesLost:35,goldenBreaks:0,runOutBnF:1,dryBreaks:4,successfulBreaks:8,potsMade:161,shotsTaken:237,email:'',avatar:'',form:['W','L','W','W','L']},
    {id:'p9',name:'Thabo Mokoena',teamId:'t3',rank:9,played:11,wins:6,losses:5,framesWon:38,framesLost:36,goldenBreaks:0,runOutBnF:1,dryBreaks:3,successfulBreaks:7,potsMade:143,shotsTaken:211,email:'',avatar:'',form:['L','W','W','L','W']},
    {id:'p10',name:'Generic Player 10',teamId:'t4',rank:10,played:7,wins:3,losses:4,framesWon:21,framesLost:24,goldenBreaks:0,runOutBnF:0,dryBreaks:3,successfulBreaks:4,potsMade:77,shotsTaken:124,email:'',avatar:'',form:['L','W','L','W','L']},
    {id:'p11',name:'Generic Player 11',teamId:'t4',rank:11,played:6,wins:3,losses:3,framesWon:18,framesLost:17,goldenBreaks:0,runOutBnF:0,dryBreaks:2,successfulBreaks:4,potsMade:68,shotsTaken:105,email:'',avatar:'',form:['W','L','W','L','W']},
    {id:'p12',name:'Generic Player 12',teamId:'t4',rank:12,played:5,wins:2,losses:3,framesWon:14,framesLost:17,goldenBreaks:0,runOutBnF:0,dryBreaks:3,successfulBreaks:2,potsMade:52,shotsTaken:86,email:'',avatar:'',form:['L','L','W','W','L']},
    {id:'p13',name:'Generic Player 13',teamId:'t5',rank:13,played:8,wins:2,losses:6,framesWon:23,framesLost:37,goldenBreaks:0,runOutBnF:0,dryBreaks:4,successfulBreaks:2,potsMade:73,shotsTaken:139,email:'',avatar:'',form:['L','W','L','L','L']},
    {id:'p14',name:'Generic Player 14',teamId:'t5',rank:14,played:8,wins:2,losses:6,framesWon:20,framesLost:36,goldenBreaks:0,runOutBnF:0,dryBreaks:4,successfulBreaks:2,potsMade:64,shotsTaken:129,email:'',avatar:'',form:['L','L','W','L','L']},
    {id:'p15',name:'Generic Player 15',teamId:'t5',rank:15,played:6,wins:1,losses:5,framesWon:13,framesLost:29,goldenBreaks:0,runOutBnF:0,dryBreaks:3,successfulBreaks:1,potsMade:43,shotsTaken:93,email:'',avatar:'',form:['L','L','L','W','L']},
    {id:'p16',name:'Generic Player 16',teamId:'t6',rank:16,played:3,wins:2,losses:1,framesWon:11,framesLost:7,goldenBreaks:0,runOutBnF:1,dryBreaks:0,successfulBreaks:3,potsMade:42,shotsTaken:62,email:'',avatar:'',form:['W','L','W']},
    {id:'p17',name:'Generic Player 17',teamId:'t6',rank:17,played:3,wins:1,losses:2,framesWon:7,framesLost:9,goldenBreaks:0,runOutBnF:0,dryBreaks:1,successfulBreaks:1,potsMade:25,shotsTaken:44,email:'',avatar:'',form:['L','W','L']},
    {id:'p18',name:'Generic Player 18',teamId:'t6',rank:18,played:2,wins:1,losses:1,framesWon:5,framesLost:5,goldenBreaks:0,runOutBnF:0,dryBreaks:1,successfulBreaks:1,potsMade:20,shotsTaken:31,email:'',avatar:'',form:['W','L']}
  ],
  venues:[{id:'v1',name:"Leonardo's Guest House",location:'Johannesburg',tables:4},{id:'v2',name:'Nine Yards Club',location:'Rosebank',tables:3},{id:'v3',name:'The Break Room',location:'Sandton',tables:5}],
  matches:[
    {id:'m1',leagueId:'l1',date:'2026-10-24T18:00',homeId:'t1',awayId:'t2',homeScore:0,awayScore:0,venueId:'v1',table:1,status:'Upcoming',queue:1,type:'team',note:'League fixture'},
    {id:'m2',leagueId:'l1',date:'2026-10-24T19:30',homeId:'t3',awayId:'t4',homeScore:0,awayScore:0,venueId:'v1',table:1,status:'Upcoming',queue:2,type:'team',note:'League fixture'},
    {id:'m3',leagueId:'l1',date:'2026-10-21T18:00',homeId:'t1',awayId:'t3',homeScore:5,awayScore:3,venueId:'v1',table:1,status:'Finished',queue:0,type:'team',note:'League fixture'},
    {id:'m4',leagueId:'l1',date:'2026-10-20T19:00',homeId:'t2',awayId:'t5',homeScore:4,awayScore:5,venueId:'v2',table:2,status:'Finished',queue:0,type:'team',note:'League fixture'},
    {id:'m5',leagueId:'l1',date:'2026-10-23T20:00',homeId:'t1',awayId:'t4',homeScore:0,awayScore:0,venueId:'v1',table:2,status:'Upcoming',queue:1,type:'team',note:'League fixture'},
    {id:'m6',leagueId:'l1',date:'2026-10-22T19:30',homeId:'t2',awayId:'t3',homeScore:0,awayScore:0,venueId:'v2',table:1,status:'In Progress',queue:1,type:'team',note:'League fixture'}
  ],
  challenges:[
    {id:'c1',leagueId:'l1',date:'2026-10-23T18:30',playerAId:'p1',playerBId:'p8',scoreA:0,scoreB:0,raceTo:5,status:'Upcoming',venueId:'v1',table:3,queue:1},
    {id:'c2',leagueId:'l1',date:'2026-10-24T20:00',playerAId:'p2',playerBId:'p4',scoreA:0,scoreB:0,raceTo:7,status:'Upcoming',venueId:'v1',table:3,queue:2},
    {id:'c3',leagueId:'l1',date:'2026-10-19T18:00',playerAId:'p3',playerBId:'p5',scoreA:5,scoreB:3,raceTo:5,status:'Finished',venueId:'v2',table:2,queue:0},
    {id:'c4',leagueId:'l1',date:'2026-10-21T19:00',playerAId:'p7',playerBId:'p6',scoreA:4,scoreB:5,raceTo:5,status:'Finished',venueId:'v1',table:4,queue:0},
    {id:'c5',leagueId:'l1',date:'2026-10-25T18:30',playerAId:'p8',playerBId:'p1',scoreA:0,scoreB:0,raceTo:5,status:'Upcoming',venueId:'v3',table:1,queue:1}
  ]
};

const emptyData = {
  league: '',
  leagues: [],
  teams: [],
  players: [],
  venues: [],
  matches: [],
  challenges: []
};

// League-scoped collections. Cleared before every league load so that data
// from a previous league can never be shown while (or after) another loads.
const emptyLeagueData = {
  teams: [],
  players: [],
  venues: [],
  matches: [],
  challenges: []
};

// Only the user's last active league ID is remembered locally, as a preference.
// It is always validated against the leagues returned by Supabase.
const activeLeagueKey = userId => `rackstats-active-league:${userId}`;
const readStoredLeague = userId => {
  try { return localStorage.getItem(activeLeagueKey(userId)) || ''; } catch { return ''; }
};
const writeStoredLeague = (userId, leagueId) => {
  try { localStorage.setItem(activeLeagueKey(userId), leagueId); } catch {}
};

// Supabase IDs are UUIDs. Locally generated uid() values (e.g. "b343xz6") are not,
// and must never be sent to Supabase as a league_id.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID_PATTERN.test(value);

const toUiLeagues = leagues => (leagues ?? []).map(league => ({
  id: league.id,
  name: league.name,
  season: league.season,
  inviteCode: league.invite_code,
  role: league.role
}));

// Sidebar items, shown in groups by sidebarGroups (src/myGame.js):
// MY GAME · LEAGUE · ORGANISER HUB · ACCOUNT.
const NAV = [
  {id:'my-game',label:'My Game',icon:UserRound},
  {id:'hub',label:'Hub overview',icon:ShieldCheck},
  {id:'generator',label:'Fixture generator',icon:GitBranch},
  {id:'imports',label:'Import & documents',icon:FileUp},
  {id:'home',label:'Overview',icon:LayoutDashboard},
  {id:'matches',label:'Matches',icon:CalendarDays},
  {id:'table',label:'League table',icon:Trophy},
  {id:'players',label:'Players',icon:Users},
  {id:'night',label:'Match night',icon:Table2},
  {id:'membership',label:'Membership',icon:Award},
  {id:'admin',label:'Manage league',icon:Settings}
];
const NAV_BY_ID = Object.fromEntries(NAV.map(n=>[n.id,n]));
const fmtDate = d => new Date(d).toLocaleDateString('en-ZA',{day:'2-digit',month:'short'});
const fmtTime = d => new Date(d).toLocaleTimeString('en-ZA',{hour:'2-digit',minute:'2-digit',hour12:false});
const fmtFull = d => new Date(d).toLocaleString('en-ZA',{weekday:'short',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',hour12:false});
const uid = () => Math.random().toString(36).slice(2,9);
const percent = (a,b) => b ? Math.round(a/b*100) : 0;
const cx = (...v) => v.filter(Boolean).join(' ');

async function loadUserLeagues(userId) {
  const { data: ownedLeagues, error: ownedError } = await supabase
    .from('leagues')
    .select('id, name, season, legacy_id, invite_code')
    .eq('user_id', userId);

  if (ownedError) throw ownedError;

  const { data: memberships, error: membershipError } = await supabase
    .from('league_members')
    .select('league_id, role, leagues(id, name, season, legacy_id, invite_code)')
    .eq('user_id', userId);

  if (membershipError) throw membershipError;

  const ownedWithRole = (ownedLeagues ?? []).map(league => ({
    ...league,
    role: 'owner'
  }));

  const joinedLeagues = (memberships ?? [])
    .filter(membership => membership.leagues)
    .map(membership => ({
      ...membership.leagues,
      role: membership.role
    }));

  return Array.from(
    new Map(
      [...ownedWithRole, ...joinedLeagues].map(league => [
        league.id,
        league
      ])
    ).values()
  );
}

// Players are read with explicit columns (src/players.js). The loader picks
// the columns for this environment once per session: archived_at where it is
// readable (Staging after 0011); on Live only, a missing archived_at column
// falls back to the base columns. Never '*', never the archive reason.
const playerLoader = createPlayerLoader({ appEnv: supabaseEnv.appEnv });

// Reads a numeric form value. A blank or invalid value keeps `fallback`
// (the existing value when editing), so stats are never silently reset to 0.
const numOr = (value, fallback = 0) => {
  if (value === undefined || value === null || String(value).trim() === '') return Number(fallback) || 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : (Number(fallback) || 0);
};

async function loadLeagueData(leagueId){
  const [playersResult,teamsResult,venuesResult,matchesResult,challengesResult] = await Promise.all([
    playerLoader.load(supabase,leagueId),
    supabase.from('teams').select('*').eq('league_id',leagueId),
    supabase.from('venues').select('*').eq('league_id',leagueId),
    supabase.from('matches').select('*').eq('league_id',leagueId),
    supabase.from('challenges').select('*').eq('league_id',leagueId)
  ]);

  const results = [
    playersResult,
    teamsResult,
    venuesResult,
    matchesResult,
    challengesResult
  ];

  const failed = results.find(result=>result.error);

  if(failed){
    throw failed.error;
  }

  const players = (playersResult.data||[]).map(mapPlayerRow);

  const teams = (teamsResult.data||[]).map(row=>({
    id:row.id,
    name:row.name||'',
    leagueId:row.league_id,
    players:players.filter(player=>player.teamId===row.id).map(player=>player.id),
    played:Number(row.played)||0,
    wins:Number(row.wins)||0,
    losses:Number(row.losses)||0,
    points:Number(row.points)||0
  }));

  const venues = (venuesResult.data||[]).map(row=>({
    id:row.id,
    name:row.name||'',
    leagueId:row.league_id,
    location:row.location||'',
    tables:Number(row.tables)||0
  }));

  // Mapping lives in src/fixtures.js (shared with Add/Edit fixture and the tests).
  const matches = (matchesResult.data||[]).map(row=>mapMatchRow(row,teams));
  const challenges = (challengesResult.data||[]).map(mapChallengeRow);

  return {
    players,
    teams,
    venues,
    matches,
    challenges
  };
}

// Defined at module level (not inside RackStats): a component created during
// render gets a new identity every render, so React would rebuild the dialog
// and its uncontrolled form fields would lose what the user entered.
function Modal({title,children,onClose,wide=false}){return <div className="modal-backdrop" onMouseDown={e=>e.target===e.currentTarget&&onClose()}><div className={cx('modal',wide&&'modal-wide')}><div className="modal-head"><h3>{title}</h3><button className="icon-btn" onClick={onClose}><X size={18}/></button></div>{children}</div></div>}

export default function RackStats(){
  // Application data always comes from Supabase. It is never read from or written to localStorage.
  const [data,setData] = useState(emptyData);
  const [authChecking,setAuthChecking] = useState(true);
  const [workspaceLoading,setWorkspaceLoading] = useState(false);
  const [workspaceError,setWorkspaceError] = useState('');
  const [workspaceUserId,setWorkspaceUserId] = useState('');
  const [leagueLoading,setLeagueLoading] = useState(false);
  const [leagueError,setLeagueError] = useState('');
  const workspaceRequestRef = useRef(0);
  const leagueRequestRef = useRef(0);
  const creatingLeagueRef = useRef(false);
  const savingPlayerRef = useRef(false);
  const savingFixtureRef = useRef(false);
 const [page,setPage] = useState('signup');
const [leagueSetupMode, setLeagueSetupMode] = useState('choose');
const [leagueName, setLeagueName] = useState('');
const [inviteCode, setInviteCode] = useState('');
const [authMode,setAuthMode] = useState('signup');
const [user, setUser] = useState(null);
// Plans and prices from the database (src/billing.js). null = loading.
const [billing, setBilling] = useState(null);
const [billingReturn, setBillingReturn] = useState(() => (typeof window === 'undefined' ? null : takeBillingReturn(window)));
const billingRequestRef = useRef(0);
// Player Premium insights for the open profile (server-enforced RPC).
const [insights, setInsights] = useState({ playerId: null, state: 'idle', data: null, error: null });
// My Game / Organiser Hub (src/myGame.js) and the account's profile picture
// (src/avatars.js). All scoped to the signed-in account by the database.
const [myGame, setMyGame] = useState({ status: 'idle', profiles: [], fixtures: [], error: null });
const [hub, setHub] = useState({ status: 'idle', leagues: [], error: null });
const [myAvatar, setMyAvatar] = useState({ status: 'idle', value: null });
const [avatarVersion, setAvatarVersion] = useState(0);
const [pendingFixture, setPendingFixture] = useState(null);
// Fixture generator: a race-to suggested from a rules PDF, and a competition to open.
const [generatorPrefill, setGeneratorPrefill] = useState(null);
const [generatorKey, setGeneratorKey] = useState(0);
const myGameRequestRef = useRef(0);
const hubRequestRef = useRef(0);
const avatarUrlsRef = useRef(null);
if (!avatarUrlsRef.current) avatarUrlsRef.current = createAvatarUrlCache(supabase);
const [currentRole, setCurrentRole] = useState(null);
const [leagueMembers, setLeagueMembers] = useState([]);
const [dataLoading, setDataLoading] = useState(false);
const [loginEmail, setLoginEmail] = useState('');
const [loginPassword, setLoginPassword] = useState('');
const [authLoading, setAuthLoading] = useState(false);
const [signupName,setSignupName] = useState('');
const [signupEmail,setSignupEmail] = useState('');
const [signupPassword,setSignupPassword] = useState('');
const [signupCode,setSignupCode] = useState('');
  const [activeLeague,setActiveLeague] = useState('');
  const [selectedPlayer,setSelectedPlayer] = useState(null);
  const [selectedMatch,setSelectedMatch] = useState(null);
  // Where Match details' back button goes: null → Matches, 'review' → Admin › Awaiting review.
  const [detailReturn,setDetailReturn] = useState(null);
  const [search,setSearch] = useState('');
  const [matchMode,setMatchMode] = useState('team');
  const [matchTab,setMatchTab] = useState('Upcoming');
  const [adminTab,setAdminTab] = useState('Matches');
  const [venueFilter,setVenueFilter] = useState('v1');
  const [modal,setModal] = useState(null);
  const [toast,setToast] = useState('');
  const [mobileMenu,setMobileMenu] = useState(false);
  const [sortMode,setSortMode] = useState('points');
  const [tableMode,setTableMode] = useState('');
  // Open import versions this organiser submitted (0020): their override is hidden, as the database refuses it.
  const [myImportSubs,setMyImportSubs] = useState(()=>new Set());
  // Shared "Show archived" toggle (Players directory and Admin › Players); off by default.
  const [showArchived,setShowArchived] = useState(false);
  // Opening stats / archive / restore (src/playerAdmin.js): one action at a time.
  const playerAdminRef = useRef(false);
  const [playerAdminBusy,setPlayerAdminBusy] = useState(false);
  const openingStatsRequestRef = useRef(0);
  // Results (read-only, src/results.js). Kept separate from league loading: a
  // results failure never blocks league data, and stale responses are ignored.
  const [resultsState,setResultsState] = useState(IDLE_RESULTS);
  const [resultDetail,setResultDetail] = useState(IDLE_RESULT_DETAIL);
  const resultsLoaderRef = useRef(null);
  if(!resultsLoaderRef.current)resultsLoaderRef.current=createResultsLoader(supabase,{onResults:setResultsState,onDetail:setResultDetail});
  const resultsLoader = resultsLoaderRef.current;
  // Result details (games, stats lines, responses) load only while Match details is open.
  const detailFixtureType = selectedMatch ? (selectedMatch._type==='challenge'||selectedMatch.playerAId ? 'challenge' : 'team') : '';
  const detailVersions = page==='match-detail'&&selectedMatch&&resultsState.status==='ready'&&resultsState.leagueId===activeLeague
    ? fixtureResults(resultsState.groups,detailFixtureType,selectedMatch.id).history : [];
  const detailVersionIds = detailVersions.map(v=>v.id);
  // The key also changes when a version's status or update time changes (a
  // response keeps the version id), so details reload then too.
  const detailKey = selectedMatch ? resultDetailKey(detailFixtureType,selectedMatch.id,detailVersions) : '';
  const loadResultDetail = ()=>{if(detailKey)resultsLoader.loadDetail({leagueId:activeLeague,key:detailKey,submissionIds:detailVersionIds})};
  useEffect(()=>{loadResultDetail()},[detailKey]);
  // Result submission (src/resultSubmission.js). The database decides eligibility.
  const submittingResultRef = useRef(false);
  const [submittingResult,setSubmittingResult] = useState(false);
  const [resultPreview,setResultPreview] = useState({home:0,away:0});
  // Confirm / dispute (src/resultResponses.js). The database decides eligibility.
  // Withdraw is not offered: the app cannot tell who submitted a result without
  // reading private account ids, and it must only be shown to the submitter.
  const respondingRef = useRef(false);
  const [responding,setResponding] = useState(false);
  // Organiser review (src/resultReview.js). Owners and organisers only; the
  // database refuses participants (D5) and a correction's author (D11).
  const reviewingRef = useRef(false);
  const [reviewing,setReviewing] = useState(false);
  useEffect(()=>{if(user?.id&&activeLeague)writeStoredLeague(user.id,activeLeague)},[user?.id,activeLeague]);
  useEffect(()=>{if(toast){const t=setTimeout(()=>setToast(''),2600);return()=>clearTimeout(t)}},[toast]);
 useEffect(() => {
  let mounted = true;

  supabase.auth.getSession()
    .then(({ data: { session }, error }) => {
      if (!mounted) return;
      if (error) console.error('Error restoring session:', error);
      setUser(session?.user ?? null);
    })
    .catch(err => {
      console.error('Error restoring session:', err);
      if (mounted) setUser(null);
    })
    .finally(() => {
      if (mounted) setAuthChecking(false);
    });

  // Keep this callback synchronous: Supabase calls made inside it can deadlock.
  // Workspace loading happens in the user-ID effect below.
  const { data: { subscription } } = supabase.auth.onAuthStateChange(
    (_event, session) => {
      setUser(session?.user ?? null);
      setAuthChecking(false);
    }
  );

  return () => {
    mounted = false;
    subscription.unsubscribe();
  };
}, []);

// Load (or clear) the workspace whenever the signed-in user changes.
// Covers browser refresh, login, sign-up with an immediate session, and sign-out/expiry.
useEffect(() => {
  if (!user?.id) {
    resetWorkspace();
    return;
  }
  loadUserWorkspace(user.id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [user?.id]);
const reloadBilling = async () => {
  const id = ++billingRequestRef.current;
  if (!user) { setBilling(null); return; }
  const r = await loadBilling(supabase);
  if (id !== billingRequestRef.current) return;
  setBilling(r.ok ? { status: r.status, catalog: r.catalog } : { error: r.error });
};
useEffect(() => {
  setBilling(null);
  reloadBilling();
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [user?.id]);
const reloadMyGame = async () => {
  const id = ++myGameRequestRef.current;
  if (!user) { setMyGame({ status: 'idle', profiles: [], fixtures: [], error: null }); return; }
  setMyGame(g => (g.status === 'ready' ? g : { ...g, status: 'loading' }));
  const r = await loadMyGame(supabase);
  if (id !== myGameRequestRef.current) return;
  setMyGame(r.status === 'ready' ? { ...r, error: null } : { status: r.status, profiles: [], fixtures: [], error: r.error });
};
const reloadHub = async () => {
  const id = ++hubRequestRef.current;
  if (!user) { setHub({ status: 'idle', leagues: [], error: null }); return; }
  setHub(h => (h.status === 'ready' ? h : { ...h, status: 'loading' }));
  const r = await loadHubSummary(supabase);
  if (id !== hubRequestRef.current) return;
  setHub(r.status === 'ready' ? { ...r, error: null } : { status: r.status, leagues: [], error: r.error });
};
const reloadMyAvatar = async () => {
  if (!user) { setMyAvatar({ status: 'idle', value: null }); return; }
  const r = await loadMyAvatar(supabase);
  setMyAvatar(r.status === 'ready' ? { status: 'ready', value: r.avatar } : { status: r.status, value: null });
};
useEffect(() => {
  avatarUrlsRef.current.clear();
  setMyGame({ status: 'idle', profiles: [], fixtures: [], error: null });
  setHub({ status: 'idle', leagues: [], error: null });
  setMyAvatar({ status: 'idle', value: null });
  if (!user?.id) return;
  reloadMyGame();
  reloadMyAvatar();
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [user?.id]);
// The Hub depends on the account's leagues; My Game and the Hub refresh when opened.
useEffect(() => {
  if (user?.id && organisesAnyLeague(data.leagues)) reloadHub();
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [user?.id, data.leagues]);
useEffect(() => {
  if (page === 'my-game') reloadMyGame();
  if (page === 'hub') reloadHub();
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [page]);
// Signed URLs for every stored picture on screen (the storage policy decides
// which ones this account may see; others keep their initials).
useEffect(() => {
  const names = [...data.players.map(p => storedAvatarName(p.avatar)), storedAvatarName(myAvatar.value)].filter(Boolean);
  if (!names.length) return undefined;
  let cancelled = false;
  avatarUrlsRef.current.resolve(names).then(changed => { if (changed && !cancelled) setAvatarVersion(v => v + 1); });
  return () => { cancelled = true; };
}, [data.players, myAvatar.value]);
const avatarUrl = name => avatarUrlsRef.current.get(name);
// Opening a My Game fixture: switch to its league if needed, then open it.
useEffect(() => {
  if (!pendingFixture || leagueLoading || activeLeague !== pendingFixture.leagueId) return;
  const list = pendingFixture.type === 'challenge' ? data.challenges : data.matches;
  const m = list.find(x => x.id === pendingFixture.id);
  setPendingFixture(null);
  if (m) { setSelectedMatch({ ...m, _type: pendingFixture.type }); setDetailReturn(null); setPage('match-detail'); }
  else setToast('That fixture could not be opened.');
  // eslint-disable-next-line react-hooks/exhaustive-deps
}, [pendingFixture, leagueLoading, activeLeague, data.matches, data.challenges]);
const openMyFixture = f => {
  setPendingFixture({ leagueId: f.leagueId, type: f.type, id: f.id });
  if (f.leagueId !== activeLeague || leagueError) switchLeague(f.leagueId, { nextPage: 'my-game' });
};
const openTool = async (leagueId, toolPage) => {
  await switchLeague(leagueId, { nextPage: toolPage });
};
const manageLeague = async (leagueId, tab) => {
  setAdminTab(tab);
  await switchLeague(leagueId, { nextPage: 'admin' });
  setAdminTab(tab);
};
// Returning from PayFast opens the Membership page (the plan itself only
// changes once PayFast's verified notification has been processed).
useEffect(() => {
  if (billingReturn && user?.id) setPage('membership');
}, [billingReturn, user?.id]);
const insightsPlayerId = page === 'player' ? selectedPlayer?.id ?? null : null;
const premiumForInsights = billing?.status?.entitlements?.player_premium === true;
useEffect(() => {
  if (!insightsPlayerId || !premiumForInsights) return undefined;
  let cancelled = false;
  setInsights({ playerId: insightsPlayerId, state: 'loading', data: null, error: null });
  loadInsights(supabase, insightsPlayerId).then(r => {
    if (cancelled) return;
    setInsights(r.ok
      ? { playerId: insightsPlayerId, state: 'ready', data: r.insights, error: null }
      : { playerId: insightsPlayerId, state: r.premiumRequired ? 'premium_required' : 'error', data: null, error: r.error });
  });
  return () => { cancelled = true; };
}, [insightsPlayerId, premiumForInsights]);
 const league = data.leagues.find(x=>x.id===activeLeague)||data.leagues[0];
useEffect(() => {
  const selectedLeague = data.leagues.find(l => l.id === activeLeague);
  setCurrentRole(selectedLeague?.role ?? null);
}, [data.leagues, activeLeague]);
useEffect(() => {
  let cancelled = false;

  const loadMembers = async () => {
    // Clear first so members from a previous league are never shown.
    setLeagueMembers([]);

    // Owners and organisers can view members; only owners can manage them.
    if (!user || !canViewLeagueMembers(currentRole) || !activeLeague) {
      return;
    }

    const { data: members, error } = await supabase
      .from('league_members')
      .select('user_id, role')
      .eq('league_id', activeLeague);

    if (cancelled) return;

    if (error) {
      setToast(error.message);
      return;
    }

    setLeagueMembers(members ?? []);
  };

  loadMembers();

  return () => {
    cancelled = true;
  };
}, [user, currentRole, activeLeague]);
// Keep the Match Night venue filter pointing at a venue in the loaded league.
useEffect(() => {
  if (!data.venues.some(v => v.id === venueFilter)) {
    setVenueFilter(data.venues[0]?.id || '');
  }
}, [data.venues, venueFilter]);

// Clears all user/league data and cancels any in-flight loads.
const resetWorkspace = () => {
  workspaceRequestRef.current++;
  leagueRequestRef.current++;
  resultsLoader.reset();
  setData(emptyData);
  setActiveLeague('');
  setLeagueMembers([]);
  setSelectedPlayer(null);
  setSelectedMatch(null);
  setModal(null);
  setWorkspaceLoading(false);
  setWorkspaceError('');
  setWorkspaceUserId('');
  setLeagueLoading(false);
  setLeagueError('');
  setPage('signup');
};

// Loads one league's players, teams, venues, matches and challenges from Supabase.
// Previous league data is cleared immediately, and responses from superseded
// requests are discarded, so another league's data can never be displayed.
// Resolves to true when the league loaded successfully.
const reloadLeague = async leagueId => {
  if (!leagueId) return false;

  // Safeguard: never query Supabase with a local-only (non-UUID) league ID.
  // The current league and its data are left untouched.
  if (!isUuid(leagueId)) {
    console.error('Refusing to load a league with a non-Supabase ID:', leagueId);
    setToast('This league has not been saved to the server, so its data cannot be loaded.');
    return false;
  }

  const requestId = ++leagueRequestRef.current;
  resultsLoader.reset();

  setActiveLeague(leagueId);
  setData(d => ({ ...d, ...emptyLeagueData }));
  setLeagueMembers([]);
  setLeagueError('');
  setLeagueLoading(true);

  try {
    const leagueData = await loadLeagueData(leagueId);
    if (requestId !== leagueRequestRef.current) return false;
    setData(d => ({ ...d, ...emptyLeagueData, ...leagueData }));
    // Results load separately and never affect this result; the loader never
    // rejects and ignores its response if another league is loaded meanwhile.
    void resultsLoader.loadLeague(leagueId);
    return true;
  } catch (err) {
    if (requestId !== leagueRequestRef.current) return false;
    console.error('Error loading league data:', err);
    setLeagueError(err?.message || 'Could not load league data.');
    return false;
  } finally {
    if (requestId === leagueRequestRef.current) setLeagueLoading(false);
  }
};

// Reloads the league's players, teams, venues and fixtures in place (no reset,
// no loading state), e.g. after an approval finished a fixture and recalculated
// player totals. Applied only if the same league request is still current; the
// open Match details copy is refreshed too. Resolves to true on success; on
// failure the existing data is kept.
const refreshLeagueQuietly = async (leagueId, leagueRequest) => {
  try {
    const fresh = await loadLeagueData(leagueId);
    if (leagueRequestRef.current !== leagueRequest) return false;
    setData(d => ({ ...d, ...fresh }));
    setSelectedMatch(s => {
      if (!s) return s;
      const list = s._type === 'challenge' || s.playerAId ? fresh.challenges : fresh.matches;
      const next = list.find(x => x.id === s.id);
      return next ? { ...next, _type: s._type } : s;
    });
    return true;
  } catch (err) {
    console.error('Quiet league refresh failed:', err);
    return false;
  }
};

// Loads the user's leagues (with membership roles) and then the active league's data.
// preferredLeagueId wins if the user belongs to it; otherwise the last active league
// stored for this user, otherwise the first league.
// Resolves to null if superseded, otherwise { ok, leagues, leagueId, leagueLoaded }.
const loadUserWorkspace = async (userId, preferredLeagueId) => {
  const requestId = ++workspaceRequestRef.current;
  leagueRequestRef.current++;
  resultsLoader.reset();

  setWorkspaceLoading(true);
  setWorkspaceError('');
  setLeagueError('');
  setLeagueLoading(false);

  let leagues;
  try {
    leagues = toUiLeagues(await loadUserLeagues(userId));
  } catch (err) {
    if (requestId !== workspaceRequestRef.current) return null;
    console.error('Error loading leagues:', err);
    setData(emptyData);
    setActiveLeague('');
    setWorkspaceError(err?.message || 'Could not load your leagues.');
    setWorkspaceUserId(userId);
    setWorkspaceLoading(false);
    return { ok: false, leagues: [], leagueId: null, leagueLoaded: false };
  }

  if (requestId !== workspaceRequestRef.current) return null;

  setWorkspaceUserId(userId);
  setWorkspaceLoading(false);

  if (leagues.length === 0) {
    setData(emptyData);
    setActiveLeague('');
    setLeagueSetupMode('choose');
    setPage('league-setup');
    setToast('Create or join a league to continue.');
    return { ok: true, leagues, leagueId: null, leagueLoaded: false };
  }

  const storedLeagueId = readStoredLeague(userId);
  const target =
    leagues.find(l => l.id === preferredLeagueId) ||
    leagues.find(l => l.id === storedLeagueId) ||
    leagues[0];

  setData({ ...emptyData, leagues });
  setPage(p => (p === 'signup' || p === 'league-setup' ? 'home' : p));

  const leagueLoaded = await reloadLeague(target.id);
  if (requestId !== workspaceRequestRef.current) return null;

  return { ok: true, leagues, leagueId: target.id, leagueLoaded };
};

// Switches the active league and reloads its data from Supabase.
const switchLeague = async (leagueId, { nextPage = 'home', successToast = '' } = {}) => {
  setMobileMenu(false);
  setModal(null);
  setSelectedPlayer(null);
  setSelectedMatch(null);
  setSearch('');
  setPage(nextPage);

  if (!leagueId) return;
  if (leagueId === activeLeague && !leagueError && !leagueLoading) return;

  const ok = await reloadLeague(leagueId);
  if (ok && successToast) setToast(successToast);
};

  const teams = data.teams.filter(t=>t.leagueId===activeLeague);
  const players = data.players;
  const teamBy = id=>data.teams.find(t=>t.id===id);
  const playerBy = id=>data.players.find(p=>p.id===id);
  // Archive support is known once players have loaded (src/players.js). Without
  // it (Live before 0002/0011) every player is treated as active.
  const archiveSupported = playerLoader.archiveSupported();
  const archivedIds = archivedPlayerIds(players);
  // One "Show archived" control, used by the Players directory and Admin › Players (same markup, same shared state).
  const archiveToggle = archiveSupported&&<button type="button" className={cx('filter-toggle',showArchived&&'active')} aria-pressed={showArchived} title={showArchived?'Showing archived players':'Archived players hidden'} onClick={()=>setShowArchived(on=>!on)}><Archive size={13}/> Show archived</button>;
  const archivedBadge = p=>isArchived(p)&&<span className="pill warning-pill">Archived</span>;
  const venueBy = id=>data.venues.find(v=>v.id===id);
  const leagueMatches = data.matches.filter(m=>m.leagueId===activeLeague);
  const leagueChallenges = data.challenges.filter(m=>m.leagueId===activeLeague);
  const upcoming = [...leagueMatches.filter(m=>m.status!=='Finished'),...leagueChallenges.filter(m=>m.status!=='Finished')].sort((a,b)=>new Date(a.date)-new Date(b.date));
  const results = [...leagueMatches.filter(m=>m.status==='Finished'),...leagueChallenges.filter(m=>m.status==='Finished')].sort((a,b)=>new Date(b.date)-new Date(a.date));
  const allUpcomingCount = upcoming.length;
  // Approved 1v1 results (null until known). 'unavailable' = no result workflow on this server, so none exist.
  const approvedOneVOne = useMemo(()=>resultsState.leagueId!==activeLeague?null:resultsState.status==='ready'?approvedChallengeResults(resultsState.versions,leagueChallenges):resultsState.status==='unavailable'?[]:null,[resultsState,activeLeague,leagueChallenges]);
  const sortedTeams = useMemo(()=>teamStandings(teams,players,approvedOneVOne,sortMode),[teams,players,approvedOneVOne,sortMode]);
  // Rank = position in the 1v1 table (approved results only); none without an approved 1v1 result.
  const oneVOneRank = id=>{const r=playerTable?.find(x=>x.playerId===id);return r&&r.played>0?r.position:null;};
  // Reloaded whenever this league's result versions change (also after an Import Center submit).
  useEffect(()=>{
    let live=true;
    const hasOpenImport=resultsState.leagueId===activeLeague&&resultsState.status==='ready'&&(resultsState.versions||[]).some(v=>v.isImport&&['pending_confirmation','confirmed','disputed'].includes(v.status));
    if(!hasOpenImport||!canManageFixtures(currentRole)){setMyImportSubs(new Set());return;}
    loadMyImportSubmissions(supabase,activeLeague).then(ids=>{if(live)setMyImportSubs(ids);});
    return ()=>{live=false;};
  },[resultsState,activeLeague,currentRole]);
  const playerTable = useMemo(()=>approvedOneVOne===null?null:playerStandings(approvedOneVOne,leaguePlayers(players,activeLeague,teams),leagueChallenges),[approvedOneVOne,players,activeLeague,teams,leagueChallenges]);
  const update = (key,id,patch)=>setData(d=>({...d,[key]:d[key].map(x=>x.id===id?{...x,...patch}:x)}));
  const remove = async (key,id)=>{
  const tableMap={
    players:'players',
    teams:'teams',
    venues:'venues',
    matches:'matches',
    challenges:'challenges'
  };

  const table=tableMap[key];

  if(!table){
    setToast('Unknown item type');
    return;
  }

  const {error}=await supabase
    .from(table)
    .delete()
    .eq('id',id);

  if(error){
    setToast('Could not delete item: '+error.message);
    return;
  }

  setData(d=>({
    ...d,
    [key]:d[key].filter(x=>x.id!==id)
  }));

  setToast('Item deleted');
};
  const add = (key,item)=>setData(d=>({...d,[key]:[...d[key],{id:uid(),...item}]}));
  // Writes one fixture to Supabase (insert when id is null, otherwise update of
  // the given columns) and puts the returned row into state. React state changes
  // only after a successful save, and only if the same league is still loaded.
  // Resolves to the saved UI fixture, or null after showing `failPrefix` + reason.
  const persistFixture = async ({isChallenge,id,values,failPrefix})=>{
    if(savingFixtureRef.current)return null;
    if(!isUuid(activeLeague)){setToast(failPrefix+'the active league has not been saved to the server.');return null;}
    if(id&&!isUuid(id)){setToast(failPrefix+'this fixture has not been saved to the server.');return null;}
    const key=isChallenge?'challenges':'matches';
    const leagueId=activeLeague;
    const leagueRequest=leagueRequestRef.current;
    savingFixtureRef.current=true;
    try{
      const query=id
        ? supabase.from(key).update(values).eq('id',id).eq('league_id',leagueId).select()
        : supabase.from(key).insert(values).select();
      const {data:rows,error}=await query;
      if(error){setToast(failPrefix+error.message);return null;}
      // RLS or a missing row makes an update match 0 rows without an error.
      const row=rows?.[0];
      if(!row?.id){
        setToast(failPrefix+'you may not have permission to manage fixtures in this league, or the fixture no longer exists.');
        return null;
      }
      const saved=isChallenge?mapChallengeRow(row):mapMatchRow(row,data.teams);
      if(leagueRequestRef.current===leagueRequest&&row.league_id===leagueId){
        setData(d=>({...d,[key]:d[key].some(x=>x.id===saved.id)?d[key].map(x=>x.id===saved.id?saved:x):[...d[key],saved]}));
        setSelectedMatch(s=>s&&s.id===saved.id?{...saved,_type:s._type}:s);
      }
      return saved;
    }catch(err){
      setToast(failPrefix+(err?.message||'Unknown error'));
      return null;
    }finally{
      savingFixtureRef.current=false;
    }
  };
  // Starting a match saves status 'In Progress' to Supabase (owners and organisers only).
  const startMatch = async (m,type='team')=>{
    const isChallenge=type==='challenge';
    const target=(isChallenge?data.challenges:data.matches).find(x=>x.id===m.id);
    if(!target)return;
    if(!canManageFixtures(currentRole)){setToast('Only league owners and organisers can start matches.');return;}
    const saved=await persistFixture({isChallenge,id:target.id,values:{status:'In Progress'},failPrefix:'Could not start match: '});
    if(saved)setToast('Match started');
  };
  // The visible results of a fixture, or null while results are not loaded for this league.
  const visibleResultsFor = (m,type)=>resultsState.status==='ready'&&resultsState.leagueId===activeLeague?fixtureResults(resultsState.groups,type,m.id):null;
  // Start match is hidden while an open result version is visible (the database
  // refuses status changes while a result is awaiting confirmation or review).
  const hasOpenResult = (m,type)=>!!visibleResultsFor(m,type)?.open;
  // Game rows of the team result form: the fixture's games count, or as many as the submitter added.
  const resultRows = fx=>fx?.gamesCount||Math.max(1,modal?.rows||1);
  const readResultGames = (v,n)=>Array.from({length:n},(_,i)=>({homePlayerId:v[`g${i}_home`]||'',awayPlayerId:v[`g${i}_away`]||'',homeFrames:v[`g${i}_hf`],awayFrames:v[`g${i}_af`]}));
  const openPlayer = p=>{setSelectedPlayer(p);setPage('player')};
  // Adjust opening stats: opens at once, then loads the player's opening row
  // (src/playerAdmin.js). A response for a modal that was closed or reopened
  // for another player is ignored.
  const openOpeningStats = p=>{
    const req=++openingStatsRequestRef.current;
    setModal({kind:'adjust-opening-stats',item:p,opening:{status:'loading'},req});
    fetchOpeningStats(supabase,p.id).then(r=>setModal(md=>md&&md.kind==='adjust-opening-stats'&&md.req===req?{...md,opening:r}:md));
  };
  const openMatch = (m,type,returnTo=null)=>{setSelectedMatch({...m,_type:type||m.type||'team'});setDetailReturn(returnTo);setPage('match-detail')};
  const setLeague = id=>switchLeague(id);
  const exportICS = (m,type)=>{
    const title=type==='challenge'?`${playerBy(m.playerAId)?.name||'Player'} vs ${playerBy(m.playerBId)?.name||'Player'}`:`${teamBy(m.homeId)?.name||'Team'} vs ${teamBy(m.awayId)?.name||'Team'}`;
    const start=new Date(m.date);const end=new Date(start.getTime()+90*60000);
    const stamp=d=>d.toISOString().replace(/[-:]/g,'').replace(/\.\d{3}/,'');
    const ics=`BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//RackStats//EN\nBEGIN:VEVENT\nUID:${m.id}@rackstats\nDTSTAMP:${stamp(new Date())}\nDTSTART:${stamp(start)}\nDTEND:${stamp(end)}\nSUMMARY:${title.replace(/,/g,'\\\\,')}\nLOCATION:${venueBy(m.venueId)?.name||''} - Table ${m.table||'TBC'}\nDESCRIPTION:RackStats match. ${league?.name||''}\nEND:VEVENT\nEND:VCALENDAR`;
    const blob=new Blob([ics],{type:'text/calendar;charset=utf-8'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=`rackstats-${m.id}.ics`;a.click();URL.revokeObjectURL(a.href);setToast('Calendar file downloaded');
  };
  const sharePreview = async m=>{
    const type=m._type||m.type||'team';
    const title=type==='challenge'?`${playerBy(m.playerAId)?.name} vs ${playerBy(m.playerBId)?.name}`:`${teamBy(m.homeId)?.name} vs ${teamBy(m.awayId)?.name}`;
    const text=`${title}\n${fmtFull(m.date)}\n${venueBy(m.venueId)?.name||'Venue TBC'} · Table ${m.table||'TBC'}\n${league?.name||'RackStats'}`;
    if(navigator.share){try{await navigator.share({title:'RackStats Match',text})}catch{}}
    else if(navigator.clipboard){await navigator.clipboard.writeText(text);setToast('Match preview copied to clipboard')}
    else setToast('Share is not supported on this browser');
  };
  // Previously replaced state with the `initial` demo data, which would overwrite real
  // Supabase data. It now reloads the active league from Supabase instead.
  const resetDemo=async()=>{if(!activeLeague)return;const ok=await reloadLeague(activeLeague);if(ok)setToast('League data reloaded from Supabase')};

  function MatchCard({m,type='team',compact=false}){
    const challenge=type==='challenge'||m.type==='challenge';
    const home=challenge?playerBy(m.playerAId):teamBy(m.homeId);
    const away=challenge?playerBy(m.playerBId):teamBy(m.awayId);
    const done=m.status==='Finished',live=m.status==='In Progress';
    return <button className={cx('match-card',compact&&'compact',done&&'finished')} onClick={()=>openMatch(m,challenge?'challenge':'team')}>
      <div className="match-meta"><span className={cx('status-dot',live?'live':done?'done':'upcoming')}/><span>{m.status}</span><span className="meta-sep">·</span><span>{fmtDate(m.date)} {fmtTime(m.date)}</span><span className="meta-spacer"/><span className="match-kind">{challenge?'1v1':'TEAM'}</span></div>
      <div className="match-body">
        <div className="match-side"><div className="team-mark">{challenge?<UserRound size={17}/>:home?.name?.slice(0,2).toUpperCase()}</div><div><strong>{home?.name||'TBC'}</strong><small>{challenge?'Player':'Home'}</small></div></div>
        <div className="match-score">{done||live?<><b>{m.homeScore??m.scoreA??0}</b><i>:</i><b>{m.awayScore??m.scoreB??0}</b></>:<span className="versus">VS</span>}</div>
        <div className="match-side right"><div><strong>{away?.name||'TBC'}</strong><small>{challenge?'Player':'Away'}</small></div><div className="team-mark">{challenge?<UserRound size={17}/>:away?.name?.slice(0,2).toUpperCase()}</div></div>
      </div>
      <div className="match-footer"><span><MapPin size={13}/>{venueBy(m.venueId)?.name||'Venue TBC'}</span><span><Table2 size={13}/>Table {m.table||'—'}</span><span className="open-match">Details <ArrowRight size={13}/></span></div>
    </button>
  }

  function SectionTitle({eyebrow,title,sub,action}){return <div className="section-title"><div>{eyebrow&&<div className="eyebrow">{eyebrow}</div>}<h2>{title}</h2>{sub&&<p>{sub}</p>}</div>{action}</div>}
  // Pictures come only from the private avatars bucket, through signed URLs
  // the storage policy allows for this account; otherwise initials.
  function PlayerAvatar({p,size='md'}){const stored=storedAvatarName(p?.avatar);const url=stored&&avatarVersion>=0?avatarUrl(stored):null;return <div className={cx('avatar',size==='lg'&&'avatar-lg')} style={url?{backgroundImage:`url(${JSON.stringify(url)})`}:{}}>{!url&&(p?.name||'?').split(' ').map(x=>x[0]).slice(0,2).join('').toUpperCase()}</div>}
  function FormStrip({form=[]}){return <div className="form-strip">{form.map((f,i)=><span key={i} className={f==='W'?'form-win':'form-loss'}>{f}</span>)}</div>}
  function Stat({label,value,icon:Icon,accent,sub}){return <div className="stat-card"><div className="stat-top"><span>{label}</span>{Icon&&<Icon size={16}/>}</div><strong className={accent?'green':''}>{value}</strong>{sub&&<small>{sub}</small>}</div>}

const switchAuthMode = () => {
  setAuthMode(authMode === 'signup' ? 'login' : 'signup');
};
const handleLogout = async () => {
  const { error } = await supabase.auth.signOut();

  if (error) {
    setToast('Could not log out: ' + error.message);
    return;
  }

  // Remove the legacy demo-data cache left by older versions (it may hold player emails).
  try {
    localStorage.removeItem('rackstats-data');
    localStorage.removeItem('rackstats-league');
  } catch {}

  resetWorkspace();
  setUser(null);
  setAuthMode('login');
};
const renderHome=()=> <div className="page-stack">
    <div style={{display:'flex',justifyContent:'flex-end'}}>
      <button className="secondary-btn" onClick={handleLogout}>Log out</button>
    </div>
    <div className="welcome-row"><div><div className="eyebrow">LEAGUE CONTROL CENTRE</div><h1>Pool, <span>tracked.</span></h1><p>Your game. Your numbers. Every frame matters.</p></div><div className="welcome-mark"><div className="eight-ball">8</div><span>RACKSTATS</span></div></div>
    <div className="stat-grid four">
      <Stat label="Players" value={activePlayers(leaguePlayers(players,activeLeague,teams)).length} icon={Users} sub="Across all rosters"/>
      <Stat label="Upcoming fixtures" value={allUpcomingCount} icon={CalendarDays} accent sub="Team + 1v1 matches"/>
      <Stat label="Teams in league" value={teams.length} icon={ShieldCheck} sub="Active standings"/>
      <Stat label="1v1 challenges" value={leagueChallenges.length} icon={Swords} sub="Head-to-head pool"/>
    </div>
    <div className="home-grid">
      <section className="panel"><SectionTitle eyebrow="ON THE CALENDAR" title="Next up" sub="The fixtures coming your way." action={<button className="text-action" onClick={()=>{setPage('matches');setMatchTab('Upcoming')}}>All fixtures <ArrowRight size={14}/></button>}/><div className="match-list">{upcoming.slice(0,3).map(m=><MatchCard key={m.id} m={m} type={m.playerAId?'challenge':'team'} compact/>)}</div></section>
      <section className="panel"><SectionTitle eyebrow="THE LEADERBOARD" title="League leaders" sub="Top teams by points." action={<button className="text-action" onClick={()=>setPage('table')}>Full table <ArrowRight size={14}/></button>}/><div className="leader-list">{sortedTeams.slice(0,4).map((t,i)=><div className="leader-row" key={t.id}><div className={cx('rank-badge',i<3&&`rank-${i+1}`)}>{String(i+1).padStart(2,'0')}</div><div className="leader-name"><strong>{t.name}</strong><small>{t.played} played · {t.wins}W {t.losses}L</small></div><div className="leader-points"><strong>{t.points}</strong><small>PTS</small></div></div>)}</div></section>
    </div>
    <section className="panel"><SectionTitle eyebrow="RECENT ACTION" title="Latest results" sub="A look back at the last few matches." action={<button className="text-action" onClick={()=>{setPage('matches');setMatchTab('Results')}}>All results <ArrowRight size={14}/></button>}/><div className="match-list">{results.slice(0,2).map(m=><MatchCard key={m.id} m={m} type={m.playerAId?'challenge':'team'} compact/>)}</div></section>
    <div className="callout"><div className="callout-icon"><Zap size={20}/></div><div><strong>Every frame tells a story.</strong><p>Track your form, compare head-to-heads, and keep your season moving.</p></div><button onClick={()=>setPage('players')}>Explore players <ArrowRight size={15}/></button></div>
  </div>;

const playerPlanActive = billing?.status?.entitlements?.player_premium === true;
// Signature stats come from get_player_insights, which the database only
// answers for Player Premium members; free members see the upgrade note.
const renderSignatureStats=p=>{
  if(!playerPlanActive||insights.state==='premium_required')return <div className="muted-copy">Unlock Signature Stats, including golden breaks, run-outs, break and pot success rates and head-to-head records, with Player Premium. <button className="text-action" onClick={()=>setPage('membership')}>See plans <ArrowRight size={13}/></button></div>;
  if(insights.playerId!==p.id||insights.state==='loading')return <p className="muted-copy">Loading insights…</p>;
  if(insights.state==='error')return <p className="muted-copy">{insights.error}</p>;
  const x=insights.data||{};
  return <><div className="signature-grid"><Stat label="Golden breaks" value={x.golden_breaks} icon={Crown} accent/><Stat label="Run out BnF" value={x.run_out_bnf} icon={Flame}/><Stat label="Successful breaks" value={x.successful_breaks} icon={Zap} accent sub={x.break_success_pct==null?'No breaks yet':`${x.break_success_pct}% success`}/><Stat label="Dry breaks" value={x.dry_breaks} icon={Activity}/><Stat label="Pots made" value={x.pots_made} icon={Target} accent sub={x.pot_success_pct==null?'No shots yet':`${x.pot_success_pct}% of shots`}/><Stat label="Shots taken" value={x.shots_taken} icon={Gauge}/></div>{(x.head_to_head||[]).length>0&&<div className="history-list insights-h2h">{x.head_to_head.slice(0,5).map(h=><div className="history-row" key={h.opponent}><div><strong>{h.opponent}</strong><small>{h.played} played</small></div><div className="history-score"><b>{h.wins}</b><span>–</span><b>{h.losses}</b></div></div>)}</div>}{(x.recent_1v1||[]).length>0&&<p className="muted-copy">Recent 1v1 form: {x.recent_1v1.join(' ')}</p>}</>;
};
const renderMyGame=()=> <MyGamePage supabase={supabase} myGame={myGame} reload={reloadMyGame} billing={billing} avatar={myAvatar} avatarUrl={avatarUrl} onAvatarChanged={async()=>{await reloadMyAvatar();await reloadMyGame();if(activeLeague)await refreshLeagueQuietly(activeLeague,leagueRequestRef.current)}} onOpenFixture={openMyFixture} onSeePlans={()=>setPage('membership')} setToast={setToast} displayName={user?.user_metadata?.full_name}/>;
const renderHub=()=> <OrganiserHub supabase={supabase} hub={hub} reload={reloadHub} billing={billing} user={user} onManage={manageLeague} onOpenTool={openTool} onCreateLeague={()=>{setLeagueSetupMode('create');setPage('league-setup')}} onMembership={()=>setPage('membership')} onAddedAsPlayer={async id=>{await Promise.all([reloadHub(),reloadMyGame()]);if(id===activeLeague)await refreshLeagueQuietly(activeLeague,leagueRequestRef.current)}} setToast={setToast}/>;
const organiserRefresh = async () => { if (activeLeague) await refreshLeagueQuietly(activeLeague, leagueRequestRef.current); await reloadHub(); };
const renderGenerator=()=> <FixtureGenerator key={`${activeLeague}:${generatorKey}`} supabase={supabase} league={{ id: activeLeague, name: league?.name || 'League' }} players={data.players} teams={teams} venues={data.venues}
  challenges={leagueChallenges} matches={leagueMatches} prefill={generatorPrefill} setToast={setToast} onChanged={organiserRefresh}
  onOpenFixture={(type, id) => openMyFixture({ leagueId: activeLeague, type, id })}/>;
const renderImports=()=> <ImportCenter supabase={supabase} league={{ id: activeLeague, name: league?.name || 'League' }} setToast={setToast} loadPdfjs={loadPdfjs} challenges={leagueChallenges} players={leaguePlayers(players,activeLeague,teams)}
  onImported={async () => { await organiserRefresh(); if (activeLeague) await resultsLoader.loadLeague(activeLeague, { quiet: true }); }} onOpenGenerator={() => { setGeneratorKey(k => k + 1); setPage('generator'); }}
  onUseRaceTo={raceTo => { setGeneratorPrefill({ raceTo }); setGeneratorKey(k => k + 1); setPage('generator'); }}/>;
const renderMembership=()=> <MembershipPage supabase={supabase} billing={billing} reload={reloadBilling} setToast={setToast} returnState={billingReturn} clearReturn={()=>setBillingReturn(null)}/>;
const renderMatches=()=> <div className="page-stack"><SectionTitle eyebrow="FIXTURES & RESULTS" title="Matches" sub="Follow team fixtures and individual 1v1 challenges." action={canManageFixtures(currentRole)?<button className="primary-btn" onClick={()=>setModal({kind:'match'})}><Plus size={16}/> New match</button>:null}/><div className="toolbar"><div className="segmented"><button className={matchMode==='team'?'active':''} onClick={()=>setMatchMode('team')}>Team matches</button><button className={matchMode==='1v1'?'active':''} onClick={()=>setMatchMode('1v1')}>1v1 pool</button></div><div className="segmented"><button className={matchTab==='Upcoming'?'active':''} onClick={()=>setMatchTab('Upcoming')}>Upcoming</button><button className={matchTab==='Results'?'active':''} onClick={()=>setMatchTab('Results')}>Results</button></div></div><div className="match-list">{(matchMode==='team'?leagueMatches:leagueChallenges).filter(m=>matchTab==='Upcoming'?m.status!=='Finished':m.status==='Finished').sort((a,b)=>matchTab==='Upcoming'?new Date(a.date)-new Date(b.date):new Date(b.date)-new Date(a.date)).map(m=><MatchCard key={m.id} m={m} type={matchMode==='1v1'?'challenge':'team'}/>)}</div>{(matchMode==='team'?leagueMatches:leagueChallenges).filter(m=>matchTab==='Upcoming'?m.status!=='Finished':m.status==='Finished').length===0&&<Empty icon={CalendarDays} title="Nothing on the board" text="Try the other tab, or add a fixture from the admin panel."/>}</div>;

  function Empty({icon:Icon,title,text}){return <div className="empty"><div><Icon size={22}/></div><strong>{title}</strong><p>{text}</p></div>}
  const renderTable=()=>{const mode=tableMode||(teams.length||!leagueChallenges.length?'teams':'players');const fd=t=>t.frameWon===null?null:t.frameWon-t.frameLost;const diffCell=d=>d===null?<span className="frame-diff neutral" title="Waiting for approved results">—</span>:<span className={cx('frame-diff',d>0?'positive':d<0?'negative':'neutral')}>{d>0?'+':''}{d}</span>;
    const toggle=<div className="segmented" role="tablist" aria-label="Standings"><button role="tab" aria-selected={mode==='players'} className={mode==='players'?'active':''} onClick={()=>setTableMode('players')}>Players (1v1)</button><button role="tab" aria-selected={mode==='teams'} className={mode==='teams'?'active':''} onClick={()=>setTableMode('teams')}>Teams</button></div>;
    const teamPanel=<div className="table-panel"><div className="table-heading"><div><span className="eyebrow">CURRENT RANKING</span><h3>Team standings</h3></div><span className="pill">{teams.length} teams</span></div><div className="responsive-table"><table><thead><tr><th>POS</th><th>TEAM</th><th>PL</th><th>W</th><th>L</th><th>PTS</th><th>FRAME DIFF.</th></tr></thead><tbody>{sortedTeams.map((t,i)=><tr key={t.id}><td><span className={cx('rank-cell',i<3&&`rank-${i+1}`)}>{i+1}</span></td><td><div className="table-team"><span className="team-mark">{t.name.slice(0,2).toUpperCase()}</span><strong>{t.name}</strong></div></td><td>{t.played}</td><td className="muted">{t.wins}</td><td className="muted">{t.losses}</td><td><strong>{t.points}</strong></td><td>{diffCell(fd(t))}</td></tr>)}</tbody></table></div><div className="table-note"><span><i className="legend-dot green-dot"/>Top 3 positions highlighted</span><span>Points first · Frame difference tiebreaker · Approved 1v1 results recorded in RackStats are excluded (opening statistics cannot be split)</span></div></div>;
    const playerPanel=playerTable===null?<div className="panel"><p className="muted-copy">{resultsState.status==='error'&&resultsState.leagueId===activeLeague?`Could not load results: ${resultsState.error}`:'Loading approved results…'}</p></div>:<div className="table-panel"><div className="table-heading"><div><span className="eyebrow">CURRENT RANKING</span><h3>1v1 standings</h3></div><span className="pill">{playerTable.length} players</span></div>{playerTable.length?<div className="responsive-table"><table><thead><tr><th>POS</th><th>PLAYER</th><th>PL</th><th>W</th><th>L</th><th>PTS</th><th>FRAMES</th><th>FRAME DIFF.</th></tr></thead><tbody>{playerTable.map(r=><tr key={r.playerId}><td><span className={cx('rank-cell',r.position<=3&&`rank-${r.position}`)}>{r.position}</span></td><td><div className="table-team"><strong>{r.name}</strong>{r.archived&&<span className="pill warning-pill">Archived</span>}</div></td><td>{r.played}</td><td className="muted">{r.wins}</td><td className="muted">{r.losses}</td><td><strong>{r.points}</strong></td><td className="muted">{r.framesFor}–{r.framesAgainst}</td><td>{diffCell(r.frameDiff)}</td></tr>)}</tbody></table></div>:<p className="muted-copy">No 1v1 fixtures in this league yet.</p>}<div className="table-note"><span>1 point per win · approved 1v1 results only</span><span>Points · frame difference · head-to-head</span></div></div>;
    return <div className="page-stack"><SectionTitle eyebrow="SEASON STANDINGS" title="League table" sub={`${league?.name} · ${league?.season||'Current season'}`} action={mode==='teams'?<button className="secondary-btn" onClick={()=>setSortMode(sortMode==='points'?'frame':'points')}><SlidersHorizontal size={15}/> Sort: {sortMode==='points'?'Points':'Frame diff'}</button>:null}/><div className="toolbar">{toggle}</div>{mode==='teams'?teamPanel:playerPanel}</div>;};

  const renderPlayers=()=> <div className="page-stack"><SectionTitle eyebrow="PLAYER DIRECTORY" title="Players" sub="Player stats, form, and head-to-head records." action={<button className="primary-btn" onClick={()=>setModal({kind:'player'})}><Plus size={16}/> Add player</button>}/><div className="searchbar"><Search size={17}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search players or teams…"/><span>{visiblePlayers(leaguePlayers(players,activeLeague,teams),{showArchived}).filter(p=>`${p.name} ${teamBy(p.teamId)?.name||''}`.toLowerCase().includes(search.toLowerCase())).length} players</span>{archiveToggle}</div><div className="players-grid">{visiblePlayers(leaguePlayers(players,activeLeague,teams),{showArchived}).filter(p=>`${p.name} ${teamBy(p.teamId)?.name||''}`.toLowerCase().includes(search.toLowerCase())).map(p=><button className="player-card" key={p.id} onClick={()=>openPlayer(p)}><div className="player-card-top"><PlayerAvatar p={p}/>{oneVOneRank(p.id)&&<span className="player-rank" title="Position in the 1v1 table">1v1 #{oneVOneRank(p.id)}</span>}</div><strong>{p.name}</strong>{archivedBadge(p)}<span className="player-team">{teamBy(p.teamId)?.name||'No team'}</span><div className="player-card-stats"><div><b>{p.wins}</b><small>WINS</small></div><div><b>{percent(p.wins,p.played)}%</b><small>WIN RATE</small></div><div><b className={p.framesWon-p.framesLost>=0?'green':'red'}>{p.framesWon-p.framesLost>0?'+':''}{p.framesWon-p.framesLost}</b><small>FRAME DIFF.</small></div></div><div className="player-card-bottom"><FormStrip form={p.form||[]}/><span>View profile <ArrowRight size={13}/></span></div></button>)}</div></div>;

  const renderPlayer=()=>{const p=players.find(x=>x.id===selectedPlayer?.id)||selectedPlayer;if(!p)return <Empty icon={Users} title="Player not found" text="Choose a player from the directory."/>;const team=teamBy(p.teamId);const hist=leagueChallenges.filter(c=>c.playerAId===p.id||c.playerBId===p.id).sort((a,b)=>new Date(b.date)-new Date(a.date));const teamHist=leagueMatches.filter(m=>[teamBy(m.homeId)?.players,teamBy(m.awayId)?.players].some(arr=>arr?.includes(p.id))).sort((a,b)=>new Date(b.date)-new Date(a.date));const rate=percent(p.wins,p.played);const frameDiff=p.framesWon-p.framesLost;return <div className="page-stack"><button className="back-link" onClick={()=>setPage('players')}><ChevronLeft size={16}/> Back to players</button><div className="profile-hero"><div className="profile-main"><PlayerAvatar p={p} size="lg"/><div><div className="eyebrow">PLAYER PROFILE{oneVOneRank(p.id)?` · 1V1 RANK #${oneVOneRank(p.id)}`:''}</div><h1>{p.name}</h1>{archivedBadge(p)}<p>{team?.name||'Independent player'} <span className="dot-sep">·</span> {league?.name}</p><div className="profile-form"><span>RECENT FORM</span><FormStrip form={p.form||[]}/></div></div></div><button className="secondary-btn" onClick={()=>setModal({kind:'edit-player',item:p})}><Pencil size={15}/> Edit profile</button></div><div className="stat-grid four"><Stat label="Win rate" value={`${rate}%`} icon={Target} accent sub={`${p.wins} wins from ${p.played} matches`}/><Stat label="Matches played" value={p.played} icon={Activity} sub={`${p.losses} losses`}/><Stat label="Frames won" value={p.framesWon} icon={Trophy} sub={`${p.framesLost} frames lost`}/><Stat label="Frame difference" value={`${frameDiff>0?'+':''}${frameDiff}`} icon={Gauge} accent={frameDiff>0} sub="Frames won − frames lost"/></div><div className="profile-stats-grid"><section className="panel"><SectionTitle eyebrow="BREAK & CLEARANCE" title="Signature stats"/>{renderSignatureStats(p)}</section><section className="panel"><SectionTitle eyebrow="HEAD TO HEAD" title="1v1 challenges" sub="Individual match history."/><div className="history-list">{hist.length?hist.map(c=>{const isA=c.playerAId===p.id;const won=c.status==='Finished'&&(isA?c.scoreA>c.scoreB:c.scoreB>c.scoreA);const opponent=playerBy(isA?c.playerBId:c.playerAId);return <div className="history-row" key={c.id}><div><strong>{opponent?.name||'Opponent'}</strong><small>{fmtDate(c.date)} · {c.raceTo?`Race to ${c.raceTo}`:'Race to not set'}</small></div><div className="history-score"><b>{isA?c.scoreA:c.scoreB}</b><span>–</span><b>{isA?c.scoreB:c.scoreA}</b></div><span className={cx('result-tag',c.status!=='Finished'?'tag-upcoming':won?'tag-win':'tag-loss')}>{c.status==='Finished'?(won?'WIN':'LOSS'):c.status}</span></div>}) : <p className="muted-copy">No 1v1 challenges recorded yet.</p>}</div></section></div><section className="panel"><SectionTitle eyebrow="MATCH HISTORY" title="Recent team fixtures"/><div className="match-list">{teamHist.slice(0,3).map(m=><MatchCard key={m.id} m={m} compact/>)}</div>{!teamHist.length&&<p className="muted-copy">No team match history found.</p>}</section></div>};

  const renderNight=()=>{const venueMatches=[...data.matches.filter(m=>m.venueId===venueFilter),...data.challenges.filter(m=>m.venueId===venueFilter)].sort((a,b)=>(a.table||99)-(b.table||99)||(a.queue||99)-(b.queue||99));const tables=venueBy(venueFilter)?.tables||0;return <div className="page-stack"><SectionTitle eyebrow="LIVE VENUE VIEW" title="Match night" sub="See what's playing and what's coming up on every table." action={<select className="select" value={venueFilter} onChange={e=>setVenueFilter(e.target.value)}>{data.venues.map(v=><option value={v.id} key={v.id}>{v.name}</option>)}</select>}/><div className="night-banner"><div className="night-pulse"/><div><span className="eyebrow">MATCH NIGHT</span><h2>{venueBy(venueFilter)?.name||'Select venue'}</h2><p>{tables} tables · {venueMatches.filter(m=>m.status==='In Progress').length} matches in progress</p></div><div className="night-date">{new Date().toLocaleDateString('en-ZA',{weekday:'short',day:'numeric',month:'short'})}</div></div><div className="table-grid">{Array.from({length:tables},(_,i)=>i+1).map(n=>{const rows=venueMatches.filter(m=>m.table===n);const now=rows.find(m=>m.status==='In Progress');const next=rows.filter(m=>m.status==='Upcoming').sort((a,b)=>(a.queue||99)-(b.queue||99))[0];return <div className="pool-table-card" key={n}><div className="pool-table-head"><div className="table-number">T{String(n).padStart(2,'0')}</div><div><strong>Table {n}</strong><small>{now?'Currently playing':next?'Next match queued':'Table available'}</small></div><span className={cx('table-state',now?'state-live':next?'state-next':'state-free')}>{now?'LIVE':next?'QUEUED':'FREE'}</span></div>{now?<div className="playing-match"><div className="playing-label"><span className="status-dot live"/>NOW PLAYING</div><strong>{now.playerAId?`${playerBy(now.playerAId)?.name} vs ${playerBy(now.playerBId)?.name}`:`${teamBy(now.homeId)?.name} vs ${teamBy(now.awayId)?.name}`}</strong><div className="playing-score">{now.homeScore??now.scoreA??0}<span>:</span>{now.awayScore??now.scoreB??0}</div><div className="playing-actions"><button onClick={()=>openMatch(now,now.playerAId?'challenge':'team')}>Score details <ArrowRight size={13}/></button></div></div>:<div className="table-empty"><div className="empty-ball"><Table2 size={19}/></div><span>No match in progress</span></div>}{next&&<div className="up-next"><span>UP NEXT</span><strong>{next.playerAId?`${playerBy(next.playerAId)?.name} vs ${playerBy(next.playerBId)?.name}`:`${teamBy(next.homeId)?.name} vs ${teamBy(next.awayId)?.name}`}</strong><small>{fmtTime(next.date)} · Queue #{next.queue||1}</small>{canManageFixtures(currentRole)&&!hasOpenResult(next,next.playerAId?'challenge':'team')&&<button onClick={()=>startMatch(next,next.playerAId?'challenge':'team')}><Play size={12} fill="currentColor"/> Start match</button>}</div>}</div>})}</div><div className="callout"><div className="callout-icon"><ListOrdered size={20}/></div><div><strong>Queue controls</strong><p>Starting a match marks it as in progress. Results are submitted from the match details and approved by an organiser.</p></div><button onClick={()=>{setPage('admin');setAdminTab('Matches')}}>Manage queues <ArrowRight size={15}/></button></div></div>};

  // Read-only result panel for Match details. What is listed is decided by RLS:
  // owners/organisers see every version, participants their fixtures' open
  // versions, other members approved results only.
  const renderResultPanel=(m,ch)=>{
    // Submit result: shown to league members when no open or approved version is
    // visible; the database decides who may actually submit (option b).
    const type=ch?'challenge':'team';
    const live=(ch?data.challenges:data.matches).find(x=>x.id===m.id)||m;
    const avail=submissionAvailability({fixture:live,type,resultsStatus:resultsState.leagueId===activeLeague?resultsState.status:'loading',current:visibleResultsFor(m,type),archivedPlayerIds:archivedIds});
    const submitBtn=avail.show?<button className="primary-btn" disabled={avail.disabled||submittingResult} title={avail.reason||undefined} onClick={()=>{setResultPreview({home:0,away:0});setModal({kind:'submit-result',item:live,type,rows:1})}}><Flag size={15}/> Submit result</button>:null;
    const head=<><SectionTitle eyebrow="RESULT" title="Match result" sub="Result versions recorded for this fixture." action={submitBtn}/>{avail.show&&avail.reason&&<p className="form-hint">{avail.reason}</p>}</>;
    if(resultsState.status==='idle'||resultsState.status==='loading'||resultsState.leagueId!==activeLeague)return <div className="panel">{head}<p className="muted-copy">Loading results…</p></div>;
    if(resultsState.status==='unavailable')return <div className="panel">{head}<p className="muted-copy">Match results are not available on this server yet.</p></div>;
    if(resultsState.status==='error')return <div className="panel">{head}<p className="muted-copy">Could not load results: {resultsState.error}</p><button className="secondary-btn" onClick={()=>resultsLoader.loadLeague(activeLeague)}>Try again</button></div>;
    const fr=fixtureResults(resultsState.groups,ch?'challenge':'team',m.id);
    if(fr.history.length===0)return <div className="panel">{head}<p className="muted-copy">No approved result is currently visible to you.</p></div>;
    const current=[fr.approved,fr.open].filter(Boolean);
    const earlier=fr.history.filter(v=>!current.includes(v)).reverse();
    const detail=resultDetail.key===detailKey?resultDetail:{status:'loading',bySubmission:{}};
    const name=id=>playerBy(id)?.name||'Unknown player';
    const sideName=side=>side==='home'?(ch?playerBy(live.playerAId)?.name||'Player A':teamBy(live.homeId)?.name||'Home side'):(ch?playerBy(live.playerBId)?.name||'Player B':teamBy(live.awayId)?.name||'Away side');
    const extra=v=>{
      if(detail.status==='loading'||detail.status==='idle')return <small>Loading details…</small>;
      if(detail.status==='unavailable')return <small>Result details are not available on this server yet.</small>;
      if(detail.status==='error')return <small>Could not load result details: {detail.error} <button className="text-action" onClick={loadResultDetail}>Try again</button></small>;
      const d=detail.bySubmission[v.id]||{games:[],responses:[]};
      return <>{!ch&&(d.games.length?d.games.map(g=><small key={g.id}>Game {g.gameNo}: {name(g.homePlayerId)} {g.homeFrames}–{g.awayFrames} {name(g.awayPlayerId)}</small>):<small>No individual games recorded.</small>)}
        {d.responses.map(r=><small key={r.id}>{sideName(r.side)}{!ch&&r.respondedPlayerId?` (${name(r.respondedPlayerId)})`:''} {r.response==='disputed'?'disputed':'confirmed'}{r.reason?`: ${r.reason}`:''}</small>)}
        {canRespondTo(v)&&(()=>{const waiting=waitingSides(v,d.responses);return waiting.length?<small>Waiting for {waiting.map(sideName).join(' and ')} to confirm or dispute.</small>:null})()}</>;
    };
    // On the open version only: Confirm / Dispute while it is pending, and the
    // organiser review actions for owners and organisers (src/resultReview.js).
    const actions=v=>{
      if(v!==fr.open)return null;
      const respond=canRespondTo(v);
      const ownImport=v.isImport&&myImportSubs.has(v.id);
      const review=reviewActions(v,{canReview:canManageFixtures(currentRole),ownImport});
      if(!respond&&!review.length)return null;
      const open=k=>setModal({kind:k,item:v,fixture:live,type});
      return <>{respond&&<><div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:8}}>
        <button className="primary-btn" disabled={responding} onClick={()=>open('confirm-result')}><Check size={14}/> Confirm result</button>
        <button className="secondary-btn" disabled={responding} onClick={()=>open('dispute-result')}><Flag size={14}/> Dispute</button>
      </div>
      <small>{OPPOSING_SIDE_NOTE}</small></>}
      {review.length>0&&<><div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:8}}>
        {review.includes('approve')&&<button className="primary-btn" disabled={reviewing} onClick={()=>open('approve-result')}><Check size={14}/> Approve result</button>}
        {review.includes('override')&&<button className="secondary-btn" disabled={reviewing} onClick={()=>open('override-result')}><Check size={14}/> Approve with override</button>}
        {review.includes('reject')&&<button className="secondary-btn" disabled={reviewing} onClick={()=>open('reject-result')}><X size={14}/> Reject result</button>}
      </div>
      {ownImport&&v.status!=='confirmed'&&<small>{OWN_IMPORT_OVERRIDE_NOTE}</small>}
      <small>{REVIEW_PARTICIPANT_NOTE}</small></>}</>;
    };
    const row=v=><div className="admin-row" key={v.id}><div className="admin-row-main"><strong>{v.statusLabel}{v.isCorrection?' · organiser correction':''}{v.isImport?' · historical import':''}</strong><small>{v.createdAt?`Recorded ${fmtFull(v.createdAt)}`:''}{v.reviewedAt?` · reviewed ${fmtFull(v.reviewedAt)}`:''}</small>{v.status==='rejected'&&v.reviewReason&&<small>Reason: {v.reviewReason}</small>}{v.overrideReason&&<small>Approved by override: {v.overrideReason}</small>}{v.status==='reversed'&&v.reversalReason&&<small>Reversal reason: {v.reversalReason}</small>}{extra(v)}{actions(v)}</div><div className="history-score">{v.homeScore??0}<span>–</span>{v.awayScore??0}</div></div>;
    return <div className="panel">{head}{current.length?<div className="admin-list">{current.map(row)}</div>:<p className="muted-copy">There is no current result. Earlier versions may have been rejected, withdrawn or reversed.</p>}{earlier.length>0&&<><p className="muted-copy">Earlier versions</p><div className="admin-list">{earlier.map(row)}</div></>}</div>;
  };
  const renderDetail=()=>{const m=selectedMatch;if(!m)return <Empty icon={CalendarDays} title="No match selected" text="Choose a match to see details."/>;const ch=m._type==='challenge'||!!m.playerAId;const a=ch?playerBy(m.playerAId):teamBy(m.homeId),b=ch?playerBy(m.playerBId):teamBy(m.awayId);const sa=ch?m.scoreA:m.homeScore,sb=ch?m.scoreB:m.awayScore;const status=m.status;return <div className="page-stack">{detailReturn==='review'?<button className="back-link" onClick={()=>{setAdminTab('Awaiting review');setPage('admin')}}><ChevronLeft size={16}/> Back to Awaiting review</button>:<button className="back-link" onClick={()=>setPage('matches')}><ChevronLeft size={16}/> Back to matches</button>}<div className="detail-hero"><div className="detail-meta"><span className={cx('status-pill',status==='In Progress'?'live-pill':status==='Finished'?'finished-pill':'upcoming-pill')}>{status}</span><span>{ch?'1V1 CHALLENGE':'TEAM FIXTURE'}</span><span>·</span><span>{fmtFull(m.date)}</span></div><div className="detail-teams"><div><div className="detail-mark">{ch?<PlayerAvatar p={a}/>:a?.name?.slice(0,2).toUpperCase()}</div><h2>{a?.name||'TBC'}</h2><small>{ch?'Challenger':'Home side'}</small></div><div className="detail-score">{status==='Upcoming'?<span>VS</span>:<><b>{sa??0}</b><i>:</i><b>{sb??0}</b></>}</div><div><div className="detail-mark">{ch?<PlayerAvatar p={b}/>:b?.name?.slice(0,2).toUpperCase()}</div><h2>{b?.name||'TBC'}</h2><small>{ch?'Opponent':'Away side'}</small></div></div><div className="detail-location"><span><MapPin size={15}/>{venueBy(m.venueId)?.name||'Venue TBC'}</span><span><Table2 size={15}/>Table {m.table||'—'}</span><span><Clock3 size={15}/>{fmtTime(m.date)}</span></div><div className="detail-actions"><button className="secondary-btn" onClick={()=>exportICS(m,ch?'challenge':'team')}><CalendarPlus size={15}/> Add to calendar</button><button className="secondary-btn" onClick={()=>sharePreview({...m,_type:ch?'challenge':'team'})}><Share2 size={15}/> Share preview</button>{status==='Upcoming'&&canManageFixtures(currentRole)&&!hasOpenResult(m,ch?'challenge':'team')&&<button className="primary-btn" onClick={()=>startMatch(m,ch?'challenge':'team')}><Play size={15}/> Start match</button>}</div></div>{renderResultPanel(m,ch)}{ch?<div className="panel"><SectionTitle eyebrow="CHALLENGE FORMAT" title={m.raceTo?`Race to ${m.raceTo}`:'Race to not set'}/><p className="muted-copy">Head-to-head match. Record the frame score as play progresses.</p></div>:<div className="panel"><SectionTitle eyebrow="MATCH DETAILS" title="Team scorecard"/><p className="muted-copy">{m.note||'League fixture'} · {m.raceTo?`Race to ${m.raceTo} per game`:'Race to not set'} · {m.gamesCount?`${m.gamesCount} games`:'Games count not set'} · Detailed player frame scoring and the BSA 3-player scorecard can be recorded from the scorecard module in a production backend.</p></div>}</div>};

const renderProfile=()=>(
  <div className="page-stack">
    <SectionTitle
      eyebrow="YOUR ACCOUNT"
      title="User Profile"
      sub="Manage your personal details and account settings."
    />
    <div className="panel">
      <div className="admin-head">
        <div>
          <h3>Personal details</h3>
          <p>Your RackStats account information.</p>
        </div>
        <div className="admin-avatar">RS</div>
      </div>
      <div className="settings-line">
        <div><strong>Name</strong><p>League Admin</p></div>
      </div>
      <div className="settings-line">
        <div><strong>Email</strong><p>Not set up yet</p></div>
      </div>
      <div className="settings-line">
        <div><strong>Role</strong><p>League Administrator</p></div>
      </div>
    </div>
    <div className="panel settings-panel">
      <div className="admin-head">
        <div>
          <h3>Account settings</h3>
          <p>Account security and preferences.</p>
        </div>
      </div>
      <div className="settings-line">
        <div><strong>Password</strong><p>Password management requires account authentication.</p></div>
        <span className="pill">Not connected</span>
      </div>
      <div className="settings-line">
        <div><strong>Account security</strong><p>This prototype does not yet have user login.</p></div>
        <span className="pill warning-pill">Demo mode</span>
      </div>
    </div>
    <button className="secondary-btn" onClick={()=>setPage('admin')}>
      Back to Admin
    </button>
  </div>
);  
const renderLeagueSetup=()=>(
  <div className="page-stack">
    <SectionTitle eyebrow="GET STARTED" title="Your league" sub="Create a new league or join one using an invitation code."/>
    {leagueSetupMode==='choose'&&(
      <div className="panel">
        <div className="admin-head">
          <div>
            <h3>Create a league</h3>
            <p>Start fresh and manage your own league.</p>
          </div>
          <button className="primary-btn" onClick={()=>setLeagueSetupMode('create')}>Create league</button>
        </div>
        <div className="admin-head">
          <div>
            <h3>Join a league</h3>
            <p>Join an existing league with its invitation code.</p>
          </div>
          <button className="secondary-btn" onClick={()=>setLeagueSetupMode('join')}>Join league</button>
        </div>
        {data.leagues.length > 0
          ? <button className="secondary-btn" onClick={()=>setPage('home')}>Back to dashboard</button>
          : <button className="secondary-btn" onClick={handleLogout}>Back to login</button>}
      </div>
    )}
    {leagueSetupMode==='create'&&(
      <div className="panel">
        <h3>Create your league</h3>
        <p>Choose a name for your new league.</p>
        <input className="input" value={leagueName} onChange={e=>setLeagueName(e.target.value)} placeholder="League name"/>
        <div className="admin-head">
          <button className="secondary-btn" onClick={()=>setLeagueSetupMode('choose')}>Back</button>
          <button
            className="primary-btn"
            disabled={dataLoading}
            onClick={async () => {
              if (leagueName.trim().length < 2) {
                setToast('League name must be at least 2 characters.');
                return;
              }

              setDataLoading(true);
              try {
                const { data: result, error } = await supabase.rpc('create_league', {
                  p_name: leagueName.trim(),
                  p_season: '2026 Season'
                });

                if (error) throw error;

                const createdLeague = Array.isArray(result) ? result[0] : result;
                if (!createdLeague?.id) {
                  throw new Error('The league was created, but its details could not be loaded.');
                }

                // Reload every league the user belongs to (with real roles from Supabase),
                // so existing leagues are kept and the owner role is applied.
                const workspace = await loadUserWorkspace(user.id, createdLeague.id);
                if (!workspace || !workspace.ok) return;

                setLeagueName('');

                if (!workspace.leagues.some(league => league.id === createdLeague.id)) {
                  setToast('The league was created, but it is not visible to your account yet. Please log out and back in.');
                  return;
                }

                setLeagueSetupMode('choose');
                setPage('home');
                setToast(workspace.leagueLoaded ? 'League created successfully!' : 'League created, but its data could not be loaded.');
              } catch (err) {
                setToast(err.message || 'Could not create the league.');
              } finally {
                setDataLoading(false);
              }
            }}
          >
            {dataLoading ? 'Creating...' : 'Create league'}
          </button>
        </div>
      </div>
    )}
    {leagueSetupMode==='join'&&(
      <div className="panel">
        <h3>Join a league</h3>
        <p>Enter the invitation code shared by the league owner.</p>
        <input className="input" value={inviteCode} onChange={e=>setInviteCode(e.target.value)} placeholder="Invitation code"/>
        <div className="admin-head">
          <button className="secondary-btn" onClick={()=>setLeagueSetupMode('choose')}>Back</button>
          <button
            className="primary-btn"
            disabled={dataLoading}
            onClick={async () => {
              if (!inviteCode.trim()) {
                setToast('Please enter an invitation code.');
                return;
              }

              setDataLoading(true);
              try {
                const { data: joinedLeagueId, error } = await supabase.rpc('join_league_by_code', {
                  code: inviteCode.trim()
                });

                if (error) throw error;

           
                const workspace = await loadUserWorkspace(user.id, joinedLeagueId);
                if (!workspace || !workspace.ok) return;

                setInviteCode('');

                if (!workspace.leagues.some(league => league.id === joinedLeagueId)) {
                  setToast('You joined the league, but its details could not be loaded. Please log in again.');
                  return;
                }

                setLeagueSetupMode('choose');
                setPage('home');
                setToast(workspace.leagueLoaded ? 'Joined league successfully!' : 'Joined league, but its data could not be loaded.');
              } catch (err) {
                setToast(err.message || 'Could not join the league.');
              } finally {
                setDataLoading(false);
              }
            }}
          >
            {dataLoading ? 'Joining...' : 'Join league'}
          </button>
        </div>
      </div>
    )}
  </div>
);

const renderSignup=()=>(
  authMode === 'login' ? (
    <div className="page-stack">
      <SectionTitle
        eyebrow="WELCOME BACK"
        title="Log in to RackStats"
        sub="Sign in to access your account."
      />
      <div className="panel">
        <div className="settings-panel">
          <h3>Log in</h3>
          <label>Email address</label>
          <input
            className="input"
            type="email"
            placeholder="you@example.com"
            value={loginEmail}
            onChange={e=>setLoginEmail(e.target.value)}
          />
          <label>Password</label>
          <input
            className="input"
            type="password"
            placeholder="Your password"
            value={loginPassword}
            onChange={e=>setLoginPassword(e.target.value)}
          />
          <button
            className="primary-btn signup-submit"
            disabled={authLoading}
            onClick={async()=>{
              if (!loginEmail.trim() || !loginPassword) {
                setToast('Please enter your email and password.');
                return;
              }

              setAuthLoading(true);
              try {
                const { error } = await supabase.auth.signInWithPassword({
                  email: loginEmail.trim(),
                  password: loginPassword
                });

                if (error) {
                  setToast(error.message);
                  return;
                }

                // The auth listener sets the user, and the user-ID effect then loads
                // leagues, roles and league data (or routes to league setup).
                setLoginPassword('');
                setToast('Logged in successfully!');
              } catch (err) {
                setToast(err?.message || 'Could not log in.');
              } finally {
                setAuthLoading(false);
              }
            }}
          >
            {authLoading ? 'Logging in...' : 'Log in'}
          </button>
          <p style={{marginTop:16,textAlign:'center'}}>
            Need an account?{' '}
            <button type="button" className="text-btn" onClick={switchAuthMode}>
              Create account
            </button>
          </p>
        </div>
      </div>
    </div>
  ) : (
  <div className="page-stack">
    <SectionTitle
      eyebrow="WELCOME TO RACKSTATS"
      title="Join the league"
      sub="Create your player account to follow fixtures, track results and compete."
    />
    <div className="panel">
      <div className="settings-panel">
        <h3>Create your account</h3>
        <p>Enter your details to get started.</p>
        <label>Full name</label>
        <input
  className="input"
  placeholder="Your full name"
  value={signupName}
  onChange={e=>setSignupName(e.target.value)}
/>
        <label>Email address</label>
       <input
  className="input"
  type="email"
  placeholder="you@example.com"
  value={signupEmail}
  onChange={e=>setSignupEmail(e.target.value)}
/>
        <label>Password</label>
        <input
  className="input"
  type="password"
  placeholder="Create a password"
  value={signupPassword}
  onChange={e=>setSignupPassword(e.target.value)}
/>
        <label>League invitation code</label>
        <input
  className="input"
  placeholder="Enter code (optional)"
  value={signupCode}
  onChange={e=>setSignupCode(e.target.value)}
/>
        <button
          className="primary-btn signup-submit"
        onClick={async()=>{
  if (!signupName.trim() || !signupEmail.trim() || !signupPassword) {
    setToast('Please fill in your name, email and password.');
    return;
  }

  if (signupPassword.length < 6) {
    setToast('Password must be at least 6 characters.');
    return;
  }

  setAuthLoading(true);
  setToast('Creating your account...');

  try {
    const { data: signUpData, error } = await supabase.auth.signUp({
      email: signupEmail.trim(),
      password: signupPassword,
      options: {
        data: {
          full_name: signupName.trim(),
          invitation_code: signupCode.trim()
        }
      }
    });

    if (error) {
      setToast(error.message);
      return;
    }

    // With email confirmation on, Supabase returns a user with no identities
    // (and no error) when the email is already registered.
    if (signUpData.user && Array.isArray(signUpData.user.identities) && signUpData.user.identities.length === 0) {
      setLoginEmail(signupEmail.trim());
      setSignupPassword('');
      setAuthMode('login');
      setToast('An account with this email already exists. Please log in.');
      return;
    }

    setSignupPassword('');

    if (signUpData.session) {
      // Immediate session: the auth listener loads the workspace and routes to
      // the dashboard, or to league setup if the user has no leagues yet.
      setToast('Account created successfully!');
    } else {
      setLoginEmail(signupEmail.trim());
      setAuthMode('login');
      setToast('Account created! Check your email to confirm it, then log in.');
    }
  } catch (err) {
    setToast(err?.message || 'Could not create your account.');
  } finally {
    setAuthLoading(false);
  }
}}
          disabled={authLoading}
        >
          {authLoading ? 'Creating account...' : 'Create account'}
   </button>

        <p style={{marginTop:16,textAlign:'center'}}>
          Already have an account?{' '}
          <button
            type="button"
            className="text-btn"
            onClick={switchAuthMode}
          >
            Log in
          </button>
        </p>		
            </div>
    </div>
  </div>
  )
);
const renderAdmin=()=>{const tabs=['Awaiting review','Matches','1v1 fixtures','Teams','Players','Leagues','Venues','Members','Settings'];const reviewQueue=awaitingReview(resultsState,{leagueId:activeLeague,matches:leagueMatches,challenges:leagueChallenges});const reviewReady=resultsState.status==='ready'&&resultsState.leagueId===activeLeague;const tabLabel=t=>t==='Awaiting review'&&reviewReady?`Awaiting review (${reviewQueue.length})`:t;return <div className="page-stack"><SectionTitle eyebrow="CONTROL ROOM" title="Admin" sub="Manage the league, fixtures, rosters and match-night queues." action={<button className="secondary-btn" onClick={resetDemo}>Reload league data</button>}/><div className="admin-tabs">{tabs.map(t=><button key={t} className={adminTab===t?'active':''} onClick={()=>setAdminTab(t)}>{tabLabel(t)}</button>)}</div>{adminTab==='Awaiting review'&&<AdminReviewQueue items={reviewQueue}/>}{adminTab==='Matches'&&<AdminMatches items={leagueMatches} type="team"/>}{adminTab==='1v1 fixtures'&&<AdminMatches items={leagueChallenges} type="challenge"/>}{adminTab==='Teams'&&<div className="panel"><div className="admin-head"><div><h3>Teams</h3><p>Manage league rosters and standings.</p></div><button className="primary-btn" onClick={()=>setModal({kind:'team'})}><Plus size={15}/> Add team</button></div><div className="admin-list">{teams.map(t=><div className="admin-row" key={t.id}><div className="team-mark">{t.name.slice(0,2).toUpperCase()}</div><div className="admin-row-main"><strong>{t.name}</strong><small>{(t.players||[]).filter(id=>!archivedIds.includes(id)).length} rostered players · {t.played} played</small></div><button className="icon-btn" onClick={()=>setModal({kind:'edit-team',item:t})}><Pencil size={15}/></button><button className="icon-btn danger-icon" onClick={()=>remove('teams',t.id)}><Trash2 size={15}/></button></div>)}</div></div>}{adminTab==='Players'&&<div className="panel"><div className="admin-head"><div><h3>Players</h3><p>Profiles and player statistics.</p></div><div className="admin-head-actions">{archiveToggle}<button className="primary-btn" onClick={()=>setModal({kind:'player'})}><Plus size={15}/> Add player</button></div></div><div className="admin-list">{visiblePlayers(leaguePlayers(players,activeLeague,teams),{showArchived}).map(p=><div className="admin-row" key={p.id}><PlayerAvatar p={p}/><div className="admin-row-main"><strong>{p.name}</strong>{archivedBadge(p)}<small>{teamBy(p.teamId)?.name||'No team'}{oneVOneRank(p.id)?` · 1v1 #${oneVOneRank(p.id)}`:''}</small></div><button className="icon-btn" onClick={()=>setModal({kind:'edit-player',item:p})}><Pencil size={15}/></button><button className="secondary-btn" onClick={()=>openOpeningStats(p)}><SlidersHorizontal size={15}/> Opening stats</button>{archiveSupported&&(isArchived(p)?<button className="secondary-btn" onClick={()=>setModal({kind:'restore-player',item:p})}>Restore</button>:<button className="secondary-btn" onClick={()=>setModal({kind:'archive-player',item:p})}>Archive</button>)}<button className="icon-btn danger-icon" onClick={()=>remove('players',p.id)}><Trash2 size={15}/></button></div>)}</div></div>}{adminTab==='Leagues'&&<div className="panel"><div className="admin-head"><div><h3>Leagues</h3><p>Support for up to five active leagues.</p></div><button className="primary-btn" disabled={data.leagues.length>=5} onClick={()=>setModal({kind:'league'})}><Plus size={15}/> Add league</button></div><div className="admin-list">{data.leagues.map(l=><div className="admin-row" key={l.id}><div className="admin-row-main"><strong>{l.name}</strong><small>{l.season} · Code: {l.inviteCode||'Not available'}</small></div>
<button className="secondary-btn" onClick={async()=>{if(!l.inviteCode){setToast('No invite code available');return;}try{await navigator.clipboard.writeText(l.inviteCode);setToast('Invite code copied');}catch{setToast('Could not copy invite code');}}}>Copy code</button><button className="secondary-btn" onClick={async()=>{const shareText=`Join my RackStats league "${l.name}" using code: ${l.inviteCode}`;if(navigator.share){try{await navigator.share({title:`Join ${l.name}`,text:shareText});}catch{} }else{try{await navigator.clipboard.writeText(shareText);setToast('League invite copied');}catch{setToast('Could not share invite');}}}}>Share league</button><button className="icon-btn" onClick={()=>switchLeague(l.id,{nextPage:'admin',successToast:'Active league changed'})}><CheckCircle2 size={16}/></button><button className="icon-btn" onClick={()=>setModal({kind:'edit-league',item:l})}><Pencil size={15}/></button></div>)}</div></div>}{adminTab==='Venues'&&<div className="panel"><div className="admin-head"><div><h3>Venues & tables</h3><p>Venue details and table availability.</p></div><button className="primary-btn" onClick={()=>setModal({kind:'venue'})}><Plus size={15}/> Add venue</button></div><div className="admin-list">{data.venues.map(v=><div className="admin-row" key={v.id}><div className="venue-symbol"><MapPin size={17}/></div><div className="admin-row-main"><strong>{v.name}</strong><small>{v.location} · {v.tables} tables</small></div><button className="icon-btn" onClick={()=>setModal({kind:'edit-venue',item:v})}><Pencil size={15}/></button><button className="icon-btn danger-icon" onClick={()=>remove('venues',v.id)}><Trash2 size={15}/></button></div>)}</div></div>}
{adminTab==='Members'&&<div className="panel"><div className="admin-head"><div><h3>League members</h3><p>Manage access and member roles.</p></div><span className="pill">{leagueMembers.length} members</span></div>{!canManageLeagueMembers(currentRole)&&<p className="muted-copy">Only the league owner can change roles or remove members.</p>}<div className="admin-list">{leagueMembers.map(member=><div className="admin-row" key={member.user_id}><div className="admin-row-main"><strong>{member.user_id===user?.id?'You':member.user_id.slice(0,8)+'...'}</strong><small>{member.role.charAt(0).toUpperCase()+member.role.slice(1)}</small></div>{canManageLeagueMembers(currentRole)&&member.role!=='owner'&&<><button className="secondary-btn" onClick={async()=>{const newRole=member.role==='player'?'organiser':'player';const {error}=await supabase.rpc('update_league_member_role',{p_league_id:activeLeague,p_user_id:member.user_id,p_new_role:newRole});if(error){setToast(error.message);return;}const {data:updated}=await supabase.from('league_members').select('user_id,role').eq('league_id',activeLeague);setLeagueMembers(updated??[]);setToast('Member role updated');}}>{member.role==='player'?'Make organiser':'Make player'}</button><button className="icon-btn danger-icon" onClick={async()=>{if(!window.confirm('Remove this member from the league?'))return;const {error}=await supabase.rpc('remove_league_member',{p_league_id:activeLeague,p_user_id:member.user_id});if(error){setToast(error.message);return;}setLeagueMembers(current=>current.filter(m=>m.user_id!==member.user_id));setToast('Member removed');}}><Trash2 size={15}/></button></>}</div>)}</div></div>}
{adminTab==='Settings'&&<div className="panel settings-panel"><div className="settings-line"><div><strong>Match reminders</strong><p>Reminder timing preference for players.</p></div><select className="select" defaultValue="60"><option value="15">15 minutes</option><option value="30">30 minutes</option><option value="60">60 minutes</option><option value="120">2 hours</option></select></div><div className="settings-line"><div><strong>In-app notifications</strong><p>Queue and match-start banners.</p></div><span className="pill green-pill">Enabled in prototype</span></div><div className="settings-line"><div><strong>Email delivery</strong><p>Requires a backend email provider and scheduled server job.</p></div><span className="pill warning-pill">Not connected</span></div><div className="settings-line"><div><strong>Google Calendar sync</strong><p>Individual player account connection was not authorised.</p></div><span className="pill">Not connected</span></div><div className="settings-line"><div><strong>Data storage</strong><p>Prototype currently saves to this browser's local storage.</p></div><span className="pill warning-pill">Local only</span></div></div>}</div>};
  // Admin › Awaiting review (step 5c): open results (pending, confirmed,
  // disputed) from the already-loaded league results. No queries and no review
  // actions here; approve / override / reject stay on Match details.
  function AdminReviewQueue({items}){
    const head=<div className="admin-head"><div><h3>Awaiting review</h3><p>Open results waiting for confirmation or organiser review. Open a result to review it.</p></div>{resultsState.status==='ready'&&resultsState.leagueId===activeLeague&&<span className="pill">{items.length} open</span>}</div>;
    if(resultsState.status==='idle'||resultsState.status==='loading'||resultsState.leagueId!==activeLeague)return <div className="panel">{head}<p className="muted-copy">Loading results…</p></div>;
    if(resultsState.status==='unavailable')return <div className="panel">{head}<p className="muted-copy">Match results are not available on this server yet.</p></div>;
    if(resultsState.status==='error')return <div className="panel">{head}<p className="muted-copy">Could not load results: {resultsState.error}</p><button className="secondary-btn" onClick={()=>resultsLoader.loadLeague(activeLeague)}>Try again</button></div>;
    if(!items.length)return <div className="panel">{head}<p className="muted-copy">No results are awaiting review.</p></div>;
    return <div className="panel">{head}<div className="admin-list">{items.map(({key,type,fixture:m,version:v})=>{const ch=type==='challenge';return <div className="admin-row" key={key}><div className={cx('admin-status-icon',v.status==='disputed'?'live-bg':v.status==='confirmed'?'done-bg':'upcoming-bg')}>{ch?<Swords size={16}/>:<CalendarDays size={16}/>}</div><div className="admin-row-main"><strong>{!m?'Fixture not loaded':ch?`${playerBy(m.playerAId)?.name||'Player'} vs ${playerBy(m.playerBId)?.name||'Player'}`:`${teamBy(m.homeId)?.name||'Team'} vs ${teamBy(m.awayId)?.name||'Team'}`}</strong><small>{ch?'1v1 challenge':'Team fixture'}{m?` · ${fmtFull(m.date)}`:''}</small><small>{v.statusLabel}{v.isCorrection?' · organiser correction':''}{v.isImport?' · historical import':''} · {v.homeScore??'—'}–{v.awayScore??'—'}{v.createdAt?` · recorded ${fmtFull(v.createdAt)}`:''}</small></div><button className="secondary-btn" disabled={!m} onClick={()=>{if(m)openMatch(m,type,'review')}}>Open match details <ArrowRight size={14}/></button></div>})}</div></div>;
  }
  function AdminMatches({items,type}){const ch=type==='challenge';return <div className="panel"><div className="admin-head"><div><h3>{ch?'1v1 fixtures':'Team fixtures'}</h3><p>Scores, status, venue, table and queue order.</p></div><button className="primary-btn" onClick={()=>setModal({kind:ch?'challenge':'match'})}><Plus size={15}/> Add fixture</button></div><div className="admin-list">{items.sort((a,b)=>new Date(a.date)-new Date(b.date)).map(m=><div className="admin-row" key={m.id}><div className={cx('admin-status-icon',m.status==='In Progress'?'live-bg':m.status==='Finished'?'done-bg':'upcoming-bg')}>{ch?<Swords size={16}/>:<CalendarDays size={16}/>}</div><div className="admin-row-main"><strong>{ch?`${playerBy(m.playerAId)?.name||'Player'} vs ${playerBy(m.playerBId)?.name||'Player'}`:`${teamBy(m.homeId)?.name||'Team'} vs ${teamBy(m.awayId)?.name||'Team'}`}</strong><small>{fmtFull(m.date)} · {venueBy(m.venueId)?.name||'Venue'} · Table {m.table} · Queue #{m.queue||'—'}</small><small>{m.status}{m.status==='Finished'?` · ${ch?m.scoreA+'–'+m.scoreB:m.homeScore+'–'+m.awayScore}`:''}</small></div><button className="icon-btn" title="Edit" onClick={()=>setModal({kind:'edit-'+(ch?'challenge':'match'),item:m})}><Pencil size={15}/></button><button className="icon-btn danger-icon" title="Delete" onClick={()=>remove(ch?'challenges':'matches',m.id)}><Trash2 size={15}/></button></div>)}</div></div>}

  const renderModal=()=>{if(!modal)return null;const kind=modal.kind;const item=modal.item||{};const isEdit=kind.startsWith('edit-');const baseKind=isEdit?kind.slice(5):kind;const submit=async e=>{e.preventDefault();const fd=new FormData(e.currentTarget);const v=Object.fromEntries(fd.entries());if(['adjust-opening-stats','archive-player','restore-player'].includes(kind)){
  // Opening stats, archive and restore go through the organiser functions only
  // (src/playerAdmin.js). Player statistics are never written directly; the
  // database checks permissions and validity. On success the league data
  // (players, teams, fixtures) is refreshed quietly.
  if(playerAdminRef.current)return;
  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  let r,failPrefix,success;
  if(kind==='adjust-opening-stats'){
    if(modal.opening?.status!=='ready')return;
    failPrefix='Could not change opening stats: ';success='Opening stats updated. Official totals have been recalculated.';
    const pre=openingStatsReasonError(v.reason);if(pre){setToast(failPrefix+pre);return;}
  }else{
    const archiving=kind==='archive-player';
    failPrefix=archiving?'Could not archive player: ':'Could not restore player: ';success=archiving?'Player archived.':'Player restored.';
    const pre=archiving?archiveReasonError(v.reason):restoreReasonError(v.reason);if(pre){setToast(failPrefix+pre);return;}
  }
  playerAdminRef.current=true;
  setPlayerAdminBusy(true);
  try{
    r=kind==='adjust-opening-stats'
      ?await setOpeningStats(supabase,{playerId:item.id,opening:modal.opening.opening,form:v,reason:v.reason})
      :kind==='archive-player'?await archivePlayer(supabase,{playerId:item.id,reason:v.reason})
      :await restorePlayer(supabase,{playerId:item.id,reason:v.reason});
    if(r.status==='unchanged'){setToast(r.message);return;}
    if(r.status!=='ok'){setToast(failPrefix+r.message);return;}
    setModal(null);
    setToast(success);
    if(leagueRequestRef.current!==leagueRequest)return;
    const refreshed=await refreshLeagueQuietly(leagueId,leagueRequest);
    if(!refreshed&&leagueRequestRef.current===leagueRequest)setToast('Saved, but the page could not refresh. Reload to see the latest players.');
  }finally{
    playerAdminRef.current=false;
    setPlayerAdminBusy(false);
  }
  return;
}
if(['approve-result','override-result','reject-result'].includes(kind)){
  // Organiser review through organiser_review_match_result (src/resultReview.js).
  // The database decides who may review. After an approval the fixture is
  // Finished and player totals are recalculated on the server, so results and
  // league data refresh quietly; a rejection refreshes results only.
  if(reviewingRef.current)return;
  const rejecting=kind==='reject-result';
  const verb=rejecting?'reject':'approve';
  if(kind!=='approve-result'){const err=reviewReasonError(v.reason,rejecting?'A rejection':'An override');if(err){setToast(`Could not ${verb} result: ${err}`);return;}}
  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  reviewingRef.current=true;
  setReviewing(true);
  try{
    const r=kind==='approve-result'?await approveResult(supabase,{submissionId:item.id})
      :kind==='override-result'?await overrideApproveResult(supabase,{submissionId:item.id,reason:v.reason})
      :await rejectResult(supabase,{submissionId:item.id,reason:v.reason});
    if(r.status!=='ok'){setToast(`Could not ${verb} result: ${r.message}`);return;}
    setModal(null);
    setToast(rejecting?'Result rejected. A new result can now be submitted.':'Result approved. The fixture is now Finished.');
    if(leagueRequestRef.current!==leagueRequest)return;
    const [,refreshed]=await Promise.all([resultsLoader.loadLeague(leagueId,{quiet:true}),rejecting?true:refreshLeagueQuietly(leagueId,leagueRequest)]);
    if(!refreshed&&leagueRequestRef.current===leagueRequest)setToast('Result saved, but the page could not refresh. Reload to see the latest totals.');
  }finally{
    reviewingRef.current=false;
    setReviewing(false);
  }
  return;
}
if(['confirm-result','dispute-result'].includes(kind)){
  // Confirm / dispute through respond_to_match_result (src/resultResponses.js).
  // The database decides who may respond; on success the results panel and its
  // details refresh quietly.
  if(respondingRef.current)return;
  const verb=kind==='confirm-result'?'confirm':'dispute';
  if(kind==='dispute-result'){const err=disputeReasonError(v.reason);if(err){setToast('Could not dispute result: '+err);return;}}
  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  respondingRef.current=true;
  setResponding(true);
  try{
    const r=await respondToMatchResult(supabase,{submissionId:item.id,response:kind==='confirm-result'?'confirmed':'disputed',reason:v.reason});
    if(r.status!=='ok'){setToast(`Could not ${verb} result: ${r.message}`);return;}
    setModal(null);
    setToast(kind==='confirm-result'?'Your confirmation has been recorded.':'Result disputed. An organiser will review it.');
    if(leagueRequestRef.current===leagueRequest)await resultsLoader.loadLeague(leagueId,{quiet:true});
  }finally{
    respondingRef.current=false;
    setResponding(false);
  }
  return;
}
if(kind==='submit-result'){
  // Submits a player result through submit_match_result (src/resultSubmission.js).
  // The database checks eligibility and validity; on success the results panel
  // is refreshed quietly. Stats are not submitted in this step.
  if(submittingResultRef.current)return;
  const type=modal.type;
  const fixture=(type==='challenge'?data.challenges:data.matches).find(x=>x.id===item.id)||item;
  const form=type==='challenge'?{scoreA:v.scoreA,scoreB:v.scoreB}:{games:readResultGames(v,resultRows(fixture))};
  const built=buildResultSubmission({type,fixture,form,players});
  if(built.error){setToast('Could not submit result: '+built.error);return;}
  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  submittingResultRef.current=true;
  setSubmittingResult(true);
  try{
    const r=await submitMatchResult(supabase,built.args);
    if(r.status!=='ok'){setToast('Could not submit result: '+r.message);return;}
    setModal(null);
    setToast('Result submitted. Your opponent can now confirm or dispute it.');
    if(leagueRequestRef.current===leagueRequest)await resultsLoader.loadLeague(leagueId,{quiet:true});
  }finally{
    submittingResultRef.current=false;
    setSubmittingResult(false);
  }
  return;
}
if(['match','challenge'].includes(baseKind)){
  // Saves the fixture to Supabase (`matches` or `challenges`). New fixtures send every
  // column; edits send only changed columns (see buildFixtureWrite in src/fixtures.js).
  // React state is updated only after a successful save. On failure the modal stays open.
  const isChallenge=baseKind==='challenge';
  const failPrefix=isEdit?'Could not update fixture: ':'Could not create fixture: ';
  if(savingFixtureRef.current)return;
  const write=buildFixtureWrite({isChallenge,form:v,current:isEdit?item:null,leagueId:activeLeague,teams,players,venues:data.venues});
  if(write.error){setToast(failPrefix+write.error);return;}
  if(write.unchanged){setToast('No changes to save');setModal(null);return;}
  const saved=await persistFixture({isChallenge,id:isEdit?item.id:null,values:write.values,failPrefix});
  if(!saved)return;
  setToast(isEdit?'Fixture updated':'Fixture created');
}else if(kind==='edit-player'){
  // Updates the existing Supabase `players` row (matched by its UUID and the active league UUID).
  // Only name and team (or No team) are sent. Statistics are never written here: official totals are
  // recalculated from opening stats (Adjust opening stats, organiser_set_opening_stats) and
  // approved results. React state is updated only after
  // a successful save, using the returned row. On failure the modal stays open.
  if(savingPlayerRef.current)return;
  const name=(v.name||'').trim();
  if(!name){setToast('Could not update player: please enter a name.');return;}
  if(!isUuid(item.id)){setToast('Could not update player: this player has not been saved to the server.');return;}
  if(!isUuid(activeLeague)){setToast('Could not update player: the active league has not been saved to the server.');return;}
  const team=resolvePlayerTeam(v.teamId,teams);
  if(!team.ok){setToast('Could not update player: choose a team in this league, or No team.');return;}

  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  const playerPayload={
    name,
    team_id:team.teamId
  };

  savingPlayerRef.current=true;
  try{
    const {data:rows,error}=await supabase
      .from('players')
      .update(playerPayload)
      .eq('id',item.id)
      .eq('league_id',leagueId)
      .select(playerLoader.columns());

    if(error){setToast('Could not update player: '+error.message);return;}

    // RLS or a missing row makes the update match 0 rows without an error.
    const row=rows?.[0];
    if(!row?.id){
      setToast('Could not update player: you may not have permission to edit players in this league, or the player no longer exists.');
      return;
    }

    const savedPlayer=mapPlayerRow(row);

    // Only touch state if the same league is still loaded (no switch or reload in the meantime).
    if(leagueRequestRef.current===leagueRequest&&row.league_id===leagueId){
      setData(d=>({
        ...d,
        // Avatar uploads are still local-only, so keep any unsaved local avatar on screen.
        players:d.players.map(p=>p.id===savedPlayer.id?{...savedPlayer,avatar:savedPlayer.avatar||p.avatar||''}:p),
        // Move the player between team rosters if their team changed.
        teams:d.teams.map(t=>{
          const others=(t.players||[]).filter(id=>id!==savedPlayer.id);
          return t.id===savedPlayer.teamId?{...t,players:[...others,savedPlayer.id]}:{...t,players:others};
        })
      }));
    }

    setToast('Player updated');
    setModal(null);
  }catch(err){
    setToast('Could not update player: '+(err?.message||'Unknown error'));
  }finally{
    savingPlayerRef.current=false;
  }
  return;
}else if(kind==='player'){
  // Inserts into Supabase `players`. React state is updated only after a successful insert,
  // using the returned row (with its real UUID). On failure the modal stays open.
  if(savingPlayerRef.current)return;
  const name=(v.name||'').trim();
  if(!name){setToast('Could not add player: please enter a name.');return;}
  if(!isUuid(activeLeague)){setToast('Could not add player: the active league has not been saved to the server.');return;}
  const team=resolvePlayerTeam(v.teamId,teams);
  if(!team.ok){setToast('Could not add player: choose a team in this league, or No team.');return;}

  const leagueId=activeLeague;
  const leagueRequest=leagueRequestRef.current;
  savingPlayerRef.current=true;
  try{
    const {data:row,error}=await supabase
      .from('players')
      .insert({
        league_id:leagueId,
        team_id:team.teamId,
        name
      })
      .select(playerLoader.columns())
      .single();

    if(error){setToast('Could not add player: '+error.message);return;}
    if(!row?.id){setToast('Player was saved, but could not be loaded. Please refresh.');setModal(null);return;}

    const savedPlayer=mapPlayerRow(row);

    // Only touch state if the same league is still loaded (no switch or reload in the meantime).
    if(leagueRequestRef.current===leagueRequest&&row.league_id===leagueId){
      setData(d=>({
        ...d,
        players:[...d.players.filter(p=>p.id!==savedPlayer.id),savedPlayer],
        teams:d.teams.map(t=>t.id===savedPlayer.teamId
          ?{...t,players:[...(t.players||[]).filter(id=>id!==savedPlayer.id),savedPlayer.id]}
          :t)
      }));
    }

    setToast('Player added');
    setModal(null);
  }catch(err){
    setToast('Could not add player: '+(err?.message||'Unknown error'));
  }finally{
    savingPlayerRef.current=false;
  }
  return;
}else if(['team','edit-team'].includes(kind)){
  const teamPayload={
    league_id:v.leagueId||activeLeague,
    name:v.name,
    // When editing, blank fields keep the team's existing values so stats are never reset to 0.
    played:numOr(v.played,isEdit?item.played:0),
    wins:numOr(v.wins,isEdit?item.wins:0),
    losses:numOr(v.losses,isEdit?item.losses:0),
    points:numOr(v.points,isEdit?item.points:0)
  };

  const result=isEdit
    ? await supabase.from('teams').update(teamPayload).eq('id',item.id).select().single()
    : await supabase.from('teams').insert(teamPayload).select().single();

  if(result.error){
    setToast('Could not save team: '+result.error.message);
    return;
  }

  const row=result.data;
  const savedTeam={
    id:row.id,
    name:row.name,
    leagueId:row.league_id,
    players:isEdit?(item.players||[]):[],
    played:Number(row.played)||0,
    wins:Number(row.wins)||0,
    losses:Number(row.losses)||0,
    points:Number(row.points)||0
  };

  setData(d=>({
    ...d,
    teams:isEdit
      ? (teamPayload.league_id===activeLeague
          ? d.teams.map(t=>t.id===item.id?savedTeam:t)
          : d.teams.filter(t=>t.id!==item.id))
      : (teamPayload.league_id===activeLeague
          ? [...d.teams,savedTeam]
          : d.teams)
  }));

  setToast(isEdit?'Team updated':'Team added');
}else if(kind==='edit-league'){
  // TEMPORARY, LOCAL-ONLY: league edits are not yet saved to Supabase.
  // They last until the next refresh or league reload. Migrate with an owner-only update (migration step 8).
  update('leagues',item.id,{name:v.name,season:v.season||'2026 Season'});
  setToast('League updated on this device only. Not yet saved to the server.');
}else if(kind==='league'){
  // Creates the league in Supabase via the existing create_league RPC.
  // The league ID is always the UUID returned by Supabase, never uid().
  if(creatingLeagueRef.current)return;
  const name=(v.name||'').trim();
  const season=(v.season||'').trim()||'2026 Season';
  if(name.length<2){setToast('League name must be at least 2 characters.');return;}

  creatingLeagueRef.current=true;
  try{
    const {data:result,error}=await supabase.rpc('create_league',{p_name:name,p_season:season});
    if(error){setToast('Could not create league: '+error.message);return;}

    const createdLeague=Array.isArray(result)?result[0]:result;
    if(!createdLeague?.id||!isUuid(createdLeague.id)){
      setToast('The league was created, but its details could not be loaded. Please refresh.');
      setModal(null);
      return;
    }

    setModal(null);

    // Reload all of the user's leagues and roles from Supabase, then load the new league.
    const workspace=await loadUserWorkspace(user.id,createdLeague.id);
    if(!workspace||!workspace.ok)return;

    if(!workspace.leagues.some(l=>l.id===createdLeague.id)){
      setToast('The league was created, but it is not visible to your account yet. Please log out and back in.');
      return;
    }

    setToast(workspace.leagueLoaded?'League created successfully!':'League created, but its data could not be loaded.');
  }catch(err){
    setToast('Could not create league: '+(err?.message||'Unknown error'));
  }finally{
    creatingLeagueRef.current=false;
  }
  return;
}else if(['venue','edit-venue'].includes(kind)){const vnu={name:v.name,location:v.location,tables:Number(v.tables||1)};if(isEdit)update('venues',item.id,vnu);else add('venues',vnu);setToast(isEdit?'Venue updated':'Venue added');}setModal(null)};
    const field=(label,name,def='',type='text',opts=null,required=false)=><label className="form-field"><span>{label}</span>{opts?<select name={name} defaultValue={def} required={required}>{opts.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select>:<input name={name} type={type} defaultValue={def} required={required}/>}</label>;
    let title='';let fields=[];
    if(baseKind==='match'||baseKind==='challenge'){const ch=baseKind==='challenge';title=(isEdit?'Edit ':'New ')+(ch?'1v1 fixture':'team fixture');const teamOpts=teams.map(t=>({value:t.id,label:t.name})),venueOpts=fixtureVenueOptions(data.venues);const pick=(cur,fallback)=>isEdit?(cur||''):(cur||fallback);const opts=(list,cur)=>fixtureSelectOptions(list,cur,{isEdit});fields=[field('Date & time','date',isEdit?toDateTimeLocal(item.date):'2026-10-24T18:00','datetime-local',null,true),...(ch?[field('Player A','playerAId',pick(item.playerAId,activePlayers(players)[0]?.id),'text',opts(playerOptions(players,item.playerAId),item.playerAId),!isEdit),field('Player B','playerBId',pick(item.playerBId,activePlayers(players)[1]?.id),'text',opts(playerOptions(players,item.playerBId),item.playerBId),!isEdit),field('Race to (blank = not set)','raceTo',item.raceTo??'','number')]:[field('Home team','homeId',pick(item.homeId,teams[0]?.id),'text',opts(teamOpts,item.homeId),!isEdit),field('Away team','awayId',pick(item.awayId,teams[1]?.id),'text',opts(teamOpts,item.awayId),!isEdit),field('Race to per game (blank = not set)','raceTo',item.raceTo??'','number'),field('Games count (blank = not set)','gamesCount',item.gamesCount??'','number')]),field('Venue','venueId',pick(item.venueId,venueOpts[0]?.value),'text',opts(venueOpts,item.venueId),!isEdit),field('Table number','table',isEdit?(item.table||''):1,'number'),field('Queue position','queue',isEdit?(item.queue||''):1,'number'),field('Status','status',item.status||'Upcoming','text',(item.status==='Finished'?['Finished']:FIXTURE_STATUSES).map(s=>({value:s,label:s}))),...(ch?[field('Player A score','scoreA',item.scoreA||0,'number'),field('Player B score','scoreB',item.scoreB||0,'number')]:[field('Home score','homeScore',item.homeScore||0,'number'),field('Away score','awayScore',item.awayScore||0,'number')])];}
    else if(['approve-result','override-result','reject-result'].includes(kind)){const ch=modal.type==='challenge';const fx=modal.fixture||{};
      const home=ch?playerBy(fx.playerAId)?.name||'Player A':teamBy(fx.homeId)?.name||'Home',away=ch?playerBy(fx.playerBId)?.name||'Player B':teamBy(fx.awayId)?.name||'Away';
      const summary=<p className="form-hint" key="summary"><strong>{home} {item.homeScore??0} – {item.awayScore??0} {away}</strong> · {item.statusLabel}</p>;
      const effects=<p className="form-hint" key="effects">The fixture will be marked Finished with this score and player totals will be updated. An approved result cannot simply be undone; it can only be changed later by an organiser correction or reversal.</p>;
      const note=<p className="form-hint" key="note">{REVIEW_PARTICIPANT_NOTE}</p>;
      if(kind==='approve-result'){title='Approve result';fields=[summary,<p className="form-hint" key="sure">Approve this result? Both sides have confirmed it.</p>,effects,note];}
      else if(kind==='override-result'){title='Approve with override';fields=[summary,<p className="form-hint" key="warn"><strong>Warning: {item.status==='disputed'?'this result is disputed.':'this result has not been confirmed by both sides.'} Approving it now bypasses the normal confirmation process.</strong></p>,effects,field('Reason for the override (at least 10 characters)','reason','','text',null,true),note];}
      else{title='Reject result';fields=[summary,<p className="form-hint" key="sure">Reject this result? The fixture stays open and a new result can be submitted.</p>,field('Reason for rejecting (at least 10 characters)','reason','','text',null,true),note];}}
    else if(['confirm-result','dispute-result'].includes(kind)){const ch=modal.type==='challenge';const fx=modal.fixture||{};
      const home=ch?playerBy(fx.playerAId)?.name||'Player A':teamBy(fx.homeId)?.name||'Home',away=ch?playerBy(fx.playerBId)?.name||'Player B':teamBy(fx.awayId)?.name||'Away';
      const summary=<p className="form-hint" key="summary"><strong>{home} {item.homeScore??0} – {item.awayScore??0} {away}</strong> · {item.statusLabel}</p>;
      if(kind==='confirm-result'){title='Confirm result';fields=[summary,<p className="form-hint" key="sure">Are you sure this result is correct? Your confirmation cannot be undone. An organiser then reviews and approves it.</p>,<p className="form-hint" key="note">{OPPOSING_SIDE_NOTE}</p>];}
      else{title='Dispute result';fields=[summary,field('Reason for the dispute (at least 3 characters)','reason','','text',null,true),<p className="form-hint" key="sure">A dispute cannot be undone. An organiser reviews disputed results.</p>,<p className="form-hint" key="note">{OPPOSING_SIDE_NOTE}</p>];}}
    else if(kind==='submit-result'){const ch=modal.type==='challenge';const fx=item;title='Submit result';
      if(ch){fields=[field(`${playerBy(fx.playerAId)?.name||'Player A'} frames`,'scoreA','','number',null,true),field(`${playerBy(fx.playerBId)?.name||'Player B'} frames`,'scoreB','','number',null,true)];}
      else{const rows=resultRows(fx);const pick=list=>[{value:'',label:'— Choose player —'},...list.map(p=>({value:p.id,label:p.name}))];const homeOpts=pick(teamRoster(activePlayers(players),fx.homeId)),awayOpts=pick(teamRoster(activePlayers(players),fx.awayId));const homeName=teamBy(fx.homeId)?.name||'Home',awayName=teamBy(fx.awayId)?.name||'Away';
        fields=Array.from({length:rows},(_,i)=>[field(`Game ${i+1}: ${homeName} player`,`g${i}_home`,'','text',homeOpts,true),field(`Game ${i+1}: ${awayName} player`,`g${i}_away`,'','text',awayOpts,true),field(`Game ${i+1}: ${homeName} frames`,`g${i}_hf`,'','number',null,true),field(`Game ${i+1}: ${awayName} frames`,`g${i}_af`,'','number',null,true)]).flat();
        if(!fx.gamesCount)fields.push(<div className="form-hint" key="rows"><button type="button" className="secondary-btn" onClick={()=>setModal(md=>({...md,rows:(md.rows||1)+1}))}><Plus size={14}/> Add game</button>{' '}{rows>1&&<button type="button" className="secondary-btn" onClick={e=>{const n=Math.max(1,rows-1);setResultPreview(teamScore(readResultGames(Object.fromEntries(new FormData(e.currentTarget.form).entries()),n)));setModal(md=>({...md,rows:n}))}}><Trash2 size={14}/> Remove last game</button>}</div>);
        fields.push(<p className="form-hint" key="score"><strong>Team score (games won): {homeName} {resultPreview.home} – {resultPreview.away} {awayName}</strong></p>);}
      fields.push(<p className="form-hint" key="race">Race to {fx.raceTo}: the winner of {ch?'the match':'each game'} must reach {fx.raceTo}. Your opponent then confirms or disputes the result, and an organiser approves it.</p>);}
    else if(kind==='adjust-opening-stats'){const p=playerBy(item.id)||item;const st=modal.opening||{status:'loading'};title=`Adjust opening stats: ${p.name}`;
      const TOTAL={played:'played',wins:'wins',losses:'losses',frames_won:'framesWon',frames_lost:'framesLost',golden_breaks:'goldenBreaks',run_out_bnf:'runOutBnF',dry_breaks:'dryBreaks',successful_breaks:'successfulBreaks',pots_made:'potsMade',shots_taken:'shotsTaken'};
      const LABEL={played:'Matches played',wins:'Wins',losses:'Losses',frames_won:'Frames won',frames_lost:'Frames lost',golden_breaks:'Golden breaks',run_out_bnf:'Run out BnF',dry_breaks:'Dry breaks',successful_breaks:'Successful breaks',pots_made:'Pots made',shots_taken:'Shots taken'};
      if(st.status==='loading')fields=[<p className="form-hint" key="loading">Loading opening stats…</p>];
      else if(st.status!=='ready')fields=[<p className="form-hint" key="unavailable">{st.message}</p>];
      else fields=[<p className="form-hint" key="explain">Opening stats are the starting values. Official totals = opening stats + approved results. Only the values you change are sent.</p>,
        ...OPENING_STAT_KEYS.map(k=>field(`${LABEL[k]} (opening; official total ${p[TOTAL[k]]??0})`,k,st.opening[k],'number')),
        field('Reason for the change (at least 10 characters)','reason','','text',null,true)];}
    else if(kind==='archive-player'||kind==='restore-player'){const p=playerBy(item.id)||item;const archiving=kind==='archive-player';title=archiving?`Archive ${p.name}`:`Restore ${p.name}`;
      fields=[<p className="form-hint" key="effect">{archiving?'Archived players keep their results, statistics and history, but cannot be chosen for new fixtures or result submissions. They are hidden from player lists unless "Show archived" is on.':'The player becomes active again and can be chosen for new fixtures and result submissions.'}</p>,
        field(archiving?'Reason for archiving (at least 10 characters)':'Reason for restoring (at least 10 characters)','reason','','text',null,true)];}
    else if(kind==='player'){title='Add player';fields=[field('Full name','name','','text',null,true),field('Team','teamId',teams[0]?.id||'','text',[NO_TEAM_OPTION,...teams.map(t=>({value:t.id,label:t.name}))])];}
    else if(kind==='edit-player'){title='Edit player';fields=[field('Full name','name',item.name,'text',null,true),field('Team','teamId',item.teamId||'','text',[NO_TEAM_OPTION,...teams.map(t=>({value:t.id,label:t.name}))])];}
    else if(kind==='team'){title='Add team';fields=[field('Team name','name','','text',null,true),field('League','leagueId',activeLeague,'text',data.leagues.map(l=>({value:l.id,label:l.name})),true)];}
    else if(kind==='edit-team'){title='Edit team';fields=[field('Team name','name',item.name,'text',null,true),field('League','leagueId',item.leagueId,'text',data.leagues.map(l=>({value:l.id,label:l.name})),true),field('Played','played',item.played,'number'),field('Wins','wins',item.wins,'number'),field('Losses','losses',item.losses,'number'),field('Points','points',item.points,'number')];}
    else if(baseKind==='league'||baseKind==='edit-league'){title=isEdit?'Edit league':'Add league';fields=[field('League name','name',item.name||'','text',null,true),field('Season','season',item.season||'2026 Season')];}
    else if(baseKind==='venue'||baseKind==='edit-venue'){title=isEdit?'Edit venue':'Add venue';fields=[field('Venue name','name',item.name||'','text',null,true),field('Location','location',item.location||''),field('Number of tables','tables',item.tables||4,'number')];}
    const onFormChange=kind==='submit-result'&&modal.type!=='challenge'?e=>{const v=Object.fromEntries(new FormData(e.currentTarget).entries());setResultPreview(teamScore(readResultGames(v,resultRows(item))))}:undefined;
    return <Modal title={title} onClose={()=>setModal(null)} wide={kind==='edit-player'||kind==='submit-result'||kind==='adjust-opening-stats'}><form className="form-grid" onSubmit={submit} onChange={onFormChange}>{fields}{kind==='edit-player'&&<p className="form-hint">Statistics are recalculated from opening stats and approved results.</p>}{kind==='edit-league'&&<p className="form-hint">League edits are temporarily saved on this device only and will be lost on refresh.</p>}{(baseKind==='match'||baseKind==='challenge')&&<p className="form-hint">A fixture is marked Finished when an organiser approves its result. Results can only be submitted once race to is set.</p>}<div className="modal-actions"><button type="button" className="secondary-btn" onClick={()=>setModal(null)}>Cancel</button>{kind==='submit-result'?<button type="submit" className="primary-btn" disabled={submittingResult}><Check size={15}/> {submittingResult?'Submitting…':'Submit result'}</button>
      :kind==='adjust-opening-stats'?(modal.opening?.status==='ready'?<button type="submit" className="primary-btn" disabled={playerAdminBusy}><Check size={15}/> {playerAdminBusy?'Saving…':'Save opening stats'}</button>:null)
      :['archive-player','restore-player'].includes(kind)?<button type="submit" className="primary-btn" disabled={playerAdminBusy}><Check size={15}/> {playerAdminBusy?'Saving…':kind==='archive-player'?'Archive player':'Restore player'}</button>
      :['approve-result','override-result','reject-result'].includes(kind)?<button type="submit" className="primary-btn" disabled={reviewing}><Check size={15}/> {reviewing?'Saving…':kind==='approve-result'?'Yes, approve result':kind==='override-result'?'Approve with override':'Reject result'}</button>
      :['confirm-result','dispute-result'].includes(kind)?<button type="submit" className="primary-btn" disabled={responding}><Check size={15}/> {responding?'Saving…':kind==='confirm-result'?'Yes, confirm result':'Submit dispute'}</button>
      :<button type="submit" className="primary-btn"><Check size={15}/> Save changes</button>}</div></form></Modal>;
  };

  return <div className="app-shell"><aside className={cx('sidebar',mobileMenu&&'sidebar-open')}><div className="brand"><div className="brand-icon"><div className="brand-eight">8</div></div><div><strong>RACK<span>STATS</span></strong><small>POOL, TRACKED.</small></div><button className="mobile-close icon-btn" onClick={()=>setMobileMenu(false)}><X size={18}/></button></div><div className="league-select-wrap"><span className="nav-caption">ACTIVE LEAGUE</span><div className="league-select"><span className="league-icon"><Trophy size={15}/></span><select value={activeLeague} onChange={e=>setLeague(e.target.value)}>{data.leagues.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select><ChevronDown size={14}/></div><button className="secondary-btn" style={{width:'100%',marginTop:8}} onClick={()=>{setLeagueSetupMode('join');setPage('league-setup')}}>+ Join another league</button></div>{sidebarGroups({hasPlayerProfile:myGame.profiles.length>0,organisesLeague:organisesAnyLeague(data.leagues),activeLeagueRole:currentRole,hasLeagues:data.leagues.length>0}).map(g=><React.Fragment key={g.id}><div className="nav-caption nav-heading">{g.label}</div><nav className="side-nav" aria-label={g.label}>{g.items.map(id=>NAV_BY_ID[id]).map(n=><button key={n.id} className={cx('nav-item',page===n.id||(page==='player'&&n.id==='players')||(page==='match-detail'&&n.id==='matches')?'active':'')} onClick={()=>{setPage(n.id);setMobileMenu(false)}}><n.icon size={18}/><span>{n.label}{n.id==='hub'&&hub.leagues.some(l=>l.resultsConfirmed+l.resultsDisputed>0)&&<span className="nav-badge" aria-label="Results to review"/>}</span>{n.id==='night'&&<span className="nav-live"/>}</button>)}</nav></React.Fragment>)}<div className="sidebar-bottom"><div className="season-card"><div className="season-icon"><Award size={17}/></div><div><strong>{league?.season||'2026 Season'}</strong><small>Season in progress</small></div><span className="green-indicator"/></div><button className="user-mini" onClick={()=>setPage('membership')}><div className="admin-avatar">{String(user?.user_metadata?.full_name||user?.email||'RS').split(/[\s@]/).filter(Boolean).map(x=>x[0]).slice(0,2).join('').toUpperCase()}</div><div><strong>{user?.user_metadata?.full_name||user?.email||'Account'}</strong><small>{[myGame.profiles.length>0&&'Player',organisesAnyLeague(data.leagues)&&'Organiser'].filter(Boolean).join(' · ')||'Account'}</small></div><Settings size={15}/></button></div></aside>
    {mobileMenu&&<button className="mobile-scrim" onClick={()=>setMobileMenu(false)} aria-label="Close menu"/>}
    <main className="main-area"><header className="topbar"><div className="topbar-left"><button className="menu-trigger icon-btn" onClick={()=>setMobileMenu(true)}><Menu size={20}/></button><div className="breadcrumb"><span>Workspace</span><ChevronRight size={13}/><strong>{page==='my-game'?'My Game':page==='hub'?'Organiser Hub':page==='generator'?'Fixture generator':page==='imports'?'Import & documents':page==='membership'?'Membership':page==='home'?'Overview':page==='table'?'League table':page==='night'?'Match night':page==='player'?'Player profile':page==='match-detail'?'Match details':page==='admin'?'Manage league':page==='players'?'Players':'Matches'}</strong></div></div><div className="topbar-actions"><div className="season-pill"><span className="green-indicator"/> {league?.season||'Current season'}</div><button className="icon-btn notification-btn" onClick={()=>setToast('No new notifications')}><Bell size={18}/><i/></button><div className="top-avatar">RS</div></div></header><div className="content-wrap">{renderContent()}</div><footer className="app-footer"><span>© 2026 RackStats</span><span>Built for the love of the game <span className="footer-dot">●</span></span></footer></main>{renderModal()}{toast&&<div className="toast"><CheckCircle2 size={17}/>{toast}</div>}</div>;

  function renderPage(){
  return page === 'home' || page === 'signup' ? renderHome()
  : page === 'matches' ? renderMatches()
  : page === 'table' ? renderTable()
  : page === 'players' ? renderPlayers()
  : page === 'membership' ? renderMembership()
  : page === 'my-game' ? renderMyGame()
  : page === 'hub' ? (organisesAnyLeague(data.leagues) ? renderHub() : renderHome())
  : page === 'generator' && (currentRole === 'owner' || currentRole === 'organiser') ? renderGenerator()
  : page === 'imports' && (currentRole === 'owner' || currentRole === 'organiser') ? renderImports()
  : page === 'player' ? renderPlayer()
  : page === 'night' ? renderNight()
  : page === 'match-detail' ? renderDetail()
  : page === 'admin' && (currentRole === 'owner' || currentRole === 'organiser') ? renderAdmin() : renderHome();
  }

  function renderStatus(title, text){
    return <div className="page-stack"><div className="panel"><SectionTitle eyebrow="RACKSTATS" title={title} sub={text}/></div></div>;
  }

  function renderLoadError(title, message, onRetry){
    return <div className="page-stack"><div className="panel"><SectionTitle eyebrow="SOMETHING WENT WRONG" title={title} sub={message}/><div className="admin-head"><button className="primary-btn" onClick={onRetry}>Try again</button><button className="secondary-btn" onClick={handleLogout}>Log out</button></div></div></div>;
  }

  // Never renders league pages until the user's leagues and the active league's
  // data have loaded from Supabase for the current user.
  function renderContent(){
    if (authChecking) return renderStatus('Restoring your session…', 'Checking your sign-in details.');
    if (!user) return renderSignup();
    if (workspaceLoading || workspaceUserId !== user.id) return renderStatus('Loading your leagues…', 'Fetching your leagues and membership.');
    if (workspaceError) return renderLoadError('Could not load your leagues', workspaceError, () => loadUserWorkspace(user.id, activeLeague));
    if (page === 'league-setup' || data.leagues.length === 0) return renderLeagueSetup();
    if (leagueLoading || !activeLeague) return renderStatus('Loading league…', `Fetching ${league?.name || 'league'} data.`);
    if (leagueError) return renderLoadError(`Could not load ${league?.name || 'league'} data`, leagueError, () => reloadLeague(activeLeague));
    return renderPage();
  }
}