import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Download, FileText, FileUp, History, RefreshCw, Table2, Trash2 } from 'lucide-react';
import {
  IMPORT_TYPES, csvFileError, decodeCsv, parseCsv, autoMap, buildRecords, validateRecord, importPayload, recordCounts,
  templateCsv, summaryCsv
} from './imports.js';
import { pdfFileError, extractPdfText, classify, extractFixtures, extractNames, extractRules, pdfRowsToRaw } from './pdfImport.js';
import { uploadDocument, documentUrl, removeDocument, listDocuments, listImports, applyImport, DOC_KINDS, formatBytes } from './documents.js';
import {
  listImportedResults, linkImportedResult, submitImportedResult, dismissImportedResult, importedResultActions, importedStateLabel,
  candidateFixtures, dismissReasonError, raceToError, DISMISS_WARNING, submitNeedsRaceTo
} from './importedResults.js';

// Organiser Hub › Import & documents. Files are checked by content, read in
// the browser (nothing in a file is run), reviewed row by row, and only then
// imported through import_apply, which validates everything again. Imported
// schedules become DRAFTS; historical results stay UNVERIFIED.
const cx = (...v) => v.filter(Boolean).join(' ');
const STATUS = { ok: ['Ready', 'green-pill'], invalid: ['Needs a fix', 'warning-pill'], duplicate: ['Duplicate in file', 'warning-pill'], skip: ['Skipped', ''] };
const fmtDate = iso => new Date(iso).toLocaleString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const download = (name, text) => {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};
const readBytes = file => file.arrayBuffer().then(b => new Uint8Array(b));
const baseName = n => String(n || '').replace(/\.[^.]+$/, '').slice(0, 60);

export default function ImportCenter({ supabase, league, setToast, onImported, onOpenGenerator, onUseRaceTo, loadPdfjs, challenges = [], players = [] }) {
  const [tab, setTab] = useState('csv');
  return <div className="page-stack">
    <div className="section-title"><div><span className="eyebrow">ORGANISER HUB · {league.name}</span><h2>Import &amp; documents</h2>
      <p>Bring in players, teams, schedules and past results from CSV or PDF files. Nothing is imported until you have reviewed it.</p></div></div>
    <div className="segmented" role="tablist">
      {[['csv', 'CSV import', Table2], ['pdf', 'PDF import', FileText], ['docs', 'Documents', FileUp], ['history', 'History', History]].map(([k, l, I]) =>
        <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'active' : ''} onClick={() => setTab(k)}><I size={13}/> {l}</button>)}
    </div>
    {tab === 'csv' && <CsvImport supabase={supabase} league={league} setToast={setToast} onImported={onImported} onOpenGenerator={onOpenGenerator}/>}
    {tab === 'pdf' && <PdfImport supabase={supabase} league={league} setToast={setToast} onImported={onImported} onOpenGenerator={onOpenGenerator} onUseRaceTo={onUseRaceTo} loadPdfjs={loadPdfjs}/>}
    {tab === 'docs' && <Documents supabase={supabase} league={league} setToast={setToast}/>}
    {tab === 'history' && <ImportHistory supabase={supabase} league={league} setToast={setToast} onImported={onImported} challenges={challenges} players={players}/>}
  </div>;
}

