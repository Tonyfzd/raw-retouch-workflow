// Automated batch workflow presets, dry-run planning, execution and anomaly review queue.
// Persists custom presets atomically in work/studio/workflows.json (+ .bak).
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { genres, reviewQa } from './ui/genres.js';
import { settings, hasTone } from './ui/color.js';
import { engines } from './engines.js';
import { learnTaste } from './taste.js';

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function loadJsonWithBackup(filePath, backupPath, fallback) {
  const tryRead = (p) => {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SyntaxError('Invalid store root object');
    }
    return parsed;
  };
  if (existsSync(filePath)) {
    try {
      return tryRead(filePath);
    } catch (err) {
      if (err instanceof SyntaxError && existsSync(backupPath)) {
        try {
          const recovered = tryRead(backupPath);
          const temp = filePath + '.tmp';
          writeFileSync(temp, JSON.stringify(recovered, null, 2), { flush: true });
          renameSync(temp, filePath);
          return recovered;
        } catch { /* both corrupt */ }
      }
      throw err;
    }
  }
  if (existsSync(backupPath)) {
    try {
      return tryRead(backupPath);
    } catch { /* fall through */ }
  }
  return fallback;
}

const ALLOWED_ENGINES = engines.filter(e => e !== 'original');
const ADAPTIVE_LEVELS = ['off', 'light', 'balanced', 'strong'];
const GRADE_MODES = ['none', 'profile', 'myStyle', 'params'];

export const BUILTIN_WORKFLOWS = [
  {
    id: 'builtin-natural',
    builtin: true,
    name: '自然纪实 · 自动初筛与轻度精修',
    nameEn: 'Natural Documentary · Auto-Cull & Gentle Refine',
    genre: 'inherit',
    cull: { enabled: true, minScore: 55, keepBestBurst: true, onlyHold: true },
    denoise: { engines: ['local', 'chroma'], adaptiveLevel: 'off' },
    grade: { mode: 'myStyle' },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 3 }
  },
  {
    id: 'builtin-night',
    builtin: true,
    name: '高 ISO 夜景 · 彩噪抑制与保细节',
    nameEn: 'High-ISO Night · Chroma Suppression & Detail Guard',
    genre: 'night',
    cull: { enabled: true, minScore: 45, keepBestBurst: true, onlyHold: true },
    denoise: { engines: ['chroma', 'local'], adaptiveLevel: 'balanced' },
    grade: { mode: 'none' },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 3 }
  },
  {
    id: 'builtin-airshow',
    builtin: true,
    name: '航展 / 长焦连拍 · 连拍优选与边缘精修',
    nameEn: 'Airshow / Telephoto · Burst Best & Edge Refine',
    genre: 'airshow',
    cull: { enabled: true, minScore: 60, keepBestBurst: true, onlyHold: true },
    denoise: { engines: ['local', 'refine'], adaptiveLevel: 'light' },
    grade: { mode: 'none' },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 3 }
  },
  {
    id: 'builtin-portrait',
    builtin: true,
    name: '自然人像 · 个人审美起调与保纹理',
    nameEn: 'Natural Portrait · Personal Style & Texture Guard',
    genre: 'portrait',
    cull: { enabled: true, minScore: 55, keepBestBurst: false, onlyHold: true },
    denoise: { engines: ['local'], adaptiveLevel: 'off' },
    grade: { mode: 'myStyle' },
    review: { pauseOnAnomaly: true, maxFailedBeforePause: 3 }
  }
];

