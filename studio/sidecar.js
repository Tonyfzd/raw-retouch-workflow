// Lightroom Classic / Camera Raw XMP Sidecar dry-run planner and isolated bundle exporter.
// Never mutates original photo folders directly; writes verified sidecars + SHA-256 manifest to a fresh folder.
import { copyFile, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { createHash } from 'node:crypto';
import { hash } from './process.js';
import { checkTiff } from '../src/prepare.js';
import { settings } from './ui/color.js';
import { validateXmpStructure } from './xmp-structure.js';
import { toSidecarXmp, mergeSidecarXmp } from './ui/xmp.js';
import { planRegionHandoff } from './region-handoff.js';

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

const MAX_ADJACENT_XMP_BYTES = 262144;
const UTF8_STRICT_DECODER = new TextDecoder('utf-8', {fatal:true});

async function readAdjacentXmp(sourcePath) {
  if (!sourcePath) return null;
  const stem = join(dirname(sourcePath),parse(sourcePath).name);
  for (const ext of process.platform==='win32'?['.xmp']:['.xmp','.XMP']) {
    const candidate = stem + ext;
    try {
      const st = await lstat(candidate);
      if (!st.isFile() || !st.size || st.size > MAX_ADJACENT_XMP_BYTES) return {status:'unsupported'};
      const bytes = await readFile(candidate);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      try {
        const text = UTF8_STRICT_DECODER.decode(bytes);
        return validateXmpStructure(text).ok ? {text,sha256,status:'ok'} : {sha256,status:'invalid'};
      } catch { return {sha256,status:'invalid'}; }
    } catch (err) {
      if (err.code !== 'ENOENT') return {status:'unreadable'};
    }
  }
  return null;
}

async function liveHash(path) {
  try {
    const before = await lstat(path);
    if (!before.isFile()) return null;
    const sha = await hash(path);
    const after = await lstat(path);
    return after.ino === before.ino && after.size === before.size && after.mtimeMs === before.mtimeMs ? sha : null;
  } catch { return null; }
}

function selectionDigest(project,mark) {
  const frames = project.items.filter(f=>mark==='all'||f.mark===mark).map(f=>{
    const chosen=f.versions?.[f.choice];
    return [f.id,f.name,f.source,f.mark,f.stars,f.choice,chosen?.file,chosen?.qa?.grade,f.regions?.draftRev,f.regions?.objects?.length];
  });
  return sha256Text(JSON.stringify([project.id,project.name,project.genre,frames]));
}

function staleReview() {
  return Object.assign(Error('SIDECAR_STALE · 请重新预检 / Review the sidecars again'),{code:'SIDECAR_STALE'});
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
  const skipUnmergeable = mergeExisting && options.skipUnmergeable === true;
  const checkAdjacent = options.checkAdjacent !== false;
  const computeHash = Boolean(options.computeHash);
  const includeXml = Boolean(options.includeXml);
  const selection = selectionDigest(project,markFilter);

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

    const sourceSha256 = computeHash ? await liveHash(f.source) : f.recovery?.sourceSha256;
    const versionSha256 = computeHash && chosen?.file ? await liveHash(chosen.file)
      : (f.delivery?.engine === f.choice && f.delivery?.sourceSha256)
      || chosen?.qa?.psReturn?.sourceSha256
      || null;
    if (computeHash && (!sourceSha256 || (chosen?.file && !versionSha256))) {
      throw Error('无法校验原片或选中版本 / Cannot verify source or selected version');
    }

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
          if (!adjacent.text) throw Error('Unsupported XMP');
          const merged = mergeSidecarXmp(adjacent.text, gradeParams, meta);
          if (!validateXmpStructure(merged.xml).ok) throw Error('Invalid merged XMP');
          xml = merged.xml;
          conflicts = merged.conflicts;
        } catch {
          warning = '无法安全合并已有 XMP / Cannot safely merge existing XMP';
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

    const hasRegions = Boolean(chosen?.qa?.grade?.regions?.length || f.regions?.objects?.length);
    const regionHandoff = hasRegions
      ? (() => {
          const rh = planRegionHandoff(f, {
            version: f.choice,
            ...(f.regions?.binding?.baseSha256 && { baseSha256: f.regions.binding.baseSha256 }),
            ...(sourceSha256 && { sourceSha256 })
          });
          return {
            fromDraft: rh.fromDraft,
            standaloneTiffRequired: rh.lightroom.standaloneTiffRequired,
            recommendedDelivery: rh.lightroom.recommendedDelivery,
            objects: rh.lightroom.objects
          };
        })()
      : null;

    const skipped = skipUnmergeable && Boolean(warning);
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
      ...(chosen?.qa?.grade?.regions?.length
        ? {localGradeScope:'regions',localRegionCount:chosen.qa.grade.regions.length}
        : (hasGrade && chosen?.qa?.grade?.mask?.scope && {localGradeScope:chosen.qa.grade.mask.scope})),
      ...(regionHandoff && { regionHandoff }),
      gradeKeys,
      ...(hasGrade && { params: gradeParams }),
      ...(sourceSha256 && { sourceSha256 }),
      ...(versionSha256 && { versionSha256 }),
      hasExistingXmp: Boolean(adjacent),
      ...(adjacent && {existingXmpStatus:adjacent.status}),
      ...(existingXmpSha256 && { existingXmpSha256 }),
      ...(warning && { warning }),
      conflicts,
      ...(skipped ? {skipped:true} : {xmpSha256:sha256Text(xml), ...(includeXml && {xml})})
    });
  }

  if (selection !== selectionDigest(project,markFilter)) throw staleReview();
  // Hash the same public summary independently of whether XML is requested.
  const planDigest = computeHash ? sha256Text(JSON.stringify([
    selection,markFilter,includeLabel,mergeExisting,checkAdjacent,skipUnmergeable,
    items.map(({xml,...item})=>item)
  ])) : undefined;
  return {
    projectId: project.id,
    planDigest,
    blocked: warningCount > 0 && (!skipUnmergeable || warningCount === items.length),
    skipUnmergeable,
    skippedCount: skipUnmergeable ? warningCount : 0,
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
  if (options.planDigest !== undefined && (options.planDigest !== plan.planDigest || plan.blocked)) throw staleReview();
  if (plan.total === plan.skippedCount) throw Error('没有可导出的照片 / No frames matched for Lightroom XMP export');

  await mkdir(outDir);
  const manifestItems = [];
  const skipped = [];
  const framesById = new Map(project.items.map(f => [f.id, f]));
  const includeRegionTiffs = options.includeRegionTiffs === true;
  let tiffDirCreated = false;
  let standaloneTiffCount = 0;
  for (const item of plan.items) {
    if (item.skipped) {
      const {frame,sidecarName,warning,existingXmpStatus}=item;
      skipped.push({frame,sidecarName,warning,existingXmpStatus});
      continue;
    }
    const file = join(outDir, item.sidecarName);
    await writeFile(file, item.xml, { encoding: 'utf8', flag: 'wx' });
    const verifiedSha = await hash(file);
    if (verifiedSha !== item.xmpSha256) throw Error(`XMP 写入校验失败: ${item.sidecarName}`);
    let standaloneTiff = null;
    if (includeRegionTiffs && item.regionHandoff?.standaloneTiffRequired) {
      const frameObj = framesById.get(item.frame);
      const srcTiff = frameObj?.versions && Object.hasOwn(frameObj.versions, frameObj.choice)
        ? frameObj.versions[frameObj.choice]?.file
        : null;
      if (srcTiff) {
        const srcSt = await lstat(srcTiff);
        if (srcSt.isSymbolicLink() || !srcSt.isFile()) {
          throw Error(`无效的 16-bit TIFF 来源: ${sanitizeSidecarStem(parse(frameObj.name).name)}`);
        }
        if (!tiffDirCreated) {
          await mkdir(join(outDir, 'tiffs'));
          tiffDirCreated = true;
        }
        const tiffName = `${sanitizeSidecarStem(parse(frameObj.name).name)}-local-16bit.tif`;
        const dstTiff = join(outDir, 'tiffs', tiffName);
        await checkTiff(srcTiff);
        const expectedTiffSha = await hash(srcTiff);
        await copyFile(srcTiff, dstTiff, fsConstants.COPYFILE_EXCL);
        const verifiedTiffSha = await hash(dstTiff);
        if (verifiedTiffSha !== expectedTiffSha ||
            (item.versionSha256 && verifiedTiffSha !== item.versionSha256)) {
          throw Error(`16-bit TIFF 写入校验失败: ${tiffName}`);
        }
        standaloneTiff = { file: `tiffs/${tiffName}`, sha256: verifiedTiffSha, rendered: !item.regionHandoff.fromDraft };
        standaloneTiffCount++;
      }
    }
    const { xml, params, ...summary } = item;
    manifestItems.push({ ...summary, xmpSha256: verifiedSha, ...(standaloneTiff && { standaloneTiff }) });
  }

  if (includeRegionTiffs) {
    const readme = [
      'ShibaRAW Region Handoff Notes',
      '=============================',
      '',
      'XMP sidecar files carry ONLY global tone parameters, ratings, pick flags, and labels.',
      'Local region edits (polygon masks, local tone parameters, local denoise/detail refinement,',
      'and immutable lock-region protection) cannot be represented faithfully as global XMP tags.',
      '',
      standaloneTiffCount
        ? `Standalone 16-bit TIFF deliverables were copied to tiffs/ (${standaloneTiffCount} file(s)) for accurate local-edit handoff.`
        : 'No standalone 16-bit TIFF files were copied for this batch.'
    ].join('\n') + '\n';
    await writeFile(join(outDir, 'README-handoff.txt'), readme, { encoding: 'utf8', flag: 'wx' });
  }

  const manifest = {
    format: 'ShibaRAW-sidecar-sync',
    planDigest: plan.planDigest,
    version: 1,
    created: new Date().toISOString(),
    projectName: plan.projectName,
    genre: plan.genre,
    mark: plan.mark,
    includeLabel: plan.includeLabel,
    mergeExisting: plan.mergeExisting,
    count: manifestItems.length,
    withGrade: manifestItems.filter(item=>item.hasGrade).length,
    withRating: manifestItems.filter(item=>item.stars>0).length,
    existingCount: manifestItems.filter(item=>item.hasExistingXmp).length,
    ...(skipped.length && {skipped}),
    conflictCount: plan.conflictCount,
    ...(plan.warningCount && { warningCount: plan.warningCount }),
    note: 'Isolated non-destructive Lightroom XMP Sidecar batch. Review conflicts before copying beside RAW files or importing via lightroom-mcp.',
    ...(includeRegionTiffs && { standaloneTiffCount }),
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
