// CSV and PDF import helpers (src/imports.js, src/pdfImport.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  csvFileError, decodeCsv, parseCsv, autoMap, buildRecords, validateRecord, importPayload, recordCounts, escapeCsvCell, toCsv,
  templateCsv, parseDate, parseTime, cleanName, summaryCsv, sha256Hex, IMPORT_TYPES, CSV_LIMITS
} from '../src/imports.js';
import { pdfFileError, extractPdfText, classify, extractFixtures, extractNames, extractRules, parseFixtureLine, pdfRowsToRaw, PDF_LIMITS } from '../src/pdfImport.js';
import { makePdf } from './helpers/pdf.js';

const enc = s => new TextEncoder().encode(s);
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

test('CSV files are checked by content, not by name or type', () => {
  assert.equal(csvFileError(enc('Name\nA\n'), { name: 'players.csv' }), '');
  assert.equal(csvFileError(new Uint8Array()), 'The file is empty.');
  assert.match(csvFileError(new Uint8Array(CSV_LIMITS.maxBytes + 1).fill(65)), /up to 1 MB/);
  assert.match(csvFileError(enc('%PDF-1.4 ...'), { name: 'fake.csv' }), /This is a PDF/);
  assert.match(csvFileError(new Uint8Array([0x50, 0x4b, 3, 4, 0]), { name: 'book.csv' }), /Excel or zip/);
  assert.match(csvFileError(new Uint8Array([65, 0, 66]), { name: 'x.csv' }), /not a text file/);
  assert.match(csvFileError(new Uint8Array([0xff, 0xfe, 0x41]), { name: 'x.csv' }), /not UTF-8/);
  assert.match(csvFileError(enc('a,b\n1,2'), { name: 'script.exe' }), /Choose a .csv file/);
});

test('CSV parsing: quotes, escaped quotes, CRLF, BOM, semicolons, blank lines, limits', () => {
  const t = parseCsv(decodeCsv(enc('﻿Name,Team\r\n"Smith, Jo","The ""Aces"""\r\n\r\nBob,\r\n')));
  assert.deepEqual(t.headers, ['Name', 'Team']);
  assert.deepEqual(t.rows, [['Smith, Jo', 'The "Aces"'], ['Bob', '']]);
  assert.equal(parseCsv('a;b\n1;2').delimiter, ';');
  assert.equal(parseCsv('a\tb\n1\t2').delimiter, '\t');
  assert.deepEqual(parseCsv('a,b\n"multi\nline",x').rows, [['multi\nline', 'x']]);
  assert.throws(() => parseCsv('a,b\n"open,x'), /unclosed quote/);
  assert.throws(() => parseCsv('a,b\n'), /header row and at least one data row/);
  assert.throws(() => parseCsv(`a\n${'x'.repeat(501)}`), /longer than 500/);
  assert.throws(() => parseCsv(`${Array.from({ length: 31 }, (_, i) => `c${i}`).join(',')}\n1`), /Too many columns/);
  assert.throws(() => parseCsv(`a\n${'x\n'.repeat(2001)}`), /Too many rows/);
});

test('columns are detected and can be mapped', () => {
  assert.deepEqual(autoMap('fixtures', ['Date', 'Player 1', 'Player 2', 'Race']), { home: 1, away: 2, date: 0, time: null, race_to: 3, table: null });
  assert.deepEqual(autoMap('players', ['Full name', 'Club']), { name: 0, team: 1 });
  assert.deepEqual(autoMap('players', ['Something']), { name: null, team: null });
  assert.deepEqual(autoMap('results', ['home', 'away', 'score a', 'score b']), { home: 0, away: 1, date: null, home_score: 2, away_score: 3, type: null });
});

test('values: names (formula injection refused), dates (day first), times, numbers', () => {
  assert.deepEqual(cleanName('  Jo   Smith '), { value: 'Jo Smith' });
  for (const bad of ['=1+1', '+27 82', '-x', '@SUM(A1)', '=HYPERLINK("http://evil")']) assert.match(cleanName(bad).error, /formula/);
  assert.match(cleanName('x'.repeat(81)).error, /80/);
  assert.match(cleanName('a\u0007b').error, /control/);
  assert.equal(parseDate('2027-01-12'), '2027-01-12');
  assert.equal(parseDate('12/01/2027'), '2027-01-12', 'day first');
  assert.equal(parseDate('12.1.27'), '2027-01-12');
  assert.equal(parseDate('12 Jan 2027'), '2027-01-12');
  assert.equal(parseDate('3 February 2027'), '2027-02-03');
  assert.equal(parseDate('31/02/2027'), undefined, 'not a real date');
  assert.equal(parseDate('next tuesday'), undefined);
  assert.equal(parseDate(''), null);
  assert.equal(parseTime('19:30'), '19:30');
  assert.equal(parseTime('7h05'), '07:05');
  assert.equal(parseTime('25:00'), undefined);
});