export function validateWorkflow(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('工作流配方格式无效');
  const name = clean(input.name, 60);
  if (!name) throw Error('请输入工作流名称');
  const genre = input.genre === 'inherit' || Object.hasOwn(genres, input.genre) ? input.genre : 'inherit';

  const rawCull = input.cull && typeof input.cull === 'object' ? input.cull : {};
  const cull = {
    enabled: Boolean(rawCull.enabled),
    minScore: Math.round(clamp(Number(rawCull.minScore ?? 55) || 0, 0, 100)),
    keepBestBurst: Boolean(rawCull.keepBestBurst),
    onlyHold: rawCull.onlyHold !== false
  };

  const rawDenoise = input.denoise && typeof input.denoise === 'object' ? input.denoise : {};
  const reqEngines = Array.isArray(rawDenoise.engines) ? rawDenoise.engines : [];
  const validEngines = [...new Set(reqEngines.filter(e => ALLOWED_ENGINES.includes(e)))].slice(0, 3);
  if (reqEngines.length && !validEngines.length) throw Error('包含不支持的降噪引擎');
  const adaptiveLevel = ADAPTIVE_LEVELS.includes(rawDenoise.adaptiveLevel) ? rawDenoise.adaptiveLevel : 'off';

  const rawGrade = input.grade && typeof input.grade === 'object' ? input.grade : {};
  const mode = GRADE_MODES.includes(rawGrade.mode) ? rawGrade.mode : 'none';
  const grade = { mode };
  if (mode === 'profile') {
    const pid = clean(rawGrade.profileId, 64);
    if (!pid) throw Error('请选择要应用的审美档案');
    grade.profileId = pid;
  } else if (mode === 'params') {
    const p = settings(rawGrade.params);
    if (!hasTone(p)) throw Error('自定义调色参数为空');
    grade.params = p;
  }

  const rawReview = input.review && typeof input.review === 'object' ? input.review : {};
  const review = {
    pauseOnAnomaly: rawReview.pauseOnAnomaly !== false,
    maxFailedBeforePause: Math.round(clamp(Number(rawReview.maxFailedBeforePause ?? 3) || 3, 1, 20))
  };

  return { name, genre, cull, denoise: { engines: validEngines, adaptiveLevel }, grade, review };
}

export class WorkflowStore {
  constructor(root) {
    this.root = root;
    mkdirSync(root, { recursive: true });
    this.path = join(root, 'workflows.json');
    this.backupPath = join(root, 'workflows.json.bak');
    this.data = loadJsonWithBackup(this.path, this.backupPath, { schema: 1, workflows: [] });
    if (!Array.isArray(this.data.workflows)) this.data.workflows = [];
  }

  saveFile() {
    if (existsSync(this.path)) copyFileSync(this.path, this.backupPath);
    const temp = this.path + '.tmp';
    writeFileSync(temp, JSON.stringify(this.data, null, 2), { flush: true });
    renameSync(temp, this.path);
  }

  list() {
    const custom = [...this.data.workflows].sort((a, b) => (b.updated || 0) - (a.updated || 0));
    return [...BUILTIN_WORKFLOWS, ...custom];
  }

  get(id) {
    const builtin = BUILTIN_WORKFLOWS.find(w => w.id === id);
    if (builtin) return builtin;
    const found = this.data.workflows.find(w => w.id === id);
    if (!found) throw Error('未找到自动化工作流配方');
    return found;
  }

  save(input) {
    const validated = validateWorkflow(input);
    const existing = input.id && !String(input.id).startsWith('builtin-')
      ? this.data.workflows.find(w => w.id === input.id)
      : this.data.workflows.find(w => w.name.toLowerCase() === validated.name.toLowerCase());
    if (!existing && this.data.workflows.length >= 40) throw Error('最多保存 40 个自定义工作流');
    const entry = {
      id: existing ? existing.id : randomUUID(),
      builtin: false,
      ...validated,
      updated: Date.now()
    };
    if (existing) this.data.workflows = this.data.workflows.filter(w => w.id !== existing.id);
    this.data.workflows.unshift(entry);
    this.saveFile();
    return entry;
  }

  remove(id) {
    if (BUILTIN_WORKFLOWS.some(w => w.id === id)) throw Error('内置工作流不可删除');
    const before = this.data.workflows.length;
    this.data.workflows = this.data.workflows.filter(w => w.id !== id);
    if (this.data.workflows.length === before) throw Error('未找到自动化工作流配方');
    this.saveFile();
  }
}

export function detectAnomalies(project) {
  const genre = project.genre ?? 'general';
  const list = [];
  for (const f of project.items || []) {
    const reasons = [];
    const failedJob = (project.jobs || []).findLast(j => j.frame === f.id && j.status === 'failed');
    if (failedJob) reasons.push({ code: 'job_failed', detail: failedJob.type + ':' + (failedJob.engine || '') });
    if (!f.analysis) {
      if (!failedJob) reasons.push({ code: 'unscanned', detail: 'pending' });
    } else {
      if ((f.analysis.white ?? 0) >= 8) reasons.push({ code: 'highlight_clip', detail: `${f.analysis.white}%` });
      if ((f.analysis.dark ?? 0) >= 18) reasons.push({ code: 'shadow_clip', detail: `${f.analysis.dark}%` });
      if ((f.exif?.iso ?? 0) >= 6400) reasons.push({ code: 'high_iso', detail: `ISO ${f.exif.iso}` });
    }
    const chosen = f.versions?.[f.choice];
    if (chosen?.qa && f.versions?.original?.qa && f.choice !== 'original') {
      const qaReview = reviewQa(genre, chosen.qa, f.versions.original.qa);
      if (qaReview.flags.length) {
        reasons.push({ code: 'qa_flag', detail: qaReview.flags.join(',') });
      }
    }
    if (reasons.length) {
      list.push({ frame: f.id, name: f.name, mark: f.mark, choice: f.choice, reasons });
    }
  }
  return list;
}

