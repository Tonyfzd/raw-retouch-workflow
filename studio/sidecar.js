// Lightroom Classic / Camera Raw XMP Sidecar dry-run planner and isolated bundle exporter.
// Never mutates original photo folders directly; writes verified sidecars + SHA-256 manifest to a fresh folder.
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { hash } from './process.js';
import { settings } from './ui/color.js';
import { toSidecarXmp, mergeSidecarXmp } from './ui/xmp.js';

const sha256Text = text => createHash('sha256').update(text, 'utf8').digest('hex');
const RESERVED_WIN_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function sanitizeSidecarStem(rawStem) {
  let stem = String(rawStem ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!stem) stem = 'frame';
  if (RESERVED_WIN_NAME.test(stem)) stem = '_' + stem;
  return stem;
}
const pickFlagOf = mark => (mark === 'edit' ? 'pick' : mark === 'skip' ? 'reject' : 'unflagged');
const labelOf = (mark, includeLabel) => {
  if (!includeLabel) return '';
  return mark === 'edit' ? 'Green' : mark === 'skip' ? 'Red' : '';
};

async function readAdjacentXmp(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) return null;
  const candidate = join(dirname(sourcePath), parse(sourcePath).name + '.xmp');
  try {
    const st = await lstat(candidate);
    if (!st.isFile() || st.size === 0 || st.size > 262144) return null;
    const text = await readFile(candidate, 'utf8');
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) return null;
    return { text, sha256: sha256Text(text) };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return null;
  }
}

function collectStems(frames) {
  const seen = new Map();
  for (const f of frames) {
    const stem = sanitizeSidecarStem(parse(f.name).name);
    const key = stem.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw Error(`同主名冲突（${stem}），无法生成唯一 XMP Sidecar`);
    seen.set(key, f.id);
  }
}

export async function planLightroomSync(project, options = {}) {
  const markFilter = options.mark === 'all' ? 'all' : 'edit';
  const includeLabel = Boolean(options.includeLabel);
  const mergeExisting = options.mergeExisting !== false;
  const checkAdjacent = options.checkAdjacent !== false;
  const computeHash = Boolean(options.computeHash);
  const includeXml = Boolean(options.includeXml);

  const matched = project.items.filter(f => markFilter === 'all' || f.mark === markFilter);
  collectStems(matched);

  const items = [];
  let withGrade = 0, withRating = 0, existingCount = 0, conflictCount = 0, warningCount = 0;

  for (const f of matched) {
    const stem = sanitizeSidecarStem(parse(f.name).name);
    const sidecarName = stem + '.xmp';
    const chosen = f.versions?.[f.choice];
    const gradeParams = chosen?.qa?.grade?.params ? settings(chosen.qa.grade.params) : null;
    const gradeKeys = gradeParams ? Object.entries(gradeParams).filter(([, v]) => Boolean(v)).map(([k]) => k) : [];
    const hasGrade = gradeKeys.length > 0;
    if (hasGrade) withGrade++;
    const stars = Number.isInteger(f.stars) && f.stars >= 0 && f.stars <= 5 ? f.stars : 0;
    if (stars > 0) withRating++;

    let sourceSha256 = f.recovery?.sourceSha256 || null;
    if (!sourceSha256 && computeHash && f.source) {
      try {
        const st = await lstat(f.source);
        if (st.isFile()) sourceSha256 = await hash(f.source);
      } catch { /* Source may be offline during dry-run. */ }
    }
    const versionSha256 = (f.delivery?.engine === f.choice && f.delivery?.sourceSha256)
      || chosen?.qa?.psReturn?.sourceSha256
      || null;

    const label = labelOf(f.mark, includeLabel);
    const meta = {
      rating: stars,
      label: label || undefined,
      mark: f.mark,
      version: f.choice,
      ...(sourceSha256 && { sourceSha256 })
    };

    const adjacent = checkAdjacent ? await readAdjacentXmp(f.source) : null;
    let xml = '', conflicts = [], existingXmpSha256 = null, warning = null;
    if (adjacent) {
      existingCount++;
      existingXmpSha256 = adjacent.sha256;
      if (mergeExisting) {
        try {
          const merged = mergeSidecarXmp(adjacent.text, gradeParams, meta);
          xml = merged.xml;
          conflicts = merged.conflicts;
        } catch (err) {
          warning = `现有 XMP 无法合并，已回退为全新 Sidecar: ${err?.message || '格式无效'}`;
          warningCount++;
          xml = toSidecarXmp(gradeParams, meta);
        }
      } else {
        xml = toSidecarXmp(gradeParams, meta);
      }
      if (conflicts.length) conflictCount += conflicts.length;
    } else {
      xml = toSidecarXmp(gradeParams, meta);
    }

    items.push({
      frame: f.id,
      name: f.name,
      sidecarName,
      mark: f.mark,
      pickFlag: pickFlagOf(f.mark),
      stars,
      ...(label && { label }),
      version: f.choice,
      hasGrade,
      gradeKeys,
      ...(hasGrade && { params: gradeParams }),
      ...(sourceSha256 && { sourceSha256 }),
      ...(versionSha256 && { versionSha256 }),
      hasExistingXmp: Boolean(adjacent),
      ...(existingXmpSha256 && { existingXmpSha256 }),
      ...(warning && { warning }),
      conflicts,
      xmpSha256: sha256Text(xml),
      ...(includeXml && { xml })
    });
  }

  return {
    projectId: project.id,
    projectName: project.name,
    genre: project.genre ?? 'general',
    mark: markFilter,
    includeLabel,
    mergeExisting,
    total: items.length,
    withGrade,
    withRating,
    existingCount,
    conflictCount,
    warningCount,
    items
  };
}

export async function exportSidecarBundle(project, outDir, options = {}) {
  const plan = await planLightroomSync(project, { ...options, computeHash: true, includeXml: true });
  if (!plan.total) throw Error('没有可导出的照片 / No frames matched for Lightroom XMP export');

  await mkdir(outDir);
  const manifestItems = [];
  for (const item of plan.items) {
    const file = join(outDir, item.sidecarName);
    await writeFile(file, item.xml, { encoding: 'utf8', flag: 'wx' });
    const verifiedSha = await hash(file);
    if (verifiedSha !== item.xmpSha256) throw Error(`XMP 写入校验失败: ${item.sidecarName}`);
    const { xml, params, ...summary } = item;
    manifestItems.push({ ...summary, xmpSha256: verifiedSha });
  }

  const manifest = {
    format: 'ShibaRAW-sidecar-sync',
    version: 1,
    created: new Date().toISOString(),
    projectName: plan.projectName,
    genre: plan.genre,
    mark: plan.mark,
    includeLabel: plan.includeLabel,
    mergeExisting: plan.mergeExisting,
    count: manifestItems.length,
    withGrade: plan.withGrade,
    withRating: plan.withRating,
    existingCount: plan.existingCount,
    conflictCount: plan.conflictCount,
    ...(plan.warningCount && { warningCount: plan.warningCount }),
    note: 'Isolated non-destructive Lightroom XMP Sidecar batch. Review conflicts before copying beside RAW files or importing via lightroom-mcp.',
    items: manifestItems
  };

  await writeFile(join(outDir, 'sidecar-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  return {
    dir: outDir,
    count: manifest.count,
    conflictCount: manifest.conflictCount,
    manifest
  };
}
