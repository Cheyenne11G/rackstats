// Shared app-shell layout (src/styles.css). Regression guard for the fixed
// sidebar and the scrolling main column: the sidebar must scroll on its own
// when its groups are taller than the screen, and no page may widen the main
// column past the space beside the sidebar (which made content scroll
// sideways under the sidebar). Checked against the real browser layout with
// headless Chrome when the fix was made; these tests keep the rules in place.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// All declarations for an exact selector, outside or inside a given @media block.
function rule(selector, media = null) {
  const out = {};
  const scopes = [];
  if (media) {
    const re = new RegExp(`@media\\s*\\(${media.replace(/[()]/g, '')}\\)\\s*\\{`, 'g');
    let m;
    while ((m = re.exec(css))) {
      let depth = 1, i = re.lastIndex;
      while (depth && i < css.length) { if (css[i] === '{') depth++; else if (css[i] === '}') depth--; i++; }
      scopes.push(css.slice(re.lastIndex, i - 1));
    }
  } else {
    scopes.push(css.replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, ''));
  }
  for (const scope of scopes) {
    for (const m of scope.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!m[1].split(',').map(x => x.trim()).includes(selector)) continue;
      for (const d of m[2].split(';')) {
        const [k, ...v] = d.split(':');
        if (k && v.length) out[k.trim()] = v.join(':').trim();
      }
    }
  }
  return out;
}

test('the fixed sidebar scrolls independently when its contents are taller than the screen', () => {
  const s = rule('.sidebar');
  assert.equal(s.position, 'fixed');
  assert.equal(s.width, '248px');
  assert.equal(s['overflow-y'], 'auto');
  assert.equal(s['overscroll-behavior'], 'contain');
});

test('the main column starts beside the sidebar and cannot be widened by its content', () => {
  const m = rule('.main-area');
  assert.equal(m['margin-left'], '248px');
  assert.equal(m['min-width'], '0');
  assert.equal(m['overflow-x'], 'clip', 'clip (not hidden) keeps the sticky top bar working');
  assert.equal(rule('.content-wrap')['min-width'], '0');
  assert.equal(rule('.page-stack')['grid-template-columns'], 'minmax(0,1fr)');
  assert.equal(rule('.page-stack>*')['min-width'], '0');
});

test('the page is the only vertical scroller: no fixed heights or hidden overflow on the shell', () => {
  for (const sel of ['html', 'body', '#root', '.app-shell', '.main-area', '.content-wrap']) {
    const r = rule(sel);
    assert.equal(r.height, undefined, `${sel} must not have a fixed height`);
    assert.ok(!['hidden', 'auto', 'scroll'].includes(r.overflow) && !['hidden', 'auto', 'scroll'].includes(r['overflow-y']), `${sel} must not create its own vertical scroller`);
  }
  assert.match(rule('.app-shell')['min-height'], /dvh|vh/);
  assert.equal(rule('.topbar').position, 'sticky');
});

test('mobile: the sidebar becomes an overlay and the main column uses the full width', () => {
  assert.equal(rule('.main-area', 'max-width:760px')['margin-left'], '0');
  assert.match(rule('.sidebar', 'max-width:760px').transform, /translateX\(-100%\)/);
});

test('staging banner: the sidebar, top bar and main column are offset below it', () => {
  assert.equal(rule('.env-staging .sidebar').top, '28px');
  assert.equal(rule('.env-staging .topbar').top, '28px');
  assert.equal(rule('.env-staging .main-area')['padding-top'], '28px');
});