function resolveGradeParams(workflow, project, profilesList, projectsList) {
  const mode = workflow.grade?.mode || 'none';
  if (mode === 'none') return null;
  if (mode === 'params') {
    const p = settings(workflow.grade.params);
    return Object.values(p).some(Boolean) ? p : null;
  }
  if (mode === 'profile') {
    const found = (profilesList || []).find(p => p.id === workflow.grade.profileId);
    if (!found) throw Error('工作流关联的审美档案不存在');
    const p = settings(found.params);
    return Object.values(p).some(Boolean) ? p : null;
  }
  if (mode === 'myStyle') {
    const genre = workflow.genre === 'inherit' ? (project.genre ?? 'general') : workflow.genre;
    const taste = learnTaste(projectsList || [], profilesList || [], genre);
    return taste.samples > 0 && hasTone(taste.params) ? settings(taste.params) : null;
  }
  return null;
}

function resolveDenoiseEngines(workflow) {
  const req = Array.isArray(workflow.denoise?.engines) ? workflow.denoise.engines : [];
  return [...new Set(req.filter(e => ALLOWED_ENGINES.includes(e)))];
}

function resolveAdaptiveLevel(workflow, denoiseEngines) {
  const lvl = workflow.denoise?.adaptiveLevel;
  if (!denoiseEngines.length || !ADAPTIVE_LEVELS.includes(lvl) || lvl === 'off') return 'off';
  return lvl;
}

export function planWorkflow(book, project, workflow, profilesList = []) {
  const effectiveGenre = workflow.genre === 'inherit' ? (project.genre ?? 'general') : workflow.genre;
  const scanned = project.items.filter(f => f.analysis);
  const unscanned = project.items.filter(f => !f.analysis);

  // Simulate culling decisions without mutating project.
  const simMarks = new Map(project.items.map(f => [f.id, f.mark]));
  const willPromote = [];
  const willSkip = [];
  if (workflow.cull?.enabled) {
    const touched = new Set();
    const eligible = f => (!workflow.cull.onlyHold || f.mark === 'hold');
    if (workflow.cull.keepBestBurst) {
      const byGroup = new Map();
      for (const f of scanned) {
        if (!f.group || !eligible(f)) continue;
        if (!byGroup.has(f.group)) byGroup.set(f.group, []);
        byGroup.get(f.group).push(f);
      }
      for (const members of byGroup.values()) {
        if (members.length < 2) continue;
        const best = members.find(f => f.best) ||
          members.reduce((x, y) => (x.analysis.score ?? -1) >= (y.analysis.score ?? -1) ? x : y);
        for (const f of members) {
          touched.add(f.id);
          const next = f === best && (f.analysis.score ?? 0) >= workflow.cull.minScore ? 'edit' : 'skip';
          if (f.mark !== next) {
            simMarks.set(f.id, next);
            if (next === 'edit') willPromote.push(f.id);
            else willSkip.push(f.id);
          }
        }
      }
    }
    for (const f of scanned) {
      if (touched.has(f.id) || !eligible(f)) continue;
      if ((f.analysis.score ?? 0) >= workflow.cull.minScore && f.mark !== 'edit') {
        simMarks.set(f.id, 'edit');
        willPromote.push(f.id);
      }
    }
  }

  const targetPicks = scanned.filter(f => simMarks.get(f.id) === 'edit');
  const gradeParams = resolveGradeParams(workflow, project, profilesList, book.data.projects);
  const denoiseEngines = resolveDenoiseEngines(workflow);
  const adaptiveLevel = resolveAdaptiveLevel(workflow, denoiseEngines);
  const anomalies = detectAnomalies(project);

  return {
    workflowId: workflow.id,
    workflowName: workflow.name,
    genre: effectiveGenre,
    totalFrames: project.items.length,
    scannedCount: scanned.length,
    unscannedCount: unscanned.length,
    willPromoteCount: willPromote.length,
    willSkipCount: willSkip.length,
    targetPickCount: targetPicks.length,
    denoiseEngines,
    adaptiveLevel,
    willGrade: Boolean(gradeParams),
    gradeMode: workflow.grade?.mode || 'none',
    anomalyCount: anomalies.length,
    anomalies: anomalies.slice(0, 30)
  };
}

