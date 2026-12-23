import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickQuadVersions, swapQuadSlot, panPoint, quadGridHtml, baselineBadges } from '../studio/ui/quad.js';
import { reviewQa } from '../studio/ui/genres.js';
import { dict } from '../studio/ui/i18n.js';
import { serve } from '../studio/server.js';

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const makeT = lang => (k, vars = {}) => String(dict[lang][k] ?? k).replace(/\{(\w+)\}/g, (_, n) => vars[n] ?? '');

test('pickQuadVersions selects 2-4 unique panes prioritizing original, active variant, and custom slots', () => {
  assert.deepEqual(pickQuadVersions(['original', 'local'], 'local'), ['original', 'local']);
  assert.deepEqual(
    pickQuadVersions(['original', 'local', 'refine', 'median', 'protect-1'], 'refine'),
    ['original', 'refine', 'protect-1', 'median']
  );
  assert.deepEqual(
    pickQuadVersions(['original', 'local', 'refine', 'median'], 'local', ['median', 'deleted', 'refine']),
    ['median', 'refine', 'original', 'local']
  );
  assert.deepEqual(
    swapQuadSlot(['original', 'local', 'drunet', 'chroma'], 3, 'local'),
    ['original', 'chroma', 'drunet', 'local']
  );
  assert.deepEqual(
    swapQuadSlot(['original', 'local', 'drunet', 'chroma'], 0, 'drunet'),
    ['drunet', 'local', 'original', 'chroma']
  );
  assert.deepEqual(pickQuadVersions([], 'original'), []);
});

test('panPoint converts drag deltas proportionally to zoom and clamps inside image bounds', () => {
  // Dragging right (+200px) moves viewport center left (-dx / (width * zoom))
  assert.deepEqual(panPoint([0.5, 0.5], 200, -100, 2000, 1000, 1), [0.4, 0.6]);
  // At 200% zoom the same pixel drag moves half the image fraction
  assert.deepEqual(panPoint([0.5, 0.5], 200, -100, 2000, 1000, 2), [0.45, 0.55]);
  // Extreme drag clamps cleanly to [0.02, 0.98]
  assert.deepEqual(panPoint([0.1, 0.9], 5000, -5000, 1000, 1000, 1), [0.02, 0.98]);
  // Fit mode (zoom=0) leaves point untouched
  assert.deepEqual(panPoint([0.3, 0.7], 100, 100, 1000, 1000, 0), [0.3, 0.7]);
});

test('quadGridHtml renders 2/4 synchronized panes, honors blind mode, and escapes names', () => {
  const frame = {
    id: 1,
    mark: 'edit',
    choice: 'refine',
    versions: {
      original: { width: 4000, height: 3000, shadow: { mean: 40, noise: 4.2, chroma: 2.0, bright: 0 } },
      local: { width: 4000, height: 3000, shadow: { mean: 40, noise: 2.1, chroma: 1.5, bright: 0 }, retained: 94 },
      refine: { width: 4000, height: 3000, shadow: { mean: 41, noise: 2.5, chroma: 1.6, bright: 0 }, retained: 103 },
      'p<1>': { width: 4000, height: 3000, shadow: { mean: 40, noise: 2.2, chroma: 4.5, bright: 0 }, retained: 98 }
    }
  };
  const all = Object.keys(frame.versions);
  const html = quadGridHtml({
    frame,
    slots: pickQuadVersions(all, 'refine'),
    allVersions: all,
    activeVariant: 'refine',
    blind: false,
    zoom: 2,
    pt: [0.5, 0.5],
    labelOf: v => v,
    photoUrl: (f, type, v) => `/photo?f=${f.id}&type=${type}&v=${encodeURIComponent(v)}`,
    reviewQaFn: reviewQa,
    genre: 'general',
    baseQa: frame.versions.original,
    t: makeT('zh'),
    esc
  });
  assert.ok(html.includes('data-count="4"'));
  assert.equal((html.match(/class="quad-pane/g) || []).length, 4);
  assert.equal((html.match(/class="quad-pick"/g) || []).length, 4);
  assert.ok(html.includes('class="quad-pane active" data-pane-slot="1" data-pane-version="refine"'));
  assert.ok(html.includes('quad-qa warn'), 'Chroma spike should flag mini QA pill');
  assert.ok(html.includes('width:1700px;height:1300px'), '200% zoom should scale 850x650 crop');
  assert.ok(!html.includes('<1>'), 'Version names must be HTML-escaped');

  // Blind mode hides dropdowns and version names
  const blindHtml = quadGridHtml({
    frame,
    slots: ['original', 'local', 'refine'],
    allVersions: all,
    activeVariant: 'local',
    blind: true,
    zoom: 0,
    pt: [0.5, 0.5],
    labelOf: v => (v === 'original' ? 'Baseline' : 'Candidate A'),
    photoUrl: (f, type, v) => `/photo?f=${f.id}&type=${type}&v=${v}`,
    reviewQaFn: reviewQa,
    genre: 'general',
    baseQa: frame.versions.original,
    t: makeT('en'),
    esc
  });
  assert.ok(!blindHtml.includes('class="quad-pick"'));
  assert.ok(blindHtml.includes('Candidate A'));
  assert.ok(!blindHtml.includes('pannable'), 'Fit view should not enable drag-pan');
});

test('baselineBadges surfaces 16-bit camera color match and bridge/recovery source in both languages', () => {
  for (const lang of ['zh', 'en']) {
    const t = makeT(lang);
    const b1 = baselineBadges({
      recovery: 'auto-adobe',
      versions: { original: { colorMatch: { applied: true, monochrome: false } } }
    }, t);
    assert.deepEqual(b1, [t('rawColorMatched'), t('rawAutoBridged')]);

    const b2 = baselineBadges({
      recovery: 'libraw-cli',
      versions: { original: { colorMatch: { applied: true, monochrome: true } } }
    }, t);
    assert.deepEqual(b2, [t('rawColorMono'), t('rawCliBridged')]);

    assert.deepEqual(baselineBadges({ versions: { original: {} } }, t), []);
  }
});

test('Studio HTTP server serves /quad.js with JavaScript content-type', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-quad-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { url, server } = await serve(root, { port: 0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const res = await fetch(url + '/quad.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  const body = await res.text();
  assert.ok(body.includes('quadGridHtml'));
});
