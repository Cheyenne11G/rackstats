// PDF imports (migration 0018). A PDF is only READ for its text: pdf.js runs
// with eval disabled, no scripting, no XFA forms and no embedded fonts, with
// limits on size, pages, text and time. Extracted text is untrusted data. It is
// shown for review and turned into the same rows a CSV import produces; the
// organiser confirms everything, and nothing is published or approved here.
import { cleanName, parseDate, parseTime } from './imports.js';

export const PDF_LIMITS = { maxBytes: 10 * 1024 * 1024, maxPages: 50, maxChars: 200000, timeoutMs: 20000 };

// The file must really be a PDF: "%PDF-" in its first 1 KB, an end marker,
// and not too large.
export function pdfFileError(bytes) {
  if (!bytes || bytes.length === 0) return 'The file is empty.';
  if (bytes.length > PDF_LIMITS.maxBytes) return 'The PDF is too large. PDFs can be up to 10 MB.';
  const head = new TextDecoder('latin1').decode(bytes.slice(0, 1024));
  if (!head.includes('%PDF-')) return 'This file is not a PDF.';
  const tail = new TextDecoder('latin1').decode(bytes.slice(Math.max(0, bytes.length - 2048)));
  if (!tail.includes('%%EOF')) return 'The PDF looks incomplete or damaged.';
  return '';
}

const withTimeout = (promise, ms, onTimeout) => {
  let t;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => { onTimeout?.(); reject(new Error('Reading the PDF took too long.')); }, ms); })])
    .finally(() => clearTimeout(t));
};

// → { lines, pages, totalPages, truncated }. Lines are rebuilt from text
// positions (items on the same baseline, left to right).
export async function extractPdfText(bytes, { pdfjs, limits = PDF_LIMITS } = {}) {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    isEvalSupported: false,
    enableXfa: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
    verbosity: 0
  });
  const work = (async () => {
    const doc = await task.promise;
    const pages = Math.min(doc.numPages, limits.maxPages);
    const lines = [];
    let chars = 0;
    let truncated = doc.numPages > limits.maxPages;
    for (let p = 1; p <= pages && !truncated; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const rows = new Map();
      for (const item of content.items) {
        if (typeof item.str !== 'string' || !item.str.trim()) continue;
        const y = Math.round(item.transform[5] / 2) * 2;
        const x = item.transform[4];
        if (!rows.has(y)) rows.set(y, []);
        rows.get(y).push({ x, s: item.str });
      }
      for (const y of [...rows.keys()].sort((a, b) => b - a)) {
        const text = rows.get(y).sort((a, b) => a.x - b.x).map(i => i.s).join(' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        chars += text.length;
        if (chars > limits.maxChars) { truncated = true; break; }
        lines.push({ page: p, text });
      }
      page.cleanup();
    }
    await doc.destroy();
    return { lines, pages, totalPages: doc.numPages, truncated };
  })();
  try {
    return await withTimeout(work, limits.timeoutMs, () => task.destroy());
  } catch (err) {
    task.destroy();
    const msg = String(err?.message || '');
    if (/password/i.test(msg) || err?.name === 'PasswordException') throw new Error('This PDF is password-protected. Remove the password and try again.');
    if (/took too long/.test(msg)) throw err;
    throw new Error('The PDF could not be read. It may be damaged or a scanned image without text.');
  }
}

// ---------------------------------------------------------------------------
// Recognising content
// ---------------------------------------------------------------------------
const DATE = String.raw`(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4})`;
const TIME = String.raw`(\d{1,2}[:h.]\d{2})`;
// "A v B", "A vs B", "A versus B", optionally with a date and time before or after.
const FIXTURE = new RegExp(String.raw`^(?:${DATE}\s+)?(?:${TIME}\s+)?(.+?)\s+(?:v|vs|versus)\.?\s+(.+?)(?:\s+${DATE})?(?:\s+${TIME})?$`, 'i');
const RULE_WORDS = /\b(rule|rules|foul|break|frame|race to|cue ball|black ball|8-ball|9-ball|referee|forfeit|conduct|handicap|tie-?break)\b/i;