export function executeWorkflow(book, project, workflow, profilesList = []) {
  book.assertEditable(project);
  // Resolve & validate all parameters BEFORE mutating project genre, marks, or job queue.
  const effectiveGenre = workflow.genre === 'inherit' ? (project.genre ?? 'general') : workflow.genre;
  const gradeParams = resolveGradeParams(workflow, project, profilesList, book.data.projects);
  const denoiseEngines = resolveDenoiseEngines(workflow);
  const adaptiveLevel = resolveAdaptiveLevel(workflow, denoiseEngines);

  if (workflow.genre !== 'inherit' && Object.hasOwn(genres, workflow.genre)) {
    project.genre = workflow.genre;
  }

  const scanned = project.items.filter(f => f.analysis);
  const cullChanges = [];
  if (workflow.cull?.enabled) {
    const touched = new Set();
    const eligible = f => (!workflow.cull.onlyHold || f.mark === 'hold');
    if (workflow.cull.keepBestBurst) {
      const byGroup = new Map();
      for (const f of scanned) {
        if (!f.group || !eligible(f)) continue;
        if (!byGroup.has(f.group)) byGroup.set(f.group, []);
        byGroup.get(f.group).push(f);
      }
      for (const members of byGroup.values()) {
        if (members.length < 2) continue;
        const best = members.find(f => f.best) ||
          members.reduce((x, y) => (x.analysis.score ?? -1) >= (y.analysis.score ?? -1) ? x : y);
        for (const f of members) {
          touched.add(f.id);
          const next = f === best && (f.analysis.score ?? 0) >= workflow.cull.minScore ? 'edit' : 'skip';
          if (f.mark !== next) {
            cullChanges.push({ frame: f.id, prevMark: f.mark, prevStars: f.stars, nextMark: next });
            f.mark = next;
          }
        }
      }
    }
    for (const f of scanned) {
      if (touched.has(f.id) || !eligible(f)) continue;
      if ((f.analysis.score ?? 0) >= workflow.cull.minScore && f.mark !== 'edit') {
        cullChanges.push({ frame: f.id, prevMark: f.mark, prevStars: f.stars, nextMark: 'edit' });
        f.mark = 'edit';
      }
    }
  }

  const targetPicks = scanned.filter(f => f.mark === 'edit');
  let queuedDenoise = 0;
  let queuedAdaptive = 0;
  let queuedGrade = 0;

  if (targetPicks.length && denoiseEngines.length) {
    const adaptiveProtection = adaptiveLevel !== 'off'
      ? { base: denoiseEngines[0], adaptive: { genre: effectiveGenre, level: adaptiveLevel }, mode: 'frame' }
      : null;
    const adaptiveEngine = adaptiveProtection
      ? 'protect-' + createHash('sha256').update(JSON.stringify(adaptiveProtection)).digest('hex').slice(0, 16)
      : null;
    for (const f of targetPicks) {
      for (const eng of new Set(['original', ...denoiseEngines])) {
        if (!f.versions[eng]) {
          const before = project.jobs.length;
          book.enqueue(project, f, 'version', eng);
          if (project.jobs.length > before) queuedDenoise++;
        }
      }
      if (adaptiveEngine && !f.versions[adaptiveEngine]) {
        const before = project.jobs.length;
        book.enqueue(project, f, 'version', adaptiveEngine, undefined, adaptiveProtection);
        if (project.jobs.length > before) queuedAdaptive++;
      }
    }
  }

  if (targetPicks.length && gradeParams) {
    // Queue non-destructive 16-bit grade candidates without altering existing delivery choice.
    const beforeCount = project.jobs.length;
    book.action(project, { op: 'gradeBatch', params: gradeParams });
    queuedGrade = project.jobs.slice(beforeCount).filter(j => j.type === 'version' && j.grade).length;
  }

  const anomalies = detectAnomalies(project);
  const runSummary = {
    id: randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    genre: effectiveGenre,
    at: Date.now(),
    targetPicks: targetPicks.length,
    cullChanged: cullChanges.length,
    queuedDenoise,
    queuedAdaptive,
    adaptiveLevel,
    queuedGrade,
    anomalyCount: anomalies.length,
    pauseOnAnomaly: Boolean(workflow.review?.pauseOnAnomaly),
    maxFailedBeforePause: workflow.review?.maxFailedBeforePause ?? 3
  };
  project.lastWorkflow = runSummary;
  book.save();
  return { ...runSummary, cullUndoRows: cullChanges.map(c => ({ frame: c.frame, mark: c.prevMark, stars: c.prevStars })), anomalies };
}