function KindPicker({ kind, setKind, kinds = Object.keys(IMPORT_TYPES) }) {
  return <div className="gen-formats">{kinds.map(k => <button type="button" key={k} className={cx('gen-format', kind === k && 'active')} onClick={() => setKind(k)}>
    <strong>{IMPORT_TYPES[k].label}</strong><small>{IMPORT_TYPES[k].blurb}</small></button>)}</div>;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------
function CsvImport({ supabase, league, setToast, onImported, onOpenGenerator }) {
  const [kind, setKind] = useState('players');
  const [file, setFile] = useState(null);       // { name, bytes, table }
  const [mapping, setMapping] = useState({});
  const [error, setError] = useState('');
  const inputRef = useRef(null);
  const reset = () => { setFile(null); setMapping({}); setError(''); if (inputRef.current) inputRef.current.value = ''; };
  useEffect(reset, [kind, league.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async e => {
    const f = e.target.files?.[0];
    if (!f) return;
    setError('');
    if (f.size > 1024 * 1024) { setError('The file is too large. CSV files can be up to 1 MB.'); return; }
    const bytes = await readBytes(f);
    const bad = csvFileError(bytes, { name: f.name });
    if (bad) { setError(bad); return; }
    try {
      const table = parseCsv(decodeCsv(bytes));
      setFile({ name: f.name, bytes, table });
      setMapping(autoMap(kind, table.headers));
    } catch (err) {
      setError(err.message);
    }
  };

  const type = IMPORT_TYPES[kind];
  const missing = type.fields.filter(f => f.required && mapping[f.key] == null).map(f => f.label);
  return <>
    <section className="panel"><h3>1. What are you importing?</h3><KindPicker kind={kind} setKind={setKind}/>
      <button className="text-action" onClick={() => download(`rackstats-${kind}-template.csv`, templateCsv(kind))}><Download size={13}/> Download the {type.label.toLowerCase()} template</button></section>
    <section className="panel"><h3>2. Choose the CSV file</h3>
      <p className="form-hint">Save spreadsheets as "CSV UTF-8". Up to 1 MB and 2,000 rows. The first row must be the column headings.</p>
      <input ref={inputRef} type="file" accept=".csv,text/csv" onChange={choose}/>
      {error && <p className="gen-error" role="alert">{error}</p>}
    </section>
    {file && <section className="panel"><h3>3. Match the columns</h3>
      <p className="form-hint">{file.name}: {file.table.rows.length} rows. We matched the columns we recognised; check them.</p>
      <div className="form-grid">{type.fields.map(f => <label key={f.key} className="form-field"><span>{f.label}{f.required ? ' *' : ''}</span>
        <select className="select" value={mapping[f.key] ?? ''} onChange={e => setMapping({ ...mapping, [f.key]: e.target.value === '' ? null : Number(e.target.value) })}>
          <option value="">— not in this file —</option>{file.table.headers.map((h, i) => <option key={i} value={i}>{h || `Column ${i + 1}`}</option>)}</select></label>)}</div>
      {missing.length > 0 && <p className="gen-error">Choose a column for: {missing.join(', ')}.</p>}
    </section>}
    {file && !missing.length && <Review key={`${kind}:${file.name}:${JSON.stringify(mapping)}`} supabase={supabase} league={league} kind={kind} source="csv"
      initial={buildRecords(kind, file.table, mapping)} file={file} setToast={setToast} onImported={onImported} onOpenGenerator={onOpenGenerator} onDone={reset}/>}
  </>;
}

// ---------------------------------------------------------------------------
// Review (shared by CSV and PDF): fix or skip rows, then import.
// ---------------------------------------------------------------------------
function Review({ supabase, league, kind, source, initial, file, docKind, extraNotes = [], setToast, onImported, onOpenGenerator, onDone }) {
  const [records, setRecords] = useState(initial);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [summary, setSummary] = useState(null);
  const type = IMPORT_TYPES[kind];
  const counts = recordCounts(records);
  const revalidate = list => {
    const seen = new Map();
    return list.map(r => validateRecord(kind, { rowNo: r.rowNo, raw: r.raw, skip: r.status === 'skip' }, seen));
  };
  const update = (i, patch) => setRecords(revalidate(records.map((r, j) => (j === i ? { ...r, ...patch } : r))));

  const doImport = async () => {
    setBusy(true);
    try {
      const up = await uploadDocument(supabase, { leagueId: league.id, bytes: file.bytes, filename: file.name, kind: docKind ?? kind, source });
      if (!up.ok) { setToast(up.error); return; }
      const r = await applyImport(supabase, { leagueId: league.id, kind, source, documentId: up.id, rows: importPayload(kind, records), name: baseName(file.name) });
      if (!r.ok) { setToast(r.error); return; }
      setSummary(r.summary);
      setToast(r.summary.duplicate ? 'This import was already done. Nothing was imported again.' : 'Import finished.');
      await onImported(kind);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  if (summary) {
    const n = k => summary[k]?.length ?? 0;
    return <section className="panel"><span className="eyebrow">IMPORT SUMMARY{summary.duplicate ? ' · ALREADY IMPORTED' : ''}</span>
      <h3>{n('imported')} imported · {n('skipped')} skipped · {n('rejected')} rejected</h3>
      {summary.duplicate && <p className="form-hint">The same rows were imported before, so nothing was imported again. This is the earlier summary.</p>}
      {kind === 'results' && <p className="form-hint">Historical results are kept as <strong>unverified</strong> records. They do not change any fixture, result or standing. Official results still come from players submitting and organisers approving.</p>}
      {(kind === 'fixtures' || kind === 'team_fixtures') && summary.competition_id && <p className="form-hint">The schedule was saved as a <strong>draft</strong>. Review it, set the race-to and publish it in the fixture generator. <button className="text-action" onClick={() => onOpenGenerator(summary.competition_id)}>Open the draft <ArrowRight size={12}/></button></p>}
      {['skipped', 'rejected'].map(k => n(k) > 0 && <div key={k}><strong>{k === 'skipped' ? 'Skipped' : 'Rejected'}</strong>
        <ul className="gen-list">{summary[k].map(x => <li key={`${k}${x.row}`}>Row {x.row}{x.name ? ` (${x.name})` : ''}: {x.reason}</li>)}</ul></div>)}
      <div className="admin-head-actions"><button className="secondary-btn" onClick={() => download('rackstats-import-summary.csv', summaryCsv(summary))}><Download size={13}/> Download summary</button>
        <button className="primary-btn" onClick={onDone}>Import another file</button></div>
    </section>;
  }

  const shown = records.slice(0, 300);
  return <section className="panel"><h3>4. Review {records.length} rows</h3>
    <p className="form-hint"><span className="pill green-pill">{counts.ok} ready</span> <span className="pill warning-pill">{counts.invalid} need a fix</span> <span className="pill warning-pill">{counts.duplicate} duplicate</span> <span className="pill">{counts.skip} skipped</span>
      {' '}Only rows marked Ready are imported. Names already in the league are skipped by the server, never overwritten.</p>
    {extraNotes.map(x => <p key={x} className="gen-warning">{x}</p>)}
    <div className="responsive-table"><table><thead><tr><th>Row</th>{type.fields.map(f => <th key={f.key}>{f.label}</th>)}<th>Status</th><th/></tr></thead>
      <tbody>{shown.map((r, i) => <tr key={r.rowNo} className={cx(r.status !== 'ok' && 'gen-row-muted')}>
        <td>{r.rowNo}</td>
        {type.fields.map(f => <td key={f.key}>{editing === i
          ? <input className="input" aria-label={f.label} value={r.raw[f.key] ?? ''} onChange={e => update(i, { raw: { ...r.raw, [f.key]: e.target.value } })}/>
          : <span>{String(r.raw[f.key] ?? '')}</span>}</td>)}
        <td><span className={cx('pill', STATUS[r.status][1])}>{STATUS[r.status][0]}</span>{r.problems.length > 0 && <small className="gen-problem">{r.problems.join(' ')}</small>}</td>
        <td className="gen-row-actions">
          <button className="text-action" onClick={() => setEditing(editing === i ? null : i)}>{editing === i ? 'Done' : 'Edit'}</button>
          <button className="text-action" onClick={() => update(i, { status: r.status === 'skip' ? 'ok' : 'skip' })}>{r.status === 'skip' ? 'Include' : 'Skip'}</button>
        </td></tr>)}</tbody></table></div>
    {records.length > shown.length && <p className="form-hint">Showing the first {shown.length} rows. All {records.length} are checked and imported.</p>}
    <div className="admin-head-actions">
      <button className="secondary-btn" onClick={onDone}>Cancel</button>
      <button className="primary-btn" disabled={busy || counts.ok === 0} onClick={() => setConfirming(true)}>Import {counts.ok} row{counts.ok === 1 ? '' : 's'}…</button>
    </div>
    {confirming && <div className="gen-confirm" role="alertdialog" aria-label="Confirm import"><strong>Import {counts.ok} {type.label.toLowerCase()} into {league.name}?</strong>
      <p>{kind === 'results' ? 'They are stored as unverified history and change no official result.' : (kind === 'fixtures' || kind === 'team_fixtures') ? 'They become a draft schedule; nothing is published until you publish it.' : 'New entries are added; existing names are left as they are.'} The file is kept in this league's private documents.</p>
      <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setConfirming(false)}>Cancel</button><button className="primary-btn" disabled={busy} onClick={doImport}>{busy ? 'Importing…' : 'Yes, import'}</button></div></div>}
  </section>;
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------
const PDF_KIND_LABELS = { fixtures: '1v1 fixtures', team_fixtures: 'Team fixtures', players: 'Player list', teams: 'Team list', rules: 'Rules', other: 'General document' };

function PdfImport({ supabase, league, setToast, onImported, onOpenGenerator, onUseRaceTo, loadPdfjs }) {
  const [file, setFile] = useState(null);     // { name, bytes, lines, truncated, pages, totalPages }
  const [kind, setKind] = useState('other');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef(null);
  const reset = () => { setFile(null); setError(''); setKind('other'); if (inputRef.current) inputRef.current.value = ''; };
  useEffect(reset, [league.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async e => {
    const f = e.target.files?.[0];
    if (!f) return;
    setError('');
    if (f.size > 10 * 1024 * 1024) { setError('The PDF is too large. PDFs can be up to 10 MB.'); return; }
    const bytes = await readBytes(f);
    const bad = pdfFileError(bytes);
    if (bad) { setError(bad); return; }
    setReading(true);
    try {
      const pdfjs = await loadPdfjs();
      const r = await extractPdfText(bytes, { pdfjs });
      const c = classify(r.lines);
      setFile({ name: f.name, bytes, ...r, detected: c.type });
      setKind(c.type === 'fixtures' ? 'fixtures' : c.type);
    } catch (err) {
      setError(err.message);
    } finally {
      setReading(false);
    }
  };

  const saveOnly = async docKind => {
    setSaving(true);
    const up = await uploadDocument(supabase, { leagueId: league.id, bytes: file.bytes, filename: file.name, kind: docKind, source: 'pdf' });
    setSaving(false);
    setToast(up.ok ? 'Document saved to this league.' : up.error);
    if (up.ok) reset();
  };

  let body = null;
  if (file) {
    if (kind === 'fixtures' || kind === 'team_fixtures') {
      const ex = extractFixtures(file.lines);
      const raw = pdfRowsToRaw(kind, ex.rows);
      const recs = raw.map((rawRow, i) => validateRecord(kind, { rowNo: i + 1, raw: rawRow }));
      body = ex.rows.length ? <Review key={`${file.name}:${kind}`} supabase={supabase} league={league} kind={kind} source="pdf" docKind={kind} initial={revalidateAll(kind, recs)} file={file}
        extraNotes={ex.unreliable.length ? [`${ex.unreliable.length} line${ex.unreliable.length === 1 ? '' : 's'} looked like fixtures but could not be read reliably; they are listed below and are not imported.`] : []}
        setToast={setToast} onImported={onImported} onOpenGenerator={onOpenGenerator} onDone={reset}/> : <section className="panel"><p className="muted-copy">No fixtures could be read reliably from this PDF.</p></section>;
      body = <>{body}<Unreliable lines={ex.unreliable}/></>;
    } else if (kind === 'players' || kind === 'teams') {
      const ex = extractNames(file.lines);
      const recs = pdfRowsToRaw(kind, ex.rows).map((rawRow, i) => validateRecord(kind, { rowNo: i + 1, raw: rawRow }));
      body = <>{ex.rows.length ? <Review key={`${file.name}:${kind}`} supabase={supabase} league={league} kind={kind} source="pdf" docKind={kind} initial={revalidateAll(kind, recs)} file={file}
        setToast={setToast} onImported={onImported} onOpenGenerator={onOpenGenerator} onDone={reset}/> : <section className="panel"><p className="muted-copy">No names could be read reliably from this PDF.</p></section>}
        <Unreliable lines={ex.unreliable}/></>;
    } else if (kind === 'rules') {
      const ex = extractRules(file.lines);
      body = <section className="panel"><h3>Rules (reference)</h3>
        <p className="form-hint">Rules are kept as a reference document. Nothing in them is applied automatically.</p>
        {ex.raceTo && <p>Most common race-to in this document: <strong>{ex.raceTo}</strong>. <button className="text-action" onClick={() => onUseRaceTo(ex.raceTo)}>Suggest it in the fixture generator <ArrowRight size={12}/></button></p>}
        <pre className="gen-text">{ex.text.slice(0, 4000)}{ex.text.length > 4000 ? '\n…' : ''}</pre>
        <button className="primary-btn" disabled={saving} onClick={() => saveOnly('rules')}>{saving ? 'Saving…' : 'Save as rules document'}</button></section>;
    } else {
      body = <section className="panel"><h3>General document</h3><p className="form-hint">Nothing is imported from it. It is kept in this league's private documents.</p>
        <pre className="gen-text">{file.lines.slice(0, 40).map(l => l.text).join('\n')}</pre>
        <button className="primary-btn" disabled={saving} onClick={() => saveOnly('other')}>{saving ? 'Saving…' : 'Save document'}</button></section>;
    }
  }

  return <>
    <section className="panel"><h3>Upload a PDF</h3>
      <p className="form-hint">Fixture lists, registration lists or league rules, up to 10 MB and 50 pages. Only the text is read: scanned images, password-protected files and anything inside the PDF other than text are ignored.</p>
      <input ref={inputRef} type="file" accept="application/pdf,.pdf" onChange={choose} disabled={reading}/>
      {reading && <p className="muted-copy">Reading the PDF…</p>}
      {error && <p className="gen-error" role="alert">{error}</p>}
    </section>
    {file && <section className="panel"><h3>What does this PDF contain?</h3>
      <p className="form-hint">{file.name}: {file.lines.length} lines of text from {file.pages} page{file.pages === 1 ? '' : 's'}{file.truncated ? ` (stopped early: limit reached, ${file.totalPages} pages in the file)` : ''}. It looks like: <strong>{PDF_KIND_LABELS[file.detected] ?? 'a general document'}</strong>. Change this if it is wrong.</p>
      <div className="segmented">{Object.entries(PDF_KIND_LABELS).map(([k, l]) => <button key={k} className={kind === k ? 'active' : ''} onClick={() => setKind(k)}>{l}</button>)}</div>
    </section>}
    {body}
  </>;
}
const revalidateAll = (kind, recs) => { const seen = new Map(); return recs.map(r => validateRecord(kind, { rowNo: r.rowNo, raw: r.raw }, seen)); };
function Unreliable({ lines }) {
  if (!lines.length) return null;
  return <section className="panel"><h3>Could not be read reliably</h3><p className="form-hint">These lines are shown for reference only and are not imported. Add them by hand or fix the file.</p>
    <ul className="gen-list">{lines.slice(0, 100).map((l, i) => <li key={i}>{l}</li>)}</ul>{lines.length > 100 && <p className="form-hint">…and {lines.length - 100} more.</p>}</section>;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------
function Documents({ supabase, league, setToast }) {
  const [state, setState] = useState({ status: 'loading', documents: [] });
  const [busy, setBusy] = useState('');
  const [confirm, setConfirm] = useState(null);
  const replaceRef = useRef(null);
  const [replacing, setReplacing] = useState(null);
  const load = async () => { const r = await listDocuments(supabase, league.id); setState(r.ok ? { status: 'ready', documents: r.documents } : { status: 'error', error: r.error, documents: [] }); };
  useEffect(() => { load(); }, [league.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = async d => {
    setBusy(d.id);
    const r = await documentUrl(supabase, d.object_name);
    setBusy('');
    if (!r.ok) { setToast(r.error); return; }
    window.open(r.url, '_blank', 'noopener,noreferrer');
  };
  const replace = async e => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f || !replacing) return;
    const bytes = await readBytes(f);
    const bad = replacing.source === 'pdf' ? pdfFileError(bytes) : csvFileError(bytes, { name: f.name });
    if (bad) { setToast(bad); return; }
    setBusy(replacing.id);
    const up = await uploadDocument(supabase, { leagueId: league.id, bytes, filename: f.name, kind: replacing.kind, source: replacing.source, replaces: replacing.id });
    setBusy('');
    setToast(up.ok ? 'Replacement saved. Records already imported from the old file are unchanged.' : up.error);
    setReplacing(null);
    if (up.ok) await load();
  };

  if (state.status === 'loading') return <section className="panel"><p className="muted-copy">Loading documents…</p></section>;
  if (state.status === 'error') return <section className="panel"><p className="muted-copy">{state.error}</p></section>;
  const live = state.documents.filter(d => d.status !== 'removed');
  return <section className="panel"><div className="admin-head"><div><h3>Documents</h3><p>Private to this league's owner and organisers. Links open for one minute.</p></div>
    <button className="icon-btn" aria-label="Reload" onClick={load}><RefreshCw size={15}/></button></div>
    <input ref={replaceRef} type="file" hidden accept={replacing?.source === 'pdf' ? 'application/pdf,.pdf' : '.csv,text/csv'} onChange={replace}/>
    {!live.length && <div className="empty-state"><FileUp size={22}/><strong>No documents yet</strong><p className="muted-copy">Files you import, and rules you save, appear here.</p></div>}
    <div className="history-list">{live.map(d => <div className="history-row" key={d.id}>
      <div><strong>{d.filename}</strong><small>{DOC_KINDS[d.kind]} · {d.source.toUpperCase()} · {formatBytes(d.size_bytes)} · {fmtDate(d.created_at)}{d.replaces_id ? ' · replacement' : ''}</small></div>
      <div className="admin-head-actions">
        <button className="text-action" disabled={busy === d.id} onClick={() => open(d)}>Open</button>
        <button className="text-action" disabled={!!busy} onClick={() => { setReplacing(d); setTimeout(() => replaceRef.current?.click(), 0); }}>Replace</button>
        <button className="text-action" disabled={!!busy} onClick={() => setConfirm(d)}><Trash2 size={12}/> Remove</button>
      </div></div>)}</div>
    {confirm && <div className="gen-confirm" role="alertdialog" aria-label="Confirm removal"><strong>Remove “{confirm.filename}”?</strong>
      <p>The file is deleted. Players, teams, drafts and history imported from it are kept.</p>
      <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setConfirm(null)}>Cancel</button>
        <button className="primary-btn" disabled={!!busy} onClick={async () => { setBusy(confirm.id); const r = await removeDocument(supabase, confirm.id); setBusy(''); setToast(r.ok ? (r.warning ?? 'Document removed.') : r.error); setConfirm(null); if (r.ok) await load(); }}>Remove</button></div></div>}
  </section>;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
function ImportHistory({ supabase, league, setToast, onImported, challenges, players }) {
  const [state, setState] = useState({ status: 'loading' });
  const [open, setOpen] = useState(null);
  useEffect(() => { listImports(supabase, league.id).then(r => setState(r.ok ? { status: 'ready', ...r } : { status: 'error', error: r.error })); }, [league.id, supabase]);
  if (state.status === 'loading') return <section className="panel"><p className="muted-copy">Loading history…</p></section>;
  if (state.status === 'error') return <section className="panel"><p className="muted-copy">{state.error}</p></section>;
  return <>
    <section className="panel"><h3>Import history</h3>
      {!state.imports.length && <p className="muted-copy">No imports yet.</p>}
      <div className="history-list">{state.imports.map(i => { const s = i.summary || {}; const n = k => s[k]?.length ?? 0; return <div key={i.id}>
        <button type="button" className="history-row" onClick={() => setOpen(open === i.id ? null : i.id)}>
          <div><strong>{IMPORT_TYPES[i.kind]?.label} from {i.source.toUpperCase()}</strong><small>{fmtDate(i.created_at)} · {s.rows ?? 0} rows</small></div>
          <span className="pill green-pill">{n('imported')} imported</span>{n('skipped') > 0 && <span className="pill">{n('skipped')} skipped</span>}{n('rejected') > 0 && <span className="pill warning-pill">{n('rejected')} rejected</span>}
        </button>
        {open === i.id && <ul className="gen-list">{[...(s.skipped ?? []).map(x => ['Skipped', x]), ...(s.rejected ?? []).map(x => ['Rejected', x])].map(([k, x]) => <li key={`${k}${x.row}`}>{k} row {x.row}{x.name ? ` (${x.name})` : ''}: {x.reason}</li>)}
          {!n('skipped') && !n('rejected') && <li>Every row was imported.</li>}</ul>}
      </div>; })}</div></section>
    <ImportedResults supabase={supabase} league={league} setToast={setToast} onImported={onImported} challenges={challenges} players={players}/>
  </>;
}

// ---------------------------------------------------------------------------
// Imported historical results: link, submit for verification, dismiss
// ---------------------------------------------------------------------------
const PILL = { verified: 'green-pill', dismissed: '', disputed: 'warning-pill', returned: 'warning-pill' };
function ImportedResults({ supabase, league, setToast, onImported, challenges, players }) {
  const [state, setState] = useState({ status: 'loading' });
  const [form, setForm] = useState(null);   // { id, mode: 'link'|'submit'|'dismiss', challengeId, raceTo, text }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = async () => { const r = await listImportedResults(supabase, league.id); setState(r.ok ? { status: 'ready', ...r } : { status: 'error', error: r.error }); };
  useEffect(() => { load(); }, [league.id, supabase]);  // eslint-disable-line react-hooks/exhaustive-deps
  if (state.status === 'loading') return <section className="panel"><p className="muted-copy">Loading imported results…</p></section>;
  if (state.status === 'error') return <section className="panel"><p className="muted-copy">{state.error}</p></section>;
  if (!state.results.length) return null;
  const nameOf = id => players.find(p => p.id === id)?.name || 'Player';
  const fixtureLabel = c => `${nameOf(c.playerAId)} v ${nameOf(c.playerBId)} · ${c.date ? fmtDate(c.date) : 'no date'}${c.raceTo ? ` · race to ${c.raceTo}` : ''}`;
  const open = (r, mode) => { setError(''); const cands = candidateFixtures(r, challenges, players); setForm({ id: r.id, mode, challengeId: cands.some(c => c.id === r.challenge_id) ? r.challenge_id : (cands[0]?.id || ''), raceTo: '', text: '' }); };
  const run = async (fn, ok) => {
    setBusy(true); setError('');
    const res = await fn();
    setBusy(false);
    if (!res.ok) { setError(res.error); return; }
    setToast(ok); setForm(null); await load(); onImported?.();
  };
  return <section className="panel"><div className="admin-head"><div><h3>Imported historical results</h3>
    <p>Imported results are not official. To verify one, submit it: both players confirm, then an organiser approves (a disputed result needs an override with a reason). Only approved results change fixtures, statistics and standings.</p></div>
    <button className="icon-btn" aria-label="Reload" onClick={load}><RefreshCw size={15}/></button></div>
    {!state.verification && <p className="form-hint">{importedResultActions({}, { verification: false }).note}</p>}
    <div className="history-list">{state.results.map(r => {
      const can = importedResultActions(r, { verification: state.verification });
      const cands = form?.id === r.id ? candidateFixtures(r, challenges, players) : [];
      const fixture = r.challenge_id ? challenges.find(c => c.id === r.challenge_id) : null;
      const race = submitNeedsRaceTo(r, challenges);
      const willCreate = form?.id === r.id && form.mode === 'submit' && race.createsFixture;
      const askRace = form?.id === r.id && form.mode === 'submit' && race.needed;
      return <div key={r.id}>
        <div className="history-row"><div><strong>{r.home_name} v {r.away_name}</strong>
          <small>{r.played_on ?? 'No date'} · {fixture ? `fixture ${fixtureLabel(fixture)}` : r.challenge_id || r.match_id ? 'matches a fixture' : 'no matching fixture'}</small>
          {r.state === 'dismissed' && r.reason && <small>Dismissed: {r.reason}</small>}
          {can.note && state.verification && <small>{can.note}</small>}</div>
          <div className="history-score"><b>{r.home_score}</b><span>–</span><b>{r.away_score}</b></div>
          <span className={cx('pill', PILL[r.state] ?? 'warning-pill')}>{importedStateLabel(r.state)}</span></div>
        {(can.link || can.submit || can.dismiss) && <div className="admin-head-actions">
          {can.link && <button className="text-action" disabled={busy} onClick={() => open(r, 'link')}>Link fixture</button>}
          {can.submit && <button className="text-action" disabled={busy} onClick={() => open(r, 'submit')}>Submit for verification</button>}
          {can.dismiss && <button className="text-action" disabled={busy} onClick={() => open(r, 'dismiss')}>Dismiss</button>}</div>}
        {form?.id === r.id && <div className="gen-confirm" role="dialog" aria-label="Imported result">
          {form.mode === 'link' && <>{cands.length
            ? <label className="form-field"><span>Fixture between these players</span><select className="select" value={form.challengeId} onChange={e => setForm({ ...form, challengeId: e.target.value })}>
                <option value="">Choose a fixture</option>{cands.map(c => <option key={c.id} value={c.id}>{fixtureLabel(c)}{c.sameDay ? ' (same day)' : ''}</option>)}</select></label>
            : <p className="muted-copy">No open fixture between these players. Submit it instead: a fixture on the imported date will be created.</p>}</>}
          {form.mode === 'submit' && <>
            <p>{willCreate ? `No fixture is linked: a fixture on ${r.played_on ?? 'the imported date'} will be created.` : `It will be submitted on the linked fixture.`} Both players are asked to confirm; nothing is official until an organiser approves it.</p>
            {askRace && !willCreate && <p>This fixture has no race-to yet. Enter it: only this fixture's race-to is set, and only if it has no result history.</p>}
            {askRace && <label className="form-field"><span>Race to</span><input className="input" type="number" min="1" max="99" value={form.raceTo} onChange={e => setForm({ ...form, raceTo: e.target.value })}/></label>}
            <label className="form-field"><span>Note for the audit log (optional)</span><input className="input" maxLength={500} value={form.text} onChange={e => setForm({ ...form, text: e.target.value })}/></label></>}
          {form.mode === 'dismiss' && <p role="note"><strong>{DISMISS_WARNING}</strong></p>}
          {form.mode === 'dismiss' && <label className="form-field"><span>Reason (at least 10 characters)</span><input className="input" maxLength={500} value={form.text} onChange={e => setForm({ ...form, text: e.target.value })}/></label>}
          {error && <p className="gen-error" role="alert">{error}</p>}
          <div className="admin-head-actions"><button className="secondary-btn" onClick={() => setForm(null)}>Cancel</button>
            {form.mode === 'link' && <button className="primary-btn" disabled={busy || !form.challengeId} onClick={() => run(() => linkImportedResult(supabase, { resultId: r.id, challengeId: form.challengeId }), 'Imported result linked.')}>Link</button>}
            {form.mode === 'submit' && <button className="primary-btn" disabled={busy} onClick={() => {
              const e = askRace ? raceToError(form.raceTo, r) : '';
              if (e) { setError(e); return; }
              run(() => submitImportedResult(supabase, { resultId: r.id, raceTo: askRace ? form.raceTo : null, note: form.text.trim() }), 'Submitted. Both players are asked to confirm.');
            }}>Submit for verification</button>}
            {form.mode === 'dismiss' && <button className="primary-btn" disabled={busy} onClick={() => {
              const e = dismissReasonError(form.text);
              if (e) { setError(e); return; }
              run(() => dismissImportedResult(supabase, { resultId: r.id, reason: form.text.trim() }), 'Imported result dismissed.');
            }}>Dismiss permanently</button>}</div></div>}
      </div>;
    })}</div></section>;
}