test('records: invalid, duplicate and skipped rows; corrections re-validate; only kept valid rows are sent', () => {
  const table = parseCsv('Player A,Player B,Date,Time,Race to\nAnn,Ben,12/01/2027,19:00,5\nann,ben,12/01/2027,19:00,7\n=cmd,Ben,,,\nAnn,Ann,,,\nCal,Dee,31/02/2027,,\nEve,Fay,,19:00,\nGus,Hal,,,abc\nIvy,Jon,,,');
  const recs = buildRecords('fixtures', table, autoMap('fixtures', table.headers));
  assert.deepEqual(recs.map(r => r.status), ['ok', 'duplicate', 'invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'ok']);
  assert.match(recs[2].problems[0], /formula/);
  assert.match(recs[3].problems[0], /cannot play itself/);
  assert.match(recs[5].problems[0], /A time needs a date/);
  assert.match(recs[6].problems[0], /whole number from 1 to 99/);
  assert.deepEqual(recordCounts(recs), { ok: 2, invalid: 5, duplicate: 1, skip: 0 });
  // The organiser corrects row 4 and skips row 8.
  const fixed = validateRecord('fixtures', { rowNo: 4, raw: { ...recs[2].raw, home: 'Kim', away: 'Lee' } });
  assert.equal(fixed.status, 'ok');
  const skipped = validateRecord('fixtures', { ...recs[7], skip: true });
  const payload = importPayload('fixtures', [recs[0], fixed, skipped, recs[1], recs[2]]);
  assert.equal(payload.length, 2);
  assert.deepEqual(Object.keys(payload[0]).sort(), ['away', 'date', 'home', 'race_to', 'table']);
  assert.equal(new Date(payload[0].date).getHours(), 19);
  assert.equal(payload[0].race_to, 5);
  // Missing required column.
  const noAway = buildRecords('fixtures', parseCsv('Player A\nAnn'), { home: 0, away: null });
  assert.match(noAway[0].problems[0], /Player B is missing/);
  // Results: scores must be numbers; type 1v1/team.
  const res = buildRecords('results', parseCsv('home,away,home score,away score,type\nA,B,5,3,1v1\nC,D,five,1,\nE,F,1,2,doubles'),
    { home: 0, away: 1, date: null, home_score: 2, away_score: 3, type: 4 });
  assert.deepEqual(res.map(r => r.status), ['ok', 'invalid', 'invalid']);
  assert.deepEqual(importPayload('results', res), [{ home: 'A', away: 'B', date: '', home_score: 5, away_score: 3, type: 'player' }]);
});

test('templates and exports are formula-safe CSV', () => {
  assert.equal(escapeCsvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(escapeCsvCell('+27 82'), "'+27 82");
  assert.equal(escapeCsvCell('@x'), "'@x");
  assert.equal(escapeCsvCell('-1'), "'-1");
  assert.equal(escapeCsvCell('a,b'), '"a,b"');
  assert.equal(escapeCsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(toCsv([['a', 'b']]), 'a,b\r\n');
  for (const kind of Object.keys(IMPORT_TYPES)) {
    const t = parseCsv(templateCsv(kind));
    const map = autoMap(kind, t.headers);
    const recs = buildRecords(kind, t, map);
    assert.ok(recs.every(r => r.status === 'ok'), `${kind} template imports cleanly`);
  }
  const s = summaryCsv({ imported: [{ row: 2, name: 'A v B', unverified: true }], skipped: [{ row: 3, reason: 'Listed twice' }], rejected: [{ row: 4, name: '=evil()', reason: 'x' }] });
  assert.match(s, /Imported \(unverified\)/);
  assert.match(s, /'=evil\(\)/);
});

test('sha256 fingerprint', async () => {
  assert.equal(await sha256Hex(enc('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('PDF files: real PDFs only, size and damage checks', () => {
  assert.equal(pdfFileError(makePdf([['Hello']])), '');
  assert.equal(pdfFileError(new Uint8Array()), 'The file is empty.');
  assert.match(pdfFileError(enc('Name,Team\nA,B')), /not a PDF/);
  assert.match(pdfFileError(enc('%PDF-1.4\n1 0 obj')), /incomplete or damaged/);
  const big = new Uint8Array(PDF_LIMITS.maxBytes + 1);
  big.set(enc('%PDF-1.4'));
  assert.match(pdfFileError(big), /up to 10 MB/);
});

test('PDF text extraction: lines in order across pages; embedded JavaScript is never run', async () => {
  globalThis.__pdfScriptRan = false;
  const bytes = makePdf([['Spring League Fixtures', 'Ann v Ben 12/01/2027 19:00', 'Cal vs Dee 12/01/2027'], ['Eve versus Fay 19/01/2027']],
    { openActionJs: 'globalThis.__pdfScriptRan = true; app.alert("x")' });
  const r = await extractPdfText(bytes, { pdfjs });
  assert.deepEqual(r.lines.map(l => [l.page, l.text]), [
    [1, 'Spring League Fixtures'], [1, 'Ann v Ben 12/01/2027 19:00'], [1, 'Cal vs Dee 12/01/2027'], [2, 'Eve versus Fay 19/01/2027']]);
  assert.equal(r.truncated, false);
  assert.equal(globalThis.__pdfScriptRan, false);
});

test('PDF limits and damaged files fail safely with a clear message', async () => {
  const many = makePdf(Array.from({ length: 4 }, (_, i) => [`Page ${i + 1}`]));
  const r = await extractPdfText(many, { pdfjs, limits: { ...PDF_LIMITS, maxPages: 2 } });
  assert.equal(r.pages, 2);
  assert.equal(r.truncated, true);
  const chars = await extractPdfText(makePdf([['a'.repeat(50), 'b'.repeat(50)]]), { pdfjs, limits: { ...PDF_LIMITS, maxChars: 60 } });
  assert.equal(chars.lines.length, 1);
  assert.equal(chars.truncated, true);
  await assert.rejects(extractPdfText(enc('%PDF-1.4\nthis is not really a pdf\n%%EOF'), { pdfjs }), /could not be read/);
  const mangled = makePdf([['Ann v Ben']]);
  mangled.fill(0x20, 200, 400);
  await assert.rejects(extractPdfText(mangled, { pdfjs }), /could not be read/);
});

test('PDF content: fixtures, names and rules recognised; unclear lines reported, never guessed', () => {
  const L = (...t) => t.map(text => ({ page: 1, text }));
  const fx = L('Fixtures 2027', 'Ann Smith v Ben Jones 12/01/2027 19:00', '1. Cal vs Dee', '2027-01-19 Eve versus Fay', 'Gus v =cmd()', 'TBC v ???');
  assert.equal(classify(fx).type, 'fixtures');
  const e = extractFixtures(fx);
  assert.deepEqual(e.rows.map(r => [r.home, r.away, r.date, r.time]), [
    ['Ann Smith', 'Ben Jones', '2027-01-12', '19:00'], ['Cal', 'Dee', '', ''], ['Eve', 'Fay', '2027-01-19', '']]);
  assert.deepEqual(e.unreliable, ['Page 1: Gus v =cmd()', 'Page 1: TBC v ???']);
  assert.deepEqual(parseFixtureLine('Nothing to see here'), null);
  const names = L('Registered players', '1. Thandi Mokoena', '2. Pieter van Wyk', '- Sipho Ndlovu', 'Sipho Ndlovu', 'Phone: 082 555 0000');
  assert.equal(classify(names).type, 'players');
  const n = extractNames(names);
  assert.deepEqual(n.rows.map(r => r.name), ['Thandi Mokoena', 'Pieter van Wyk', 'Sipho Ndlovu'], 'duplicates and headings left out');
  assert.deepEqual(n.unreliable, ['Page 1: Registered players', 'Page 1: Phone: 082 555 0000']);
  assert.equal(classify(L('Red Aces', 'Corner Pocket Club', 'Blue Kings FC')).type, 'teams');
  const rules = L('League rules', '1. Matches are race to 5.', '2. A foul gives ball in hand.', '3. Finals are race to 7.', '4. Semi-finals are race to 5.');
  assert.equal(classify(rules).type, 'rules');
  assert.equal(extractRules(rules).raceTo, 5);
  assert.equal(classify(L('Dear organisers,', 'Thanks for the season.')).type, 'other');
  assert.deepEqual(pdfRowsToRaw('fixtures', e.rows)[0], { home: 'Ann Smith', away: 'Ben Jones', date: '2027-01-12', time: '19:00' });
});