export function parseFixtureLine(text) {
  const m = String(text).match(FIXTURE);
  if (!m) return null;
  const [, d1, t1, home, away, d2, t2] = m;
  const h = cleanName(home.replace(/^[\d.)\s-]+(?=[A-Za-z])/, ''));
  const a = cleanName(away);
  const date = parseDate(d1 || d2 || '');
  const time = parseTime(t1 || t2 || '');
  const hasLetter = x => /[A-Za-z]/.test(x);
  if (h.error || a.error || !hasLetter(h.value) || !hasLetter(a.value) || date === undefined || time === undefined) return { reliable: false, text };
  return { reliable: true, home: h.value, away: a.value, date: date ?? null, time: time ?? null, text };
}

// 1-5 capitalised words (particles such as "van" or "de" allowed), letters only.
const PARTICLES = new Set(['van', 'de', 'der', 'den', 'du', 'le', 'la', 'von', 'da', 'del', 'dos', 'e']);
const looksLikeName = t => {
  if (!/^[A-Za-z][A-Za-z'’.\- ]{1,78}[A-Za-z.]$/.test(t)) return false;
  const words = t.split(' ');
  return words.length <= 5 && words.every(w => /^[A-Z][A-Za-z'’.\-]*$/.test(w) || PARTICLES.has(w)) && words.some(w => /^[A-Z]/.test(w));
};
const stripBullet = t => t.replace(/^\s*(\d+[.)]|[-•*])\s*/, '').trim();

export function classify(lines) {
  const texts = lines.map(l => l.text);
  const n = Math.max(1, texts.length);
  const fixtures = texts.filter(t => parseFixtureLine(t)?.reliable).length;
  // Numbered lines count as rules only when they read like sentences.
  const rules = texts.filter(t => RULE_WORDS.test(t) || (/^\d+(\.\d+)*[.)]?\s+\S/.test(t) && t.split(' ').length > 5)).length;
  const names = texts.map(stripBullet).filter(looksLikeName).length;
  const teamish = texts.map(stripBullet).filter(t => looksLikeName(t) && /\b(team|fc|club|united|aces|kings|pockets?)\b/i.test(t)).length;
  const scores = { fixtures: fixtures / n, rules: rules / n, names: names / n };
  let type = 'other';
  if (scores.fixtures >= 0.3) type = 'fixtures';
  else if (scores.rules >= 0.3) type = 'rules';
  else if (scores.names >= 0.5) type = teamish > names / 2 ? 'teams' : 'players';
  return { type, scores, counts: { fixtures, rules, names, lines: texts.length } };
}

// Fixture rows plus the lines that look like fixtures but could not be read
// reliably (shown to the organiser, never guessed).
export function extractFixtures(lines) {
  const rows = [];
  const unreliable = [];
  for (const l of lines) {
    const f = parseFixtureLine(l.text);
    if (f?.reliable) rows.push({ home: f.home, away: f.away, date: f.date ?? '', time: f.time ?? '', source: `Page ${l.page}: ${l.text}` });
    else if (f || /\s(v|vs|versus)\.?\s/i.test(l.text)) unreliable.push(`Page ${l.page}: ${l.text}`);
  }
  return { rows, unreliable };
}

export function extractNames(lines) {
  const rows = [];
  const unreliable = [];
  const seen = new Set();
  for (const l of lines) {
    const t = stripBullet(l.text);
    if (!t) continue;
    if (looksLikeName(t) && !RULE_WORDS.test(t)) {
      const c = cleanName(t);
      if (!c.error && !seen.has(c.value.toLowerCase())) { seen.add(c.value.toLowerCase()); rows.push({ name: c.value, source: `Page ${l.page}: ${l.text}` }); }
    } else unreliable.push(`Page ${l.page}: ${l.text}`);
  }
  return { rows, unreliable };
}

// Rules are kept as reference text; a common "race to N" is suggested.
export function extractRules(lines) {
  const text = lines.map(l => l.text).join('\n').slice(0, 20000);
  const races = [...text.matchAll(/race\s+to\s+(\d{1,2})\b/gi)].map(m => Number(m[1])).filter(n => n >= 1 && n <= 99);
  const counts = races.reduce((m, r) => m.set(r, (m.get(r) ?? 0) + 1), new Map());
  const raceTo = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { text, raceTo };
}

// Rows in the shape buildRecords' raw values use, for the shared review step.
export function pdfRowsToRaw(kind, rows) {
  if (kind === 'players' || kind === 'teams') return rows.map(r => ({ name: r.name }));
  return rows.map(r => ({ home: r.home, away: r.away, date: r.date ?? '', time: r.time ?? '' }));
}
