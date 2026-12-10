// CSV imports for organisers (migration 0018). Everything here only PREPARES
// rows for review: import_apply re-validates every row in the database and
// decides what is imported. Imported text is data, never instructions or
// formulas: names starting with = + - @ are refused, and anything this module
// writes to a CSV is escaped so a spreadsheet cannot run it.

export const CSV_LIMITS = { maxBytes: 1024 * 1024, maxRows: 2000, maxColumns: 30, maxCell: 500 };

const NAME_FIELD = (key, label, synonyms, required = true) => ({ key, label, synonyms, required, type: 'name' });
export const IMPORT_TYPES = {
  players: {
    label: 'Players', blurb: 'New players for this league (existing names are skipped).',
    fields: [NAME_FIELD('name', 'Player name', ['name', 'player', 'player name', 'full name']),
      { key: 'team', label: 'Team (optional)', synonyms: ['team', 'team name', 'club'], required: false, type: 'text' }],
    example: [['Thandi Mokoena', 'Red Aces'], ['Pieter van Wyk', '']]
  },
  teams: {
    label: 'Teams', blurb: 'New teams for this league (existing names are skipped).',
    fields: [NAME_FIELD('name', 'Team name', ['name', 'team', 'team name', 'club'])],
    example: [['Red Aces'], ['Corner Pocket Club']]
  },
  fixtures: {
    label: '1v1 fixtures', blurb: 'A schedule between players. It becomes a draft you review and publish.',
    fields: [NAME_FIELD('home', 'Player A', ['player a', 'player 1', 'player1', 'home', 'home player', 'player']),
      NAME_FIELD('away', 'Player B', ['player b', 'player 2', 'player2', 'away', 'away player', 'opponent']),
      { key: 'date', label: 'Date', synonyms: ['date', 'match date', 'day'], required: false, type: 'date' },
      { key: 'time', label: 'Time', synonyms: ['time', 'start', 'start time'], required: false, type: 'time' },
      { key: 'race_to', label: 'Race to', synonyms: ['race to', 'race', 'raceto', 'frames'], required: false, type: 'int' },
      { key: 'table', label: 'Table', synonyms: ['table', 'table number'], required: false, type: 'text' }],
    example: [['Thandi Mokoena', 'Pieter van Wyk', '2027-01-12', '19:00', '5', '1']]
  },
  team_fixtures: {
    label: 'Team fixtures', blurb: 'A schedule between teams. It becomes a draft you review and publish.',
    fields: [NAME_FIELD('home', 'Home team', ['home', 'home team', 'team a', 'team 1']),
      NAME_FIELD('away', 'Away team', ['away', 'away team', 'team b', 'team 2', 'opponent']),
      { key: 'date', label: 'Date', synonyms: ['date', 'match date', 'day'], required: false, type: 'date' },
      { key: 'time', label: 'Time', synonyms: ['time', 'start', 'start time'], required: false, type: 'time' },
      { key: 'race_to', label: 'Race to (per game)', synonyms: ['race to', 'race', 'raceto'], required: false, type: 'int' },
      { key: 'table', label: 'Table', synonyms: ['table', 'table number'], required: false, type: 'text' }],
    example: [['Red Aces', 'Corner Pocket Club', '2027-01-12', '19:00', '3', '2']]
  },
  results: {
    label: 'Historical results', blurb: 'Past scores, kept as UNVERIFIED records. They never change official results or standings.',
    fields: [NAME_FIELD('home', 'Home / Player A', ['home', 'player a', 'player 1', 'home team', 'team a']),
      NAME_FIELD('away', 'Away / Player B', ['away', 'player b', 'player 2', 'away team', 'team b']),
      { key: 'date', label: 'Date', synonyms: ['date', 'match date', 'played on'], required: false, type: 'date' },
      { key: 'home_score', label: 'Home score', synonyms: ['home score', 'score a', 'player a score', 'home frames'], required: true, type: 'score' },
      { key: 'away_score', label: 'Away score', synonyms: ['away score', 'score b', 'player b score', 'away frames'], required: true, type: 'score' },
      { key: 'type', label: 'Type (1v1 or team)', synonyms: ['type', 'kind'], required: false, type: 'kind' }],
    example: [['Thandi Mokoena', 'Pieter van Wyk', '2026-11-03', '5', '3', '1v1']]
  }
};

