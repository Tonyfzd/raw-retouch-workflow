import test from 'node:test';
import assert from 'node:assert/strict';
import { setLang, dict } from '../studio/ui/i18n.js';

// Provide minimal document stub before importing region-editor.js (module attaches a keydown listener).
if (typeof globalThis.document === 'undefined') {
  globalThis.document = {
    documentElement: { lang: 'zh-CN' },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
}

const {
  regionToolbarHtml,
  regionPanelHtml,
  handleRegionCommand
} = await import('../studio/ui/region-editor.js');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const btn = (op, label, cls = '', extra = '') => `<button class="${cls}" data-do="${op}" ${extra}>${label}</button>`;
const box = (u0, v0, u1, v1) => [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];

test('v2.4/v2.5 region UI renders zh/en cleanly, escapes XSS, and enforces low-confidence & lock gates', () => {
  for (const k of Object.keys(dict.zh).filter(x => x.startsWith('reg'))) {
    assert.ok(Object.hasOwn(dict.en, k), `Missing English i18n key: ${k}`);
  }

  setLang('zh');
  const d = {
    regionMode: true,
    regionTool: 'click',
    regionExtend: false,
    regionShow: true,
    regionTolerance: 26,
    regionBrushRadius: 0.05,
    activeRegionId: 1,
    regions: [
      {
        id: 1,
        name: '<img src=x onerror=alert(1)>',
        polygons: [box(0.1, 0.1, 0.4, 0.4)],
        notes: [
          { type: 'adjust', text: '<script>evil()</script>' },
          { type: 'preserve', text: '保留纹理' }
        ],
        params: { shadows: 20 },
        feather: 8,
        enabled: true
      },
      {
        id: 2,
        name: 'Locked Sun',
        polygons: [box(0.6, 0.1, 0.8, 0.3)],
        notes: [{ type: 'lock', text: '锁定' }],
        params: {},
        feather: 0,
        enabled: true
      },
      {
        id: 3,
        name: 'Ambiguous Sky',
        polygons: [box(0.1, 0.5, 0.5, 0.9)],
        notes: [{ type: 'adjust', text: '弄好看点' }],
        params: {},
        feather: 6,
        enabled: true
      }
    ],
    regionAssistResult: {
      summary: { total: 3, autoApplicable: 1, needsReview: 1, locked: 1, checkOnly: 0 },
      objects: [
        {
          id: 1, name: 'Obj1', action: 'apply', confidence: 0.84, lowConfidence: false,
          autoApply: true, conflict: false, conflicts: [],
          reasons: ['<svg onload=alert(1)>'],
          roiStats: { coveragePct: 9.0, meanLuma: 110, highlightClipPct: 0, shadowClipPct: 1.2 },
          suggestedParams: { shadows: 24 }
        },
        {
          id: 2, name: 'Locked Sun', action: 'lock', confidence: 1.0, lowConfidence: false,
          autoApply: false, conflict: false, conflicts: [], reasons: ['Locked'],
          roiStats: { coveragePct: 4.0, meanLuma: 245, highlightClipPct: 12, shadowClipPct: 0 },
          suggestedParams: {}
        },
        {
          id: 3, name: 'Ambiguous Sky', action: 'review', confidence: 0.32, lowConfidence: true,
          autoApply: false, conflict: false, conflicts: [], reasons: ['模糊要求'],
          roiStats: { coveragePct: 16.0, meanLuma: 140, highlightClipPct: 0, shadowClipPct: 0 },
          suggestedParams: {}
        }
      ]
    }
  };

  const toolbar = regionToolbarHtml(d, btn);
  assert.match(toolbar, /data-do="reg-tool" data-value="click"/);
  assert.match(toolbar, /id="regionTol"/);

  // Active Object 1: XSS escaped, preserve notice shown, applyAssist has proper data-value="1"
  const stateNoModel = { regionAssist: { subjectModelInstalled: false, localVisionValid: false } };
  const panel1 = regionPanelHtml(d, { id: 1 }, stateNoModel, btn, esc);
  assert.ok(!panel1.includes('<img src=x'), 'Object name must be HTML escaped');
  assert.ok(!panel1.includes('<script>evil()'), 'Note text must be HTML escaped');
  assert.ok(!panel1.includes('<svg onload='), 'Assist reason must be HTML escaped');
  assert.match(panel1, /未安装本地主体模型/);
  assert.match(panel1, /reg-preserve-notice/);
  assert.match(panel1, /data-do="reg-applyAssist" data-value="1"/);

  // Active Object 2 (Lock): shows lock notice and omits local tone sliders
  d.activeRegionId = 2;
  const panel2 = regionPanelHtml(d, { id: 1 }, stateNoModel, btn, esc);
  assert.match(panel2, /reg-lock-notice/);
  assert.ok(!panel2.includes('data-reg-tone="exposure"'), 'Locked object must not expose tone sliders');

  // Active Object 3 (Low confidence): shows warning gate and NO auto-apply button
  d.activeRegionId = 3;
  const panel3 = regionPanelHtml(d, { id: 1 }, stateNoModel, btn, esc);
  assert.match(panel3, /region-assist-card is-warn/);
  assert.match(panel3, /reg-gate-note/);
  assert.ok(!panel3.includes('data-do="reg-applyAssist"'));

  // English mode renders without falling back to Chinese keys
  setLang('en');
  const panelEn = regionPanelHtml(d, { id: 1 }, stateNoModel, btn, esc);
  assert.match(panelEn, /Multi-Object Local Editing/);
  assert.match(panelEn, /No local subject model installed/);
  setLang('zh');
});

test('v2.5 region commands enforce low-confidence apply gate and mask non-empty invariant', async () => {
  const toasts = [];
  let commits = 0, renders = 0, repaints = 0;
  const d = {
    activeRegionId: 1,
    regions: [
      {
        id: 1, name: 'Boat', polygons: [box(0.1, 0.1, 0.4, 0.4)],
        notes: [{ type: 'adjust', text: 'lift shadows' }], params: {}, feather: 8, enabled: true
      },
      {
        id: 2, name: 'Sun', polygons: [box(0.6, 0.1, 0.8, 0.3)],
        notes: [{ type: 'lock', text: 'lock' }], params: {}, feather: 0, enabled: true
      },
      {
        id: 3, name: 'Unclear', polygons: [box(0.1, 0.5, 0.4, 0.8)],
        notes: [{ type: 'adjust', text: 'better' }], params: {}, feather: 8, enabled: true
      }
    ],
    regionAssistResult: {
      objects: [
        { id: 1, action: 'apply', autoApply: true, lowConfidence: false, conflict: false, suggestedParams: { shadows: 22 } },
        { id: 2, action: 'lock', autoApply: false, lowConfidence: false, conflict: false, suggestedParams: { exposure: -40 } },
        { id: 3, action: 'review', autoApply: false, lowConfidence: true, conflict: false, suggestedParams: { exposure: 15 } }
      ]
    }
  };
  const editor = {
    d, f: { id: 1 }, id: 'p1',
    toast: msg => toasts.push(msg),
    render: () => { renders++; },
    action: async () => {},
    ask: async () => true
  };
  const helpers = {
    commitRegions: next => { d.regions = next; commits++; },
    repaint: () => { repaints++; }
  };

  // Direct reg-applyAssist on low-confidence object 3 must be blocked
  await handleRegionCommand('applyAssist', '3', editor, helpers);
  assert.deepEqual(d.regions[2].params, {});
  assert.equal(commits, 0);

  // Direct reg-applyAssistForce on locked object 2 must also be blocked
  await handleRegionCommand('applyAssistForce', '2', editor, helpers);
  assert.deepEqual(d.regions[1].params, {});
  assert.equal(commits, 0);

  // reg-applyAllSafe applies ONLY high-confidence object 1
  await handleRegionCommand('applyAllSafe', '', editor, helpers);
  assert.deepEqual(d.regions[0].params, { shadows: 22 });
  assert.deepEqual(d.regions[1].params, {});
  assert.deepEqual(d.regions[2].params, {});
  assert.equal(commits, 1);
  assert.ok(renders >= 1 && repaints >= 1);

  // Undo stroke cannot leave a brush-only object with an empty mask
  d.regions[0] = {
    id: 1, name: 'BrushOnly', polygons: [],
    strokes: [{ center: [0.5, 0.5], radius: 0.05, op: 'add' }],
    notes: [{ type: 'adjust', text: 'x' }], params: {}, feather: 8, enabled: true
  };
  await handleRegionCommand('undoStroke', '', editor, helpers);
  assert.equal(d.regions[0].strokes.length, 1, 'Must keep last add stroke so mask never becomes empty');
});
