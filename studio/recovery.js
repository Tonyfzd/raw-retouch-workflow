import sharp from 'sharp';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { rawPreview, isRaw } from '../src/raw.js';
import {
  MAX_RAW_BYTES, assertSourceUnchanged, canConvertDng, checkDngContainer,
  convertCopyToDng, sameFrameMeta, sameSensorDims, snapshotSourceAndXmp
} from '../src/raw-bridge.js';
import { guard, hash, processFrame } from './process.js';

export const canConvert = canConvertDng;
export const eligible = (f, j) => !!f?.analysis && !f.versions.original && isRaw(f.source) &&
  extname(f.source).toLowerCase() !== '.dng' && j?.status === 'failed' && j.engine === 'original' &&
  j.type === 'version' && j.code === 'RAW_DECODE';

async function originals(f) {
  await guard(f);
  return snapshotSourceAndXmp(f.source);
}

async function checkOriginals(f, sums) {
  await guard(f);
  await assertSourceUnchanged(f.source, sums);
}

export const sameFrame = sameFrameMeta;

// A small RGB comparison flags tonal differences, not identity or accuracy.
export async function toneWarning(a, b) {
  const mean = async path => sharp(path).resize(1, 1, { fit: 'fill' }).removeAlpha().raw().toBuffer();
  const [x, y] = await Promise.all([mean(a), mean(b)]);
  const deltas = [0, 1, 2].map(i => x[i] - y[i]);
  return Math.abs(deltas[0] * 0.21 + deltas[1] * 0.72 + deltas[2] * 0.07) > 15 ||
    Math.max(...deltas) - Math.min(...deltas) > 12;
}

export async function stageDng(f, projectDir, upload) {
  const id = randomUUID(), dir = join(projectDir, id);
  const sums = await originals(f);
  await mkdir(dir);
  let file;
  if (upload) {
    const size = Number(upload.headers['content-length']);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_RAW_BYTES) throw Error('DNG size');
    file = join(dir, 'input.dng');
    await pipeline(upload, createWriteStream(file, { flags: 'wx' }));
  } else {
    file = await convertCopyToDng(f.source, dir, sums[0]);
  }
  const st = await checkDngContainer(file);
  const sha = await hash(file);
  if (sha === sums[0]) throw Error('Same file');
  const { data: { camera, exif, sensor } } = await rawPreview(file);
  const sourceSize = f.sensor ?? (await rawPreview(f.source)).data.sensor;
  if (!sameFrame(f, camera, exif, f.width, f.height) || !sameSensorDims(sourceSize, sensor)) {
    throw Error('Frame mismatch');
  }
  const version = await processFrame(
    { ...f, source: file, size: st.size, time: st.mtimeMs },
    { type: 'version', engine: 'original', referencePreview: f.preview || null },
    join(dir, 'develop')
  );
  const { width, height } = version.qa;
  if (!sameFrame(f, camera, exif, width, height)) throw Error('Aspect mismatch');
  await checkOriginals(f, sums);
  if (await hash(file) !== sha) throw Error('DNG changed');
  return {
    info: {
      id, camera, time: exif.time, width, height,
      toneWarning: await toneWarning(f.preview, version.preview),
      method: upload ? 'manual' : 'adobe'
    },
    file, sha, sums, version,
    output: await hash(version.file),
    preview: await hash(version.preview)
  };
}

export async function verifyDng(f, c) {
  await checkOriginals(f, c.sums);
  if (await hash(c.file) !== c.sha || await hash(c.version.file) !== c.output ||
      await hash(c.version.preview) !== c.preview) throw Error('DNG changed');
}