// ---------------------------------------------------------------------------
// Formula-safe CSV output
// ---------------------------------------------------------------------------
export function escapeCsvCell(value) {
  let v = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",;\n\r]/.test(v) || /^\s|\s$/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
export const toCsv = rows => rows.map(r => r.map(escapeCsvCell).join(',')).join('\r\n') + '\r\n';
export function templateCsv(kind) {
  const t = IMPORT_TYPES[kind];
  return toCsv([t.fields.map(f => f.label.replace(/ \(.*\)$/, '')), ...t.example]);
}

// ---------------------------------------------------------------------------
// File checks: the CONTENT is checked, not the name or the browser's type.
// ---------------------------------------------------------------------------
export function csvFileError(bytes, { name = '' } = {}) {
  if (!bytes || bytes.length === 0) return 'The file is empty.';
  if (bytes.length > CSV_LIMITS.maxBytes) return 'The file is too large. CSV files can be up to 1 MB.';
  const head = String.fromCharCode(...bytes.slice(0, 5));
  if (head.startsWith('%PDF')) return 'This is a PDF. Use the PDF import instead.';
  if (head.startsWith('PK')) return 'This looks like an Excel or zip file. Save it as "CSV UTF-8" and try again.';
  if (bytes.includes(0)) return 'This is not a text file. Save it as "CSV UTF-8" and try again.';
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return 'The file is not UTF-8 text. Save it as "CSV UTF-8" and try again.';
  }
  if (name && !/\.(csv|txt)$/i.test(name)) return 'Choose a .csv file.';
  return '';
}

export const decodeCsv = bytes => new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');

