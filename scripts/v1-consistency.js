// Cross-engine 16-bit consistency & QA verification harness for ShibaRAW v1.0.
// Usage: node scripts/v1-consistency.js [--genre airshow] [--engines local,refine,median] [--cleanup] file1.tif ...
import { mkdir, writeFile, realpath, lstat, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { processFrame, hash } from '../studio/process.js';
import { engines as ALL_ENGINES } from '../studio/engines.js';
import { genres, reviewQa } from '../studio/ui/genres.js';
import { variantReview } from './report-metrics.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    genre: { type: 'string', default: 'general' },
    engines: { type: 'string', default: 'local,refine,median' },
    cleanup: { type: 'boolean', default: false },
  },
});

if (!positionals.length) {
  throw Error('Usage: node scripts/v1-consistency.js [--genre airshow] [--engines local,refine,median] [--cleanup] file ...');
}
if (!Object.hasOwn(genres, values.genre)) throw Error('Unknown genre: ' + values.genre);
const engineList = values.engines.split(',').map((s) => s.trim()).filter(Boolean);
if (!engineList.length || engineList.some((e) => e === 'original' || !ALL_ENGINES.includes(e))) {
  throw Error('Invalid engines list: ' + values.engines);
}

const workRoot = resolve(import.meta.dirname, '../work');
await mkdir(workRoot, { recursive: true });
const outDir = join(await realpath(workRoot), 'v1-consistency-' + Date.now());
await mkdir(outDir);

const frames = [];
let allOk = true;

for (let idx = 0; idx < positionals.length; idx++) {
  const source = await realpath(positionals[idx]);
  const st = await lstat(source);
  const beforeHash = await hash(source);
  const f = { source, time: st.mtimeMs, size: st.size, versions: {} };
  const frameDir = join(outDir, 'frame-' + (idx + 1));
  await mkdir(frameDir);
  const scan = await processFrame(f, { type: 'scan' }, join(frameDir, 'scan'));
  Object.assign(f, scan);
  const base = await processFrame(f, { type: 'version', engine: 'original' }, join(frameDir, 'original'));
  f.versions.original = base;
  const baseMeta = await sharp(base.file).metadata();

  const variants = [];
  for (const eng of engineList) {
    const t0 = performance.now();
    try {
      const res = await processFrame(f, { type: 'version', engine: eng }, join(frameDir, eng));
      const m = await sharp(res.file).metadata();
      const icc = Buffer.isBuffer(m.icc) ? m.icc.toString('latin1').replace(/\0/g, '') : '';
      const specOk =
        m.width === baseMeta.width &&
        m.height === baseMeta.height &&
        m.depth === 'ushort' &&
        m.space === 'rgb16' &&
        m.channels === 3 &&
        (m.pages ?? 1) === 1 &&
        /srgb|iec61966/i.test(icc);
      const review = reviewQa(values.genre, res.qa, base.qa);
      if (!specOk) allOk = false;
      variants.push({
        engine: eng,
        ok: specOk,
        ms: Math.round(performance.now() - t0),
        width: m.width,
        height: m.height,
        delta: res.qa.delta,
        retained: res.qa.retained,
        lumaNoise: res.qa.shadow?.noise ?? null,
        chromaNoise: res.qa.shadow?.chroma ?? null,
        chromaDelta: review.chromaDelta,
        denoise: res.qa.denoise,
        ...variantReview(res.qa, review),
      });
    } catch (err) {
      allOk = false;
      variants.push({ engine: eng, ok: false, error: err.message });
    }
  }

  const unchanged = beforeHash === (await hash(source));
  if (!unchanged) allOk = false;

  frames.push({
    sample: basename(source),
    genre: values.genre,
    width: baseMeta.width,
    height: baseMeta.height,
    unchanged,
    baseline: {
      mean: base.qa.shadow?.mean ?? null,
      lumaNoise: base.qa.shadow?.noise ?? null,
      chromaNoise: base.qa.shadow?.chroma ?? null,
    },
    variants,
  });

  if (values.cleanup) await rm(frameDir, { recursive: true, force: true }).catch(() => {});
}

// Technical validity and visual QA are independent. Never hide advisories on passing files.
const needsReview = !allOk || frames.some(f => f.variants.some(v => v.needsReview));
const report = { ok: allOk, needsReview, genre: values.genre, engines: engineList, frames };
await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
console.log('Report written:', join(outDir, 'report.json'));
if (!allOk) process.exitCode = 1;
