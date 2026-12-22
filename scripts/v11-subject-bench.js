// High-pixel AI subject mask + multi-stroke protection + adaptive sharpening
// memory and timing benchmark (isolated child process per sample for accurate maxRSS).
// Usage: node scripts/v11-subject-bench.js [--strength 2] [--cleanup] file1 ...
import { execFile } from 'node:child_process';
import { mkdir, writeFile, realpath, lstat, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import sharp from 'sharp';
import { processFrame, hash } from '../studio/process.js';
import { protectRegion } from '../studio/protect.js';
import { installed } from '../subject/model.js';
import { memorySummary } from './report-metrics.js';

const execFileAsync = promisify(execFile);

const maxRssMiB = () => memorySummary().peakRssMB;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    strength: { type: 'string', default: '2' },
    cleanup: { type: 'boolean', default: false },
    worker: { type: 'boolean', default: false },
    out: { type: 'string', default: '' },
    stage: { type: 'string', default: 'all' },
  },
});

const strength = Number(values.strength);
if (!/^[012]$/.test(values.strength)) throw Error('strength must be 0, 1, or 2');

if (values.worker) {
  if (!values.out || !['prep','protect'].includes(values.stage) ||
      positionals.length !== (values.stage==='prep'?1:2)) throw Error('Invalid benchmark stage');
  const source = await realpath(positionals[0]);
  const workDir = values.out;
  // Never reuse a directory that may already contain an input or a previous run.
  await mkdir(workDir);

  if (values.stage === 'prep') {
    const st = await lstat(source);
    const f = { source, time: st.mtimeMs, size: st.size, versions: {} };
    const tScan = performance.now();
    Object.assign(f, await processFrame(f, { type: 'scan' }, join(workDir, 'scan')));
    const scanMs = Math.round(performance.now() - tScan);
    const tDev = performance.now();
    const base = await processFrame(f, { type: 'version', engine: 'original' }, join(workDir, 'original'));
    const devMs = Math.round(performance.now() - tDev);
    f.versions.original = base;
    const tDen = performance.now();
    const clean = await processFrame(f, { type: 'version', engine: 'median' }, join(workDir, 'clean'));
    const denMs = Math.round(performance.now() - tDen);
    console.log(JSON.stringify({
      camera: f.camera, width: base.qa.width, height: base.qa.height,
      mp: Math.round(base.qa.width * base.qa.height / 1e5) / 10,
      scanMs, devMs, denMs, prepPeakMiB: maxRssMiB(),
      baseFile: base.file, cleanFile: clean.file,
    }));
  } else if (values.stage === 'protect') {
    const baseFile = source;
    const cleanFile = positionals[1];
    const outFile = join(workDir, 'protected.tif');
    const t0 = performance.now();
    const subject = await protectRegion(baseFile, cleanFile, outFile, {
      mode: 'subject',
      strength,
      regions: [
        { center: [0.22, 0.28], radius: 0.1, op: 'add' },
        { center: [0.85, 0.85], radius: 0.12, op: 'subtract' },
      ],
    });
    const protectMs = Math.round(performance.now() - t0);
    const m = await sharp(outFile).metadata();
    const icc = Buffer.isBuffer(m.icc) ? m.icc.toString('latin1').replace(/\0/g, '') : '';
    const specOk = m.format === 'tiff' && m.depth === 'ushort' && m.channels === 3 &&
      m.space === 'rgb16' && /srgb|iec61966/i.test(icc);
    console.log(JSON.stringify({
      protectMs,
      protectPeakMiB: maxRssMiB(),
      rssNowMiB: Math.round(process.memoryUsage().rss / 1048576),
      coverage: subject?.coverage ?? null,
      width: m.width, height: m.height, specOk,
    }));
  }
} else {
  await benchmark();
}

async function benchmark() {
  if (!installed()) throw Error('Run npm run setup:subject first');
  if (!positionals.length) {
    throw Error('Usage: node scripts/v11-subject-bench.js [--strength 2] [--cleanup] file1 ...');
  }

  const workRoot = resolve(import.meta.dirname, '../work');
  await mkdir(workRoot, { recursive: true });
  const runDir = join(await realpath(workRoot), 'v11-bench-' + Date.now());
  await mkdir(runDir);

  const records = [];
  let allOk = true;
  for (let i = 0; i < positionals.length; i++) {
    const src = await realpath(positionals[i]);
    const before = await hash(src);
    const sampleDir = join(runDir, 'sample-' + (i + 1));
    const prepOut = await execFileAsync(process.execPath, [
      import.meta.filename, '--worker', '--stage', 'prep', '--strength', String(strength), '--out', sampleDir, src,
    ], { maxBuffer: 10 * 1024 * 1024 });
    const prep = JSON.parse(prepOut.stdout.trim().split('\n').at(-1));

    const protDir = join(sampleDir, 'protect');
    const protOut = await execFileAsync(process.execPath, [
      import.meta.filename, '--worker', '--stage', 'protect', '--strength', String(strength), '--out', protDir,
      prep.baseFile, prep.cleanFile,
    ], { maxBuffer: 10 * 1024 * 1024 });
    const prot = JSON.parse(protOut.stdout.trim().split('\n').at(-1));

    const unchanged = before === await hash(src);
    const ok = Boolean(unchanged && prot.specOk && prot.width === prep.width && prot.height === prep.height);
    if (!ok) allOk = false;
    records.push({
      sample: basename(src),
      camera: prep.camera,
      width: prep.width,
      height: prep.height,
      mp: prep.mp,
      strength,
      developMs: prep.devMs,
      denoiseMs: prep.denMs,
      protectMs: prot.protectMs,
      prepPeakMiB: prep.prepPeakMiB,
      protectPeakMiB: prot.protectPeakMiB,
      coverage: prot.coverage,
      unchanged,
      ok,
    });
    if (values.cleanup && ok) await rm(sampleDir, { recursive: true, maxRetries: 3 });
  }

  const report = {
    ok: allOk,
    rssUnit: 'MiB',
    strength,
    maxProtectPeakMiB: Math.max(...records.map(r => r.protectPeakMiB)),
    records,
  };
  await writeFile(join(runDir, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(report, null, 2));
  console.log('Report written:', join(runDir, 'report.json'));
  if (!allOk) process.exitCode = 1;
}