// RFC 4180 with the delimiter detected from the header (comma, semicolon, tab).
export function parseCsv(text) {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = [',', ';', '\t'].map(d => [d, firstLine.split(d).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const pushCell = () => {
    if (cell.length > CSV_LIMITS.maxCell) throw new Error(`A value is longer than ${CSV_LIMITS.maxCell} characters (row ${rows.length + 1}).`);
    row.push(cell);
    cell = '';
  };
  const pushRow = () => {
    pushCell();
    if (row.length > CSV_LIMITS.maxColumns) throw new Error(`Too many columns (more than ${CSV_LIMITS.maxColumns}).`);
    if (row.some(c => c.trim() !== '')) rows.push(row);
    if (rows.length > CSV_LIMITS.maxRows + 1) throw new Error(`Too many rows. Import up to ${CSV_LIMITS.maxRows} at a time.`);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      cell += ch; i++; continue;
    }
    if (ch === '"' && cell === '') { quoted = true; i++; continue; }
    if (ch === delimiter) { pushCell(); i++; continue; }
    if (ch === '\r' && text[i + 1] === '\n') { pushRow(); i += 2; continue; }
    if (ch === '\n' || ch === '\r') { pushRow(); i++; continue; }
    cell += ch; i++;
  }
  if (quoted) throw new Error('The file has an unclosed quote.');
  if (cell !== '' || row.length) pushRow();
  if (rows.length < 2) throw new Error('The file needs a header row and at least one data row.');
  const headers = rows[0].map(h => h.trim());
  return { delimiter, headers, rows: rows.slice(1).map(r => headers.map((_, c) => (r[c] ?? '').trim())) };
}

const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
export function autoMap(kind, headers) {
  const map = {};
  const used = new Set();
  for (const f of IMPORT_TYPES[kind].fields) {
    const idx = headers.findIndex((h, i) => !used.has(i) && (f.synonyms.includes(norm(h)) || norm(h) === norm(f.label)));
    map[f.key] = idx >= 0 ? idx : null;
    if (idx >= 0) used.add(idx);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------
export function cleanName(value) {
  const v = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!v) return { error: 'missing' };
  if (v.length > 80) return { error: 'longer than 80 characters' };
  if (/[\u0000-\u001f\u007f]/.test(v)) return { error: 'contains control characters' };
  if (/^[=+\-@]/.test(v)) return { error: 'starts with = + - or @ (could act as a spreadsheet formula)' };
  return { value: v };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// → 'YYYY-MM-DD' or null. Accepts 2027-01-12, 12/01/2027 (day first, as in
// South Africa), 12.01.2027, 12 Jan 2027, 12 January 2027.
export function parseDate(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  let y; let m; let d;
  let r = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/);
  if (r) [, y, m, d] = r.map(Number);
  else if ((r = v.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) { [, d, m, y] = r.map(Number); if (y < 100) y += 2000; }
  else if ((r = v.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/))) {
    d = Number(r[1]); m = MONTHS.indexOf(r[2].slice(0, 3).toLowerCase()) + 1; y = Number(r[3]);
    if (!m) return undefined;
  } else return undefined;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
export function parseTime(value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  const r = v.match(/^(\d{1,2})[:h.](\d{2})$/i);
  if (!r || Number(r[1]) > 23 || Number(r[2]) > 59) return undefined;
  return `${r[1].padStart(2, '0')}:${r[2]}`;
}
const wholeNumber = (value, min, max) => {
  const v = String(value ?? '').trim();
  if (!/^\d+$/.test(v)) return undefined;
  const n = Number(v);
  return n >= min && n <= max ? n : undefined;
};
// Local date + time → ISO timestamp (the organiser's time zone).
export const toTimestamp = (date, time) => (date ? new Date(`${date}T${time || '19:00'}:00`).toISOString() : null);

// Records for review: each has its values, problems and a status the
// organiser can change ('skip'); duplicates in the file are flagged.
export function buildRecords(kind, table, mapping) {
  const type = IMPORT_TYPES[kind];
  const seen = new Map();
  return table.rows.map((cells, i) => {
    const raw = {};
    for (const f of type.fields) raw[f.key] = mapping[f.key] == null ? '' : cells[mapping[f.key]] ?? '';
    return validateRecord(kind, { rowNo: i + 2, raw }, seen);
  });
}

export function validateRecord(kind, { rowNo, raw, skip = false }, seen = new Map()) {
  const type = IMPORT_TYPES[kind];
  const values = {};
  const problems = [];
  for (const f of type.fields) {
    const v = raw[f.key];
    const blank = String(v ?? '').trim() === '';
    if (blank) {
      if (f.required) problems.push(`${f.label} is missing.`);
      continue;
    }
    if (f.type === 'name') {
      const c = cleanName(v);
      if (c.error) problems.push(`${f.label} ${c.error}.`); else values[f.key] = c.value;
    } else if (f.type === 'text') {
      const c = cleanName(v);
      if (c.error) problems.push(`${f.label} ${c.error}.`); else values[f.key] = c.value.slice(0, f.key === 'table' ? 10 : 80);
    } else if (f.type === 'date') {
      const d = parseDate(v);
      if (d === undefined) problems.push(`Date "${String(v).slice(0, 20)}" is not a date (use 2027-01-12 or 12/01/2027).`); else values.date = d;
    } else if (f.type === 'time') {
      const t = parseTime(v);
      if (t === undefined) problems.push(`Time "${String(v).slice(0, 10)}" is not a time (use 19:30).`); else values.time = t;
    } else if (f.type === 'int') {
      const n = wholeNumber(v, 1, 99);
      if (n === undefined) problems.push(`${f.label} must be a whole number from 1 to 99.`); else values[f.key] = n;
    } else if (f.type === 'score') {
      const n = wholeNumber(v, 0, 99);
      if (n === undefined) problems.push(`${f.label} must be a whole number from 0 to 99.`); else values[f.key] = n;
    } else if (f.type === 'kind') {
      const k = norm(v);
      if (['1v1', '1 v 1', 'player', 'singles', 'challenge'].includes(k)) values.type = 'player';
      else if (['team', 'teams'].includes(k)) values.type = 'team';
      else problems.push('Type must be 1v1 or team.');
    }
  }
  if (values.home && values.away && values.home.toLowerCase() === values.away.toLowerCase()) problems.push('A side cannot play itself.');
  if (values.time && !values.date) problems.push('A time needs a date.');
  let duplicate = false;
  if (!problems.length) {
    const k = kind === 'players' || kind === 'teams'
      ? values.name.toLowerCase()
      : [[values.home, values.away].map(x => x.toLowerCase()).sort().join('|'), values.date ?? '', values.time ?? ''].join('#');
    if (seen.has(k)) duplicate = true; else seen.set(k, rowNo);
  }
  const status = skip ? 'skip' : problems.length ? 'invalid' : duplicate ? 'duplicate' : 'ok';
  return { rowNo, raw, values, problems, status };
}

// Only rows the organiser kept and that are valid are sent.
export function importPayload(kind, records) {
  return records.filter(r => r.status === 'ok').map(({ values: v }) => {
    if (kind === 'players') return { name: v.name, team: v.team ?? '' };
    if (kind === 'teams') return { name: v.name };
    if (kind === 'results') return { home: v.home, away: v.away, date: v.date ?? '', home_score: v.home_score, away_score: v.away_score, type: v.type ?? 'player' };
    return { home: v.home, away: v.away, date: toTimestamp(v.date, v.time) ?? '', race_to: v.race_to ?? '', table: v.table ?? '' };
  });
}

export function recordCounts(records) {
  return records.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] ?? 0) + 1 }), { ok: 0, invalid: 0, duplicate: 0, skip: 0 });
}

export async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Import summary as a formula-safe CSV for download.
export function summaryCsv(summary) {
  const rows = [['Row', 'Outcome', 'Name', 'Reason']];
  for (const r of summary.imported ?? []) rows.push([r.row, r.unverified ? 'Imported (unverified)' : 'Imported', r.name ?? '', '']);
  for (const r of summary.skipped ?? []) rows.push([r.row, 'Skipped', r.name ?? '', r.reason]);
  for (const r of summary.rejected ?? []) rows.push([r.row, 'Rejected', r.name ?? '', r.reason]);
  return toCsv(rows);
}
