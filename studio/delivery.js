// studio/delivery.js
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { z } from 'zod';
import { BRAND_IDS, cleanLabel } from './ui/brands.js';
import { renderJpeg } from './frame.js';
import { hash } from './process.js';

const SNAP_KEYS = ['id', 'name', 'filename', 'engine', 'ready', 'sha256', 'sourceSha256', 'width', 'height'];
const sizeOrder = (a, b) => (a === 0 ? -1 : b === 0 ? 1 : b - a);
const normRow = (r) => SNAP_KEYS.map((k) => r?.[k] ?? null);
const isSha256 = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v);
// A queue snapshot may outlive the approved export. Never invalidate a newer selection.
async function verifyInputs({ frame, row, readyFile, srcFile }) {
  const out = frame.delivery;
  if (out?.sha256 !== row.sha256 || out?.sourceSha256 !== row.sourceSha256) {
    throw new Error(`delivery snapshot changed: ${row.id}`);
  }
  for (const [file, expected] of [[readyFile, row.sha256], [srcFile, row.sourceSha256]]) {
    if (!file || await hash(file).catch(() => null) !== expected) {
      if (frame.delivery === out) out.time = -1;
      throw new Error(`版本或预览已变化，请重新导出 / Re-export frame ${row.id}`);
    }
  }
}

export const WATERMARK_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left', 'bottom-center'];

const watermarkSchema = z.object({
  id: z.uuid(),
  position: z.enum(WATERMARK_POSITIONS).default('bottom-right'),
  scale: z.number().int().min(6).max(40).default(18),
  opacity: z.number().int().min(10).max(100).default(80),
}).strict();

const deliverySchema = z.object({
  sizes: z.array(z.union([z.literal(0), z.literal(3840), z.literal(2048), z.literal(1080)]))
    .min(1).max(4)
    .refine((a) => new Set(a).size === a.length, 'duplicate sizes'),
  border: z.boolean(),
  info: z.boolean(),
  brandIcon: z.enum(BRAND_IDS).optional().default('auto'),
  cameraLabel: z.string().max(64).optional().default(''),
  watermark: watermarkSchema.nullable().optional().default(null),
}).strict().refine((v) => !v.info || v.border, 'info requires border');

export function validateDelivery(input) {
  const d = deliverySchema.parse(input);
  const out = {
    sizes: [...d.sizes].sort(sizeOrder),
    border: d.border,
    info: d.info,
    brandIcon: d.info ? d.brandIcon : 'auto',
    cameraLabel: d.info ? cleanLabel(d.cameraLabel, 64) : '',
    watermark: d.watermark ? { ...d.watermark } : null,
  };
  return out;
}

function assertSnapshot(book, p, snap) {
  if (!Array.isArray(snap) || !snap.length) throw new Error('empty delivery snapshot');
  const curr = book.inventory(p);
  if (!Array.isArray(curr) || curr.length !== snap.length) throw new Error('selection changed');
  const seen = new Set();
  for (let i = 0; i < snap.length; i++) {
    const a = normRow(snap[i]), b = normRow(curr[i]);
    if (a.some((v, j) => v !== b[j])) throw new Error(`snapshot mismatch at index ${i}`);
    const row = curr[i];
    if (!row?.id || seen.has(row.id)) throw new Error('invalid or duplicate frame id');
    if (!row.ready || !row.engine || !isSha256(row.sha256) || !isSha256(row.sourceSha256)) {
      throw new Error(`frame not ready: ${row.id}`);
    }
    seen.add(row.id);
  }
  return curr;
}

async function resolvePlan(p, rows) {
  const byId = new Map((p?.items ?? []).map((it) => [it.id, it]));
  const plan = [];
  for (const row of rows) {
    const frame = byId.get(row.id);
    if (!frame) throw new Error(`missing frame: ${row.id}`);
    const readyFile = frame.delivery?.file;
    const srcFile = frame.versions?.[row.engine]?.file;
    const item = { row, frame, readyFile, srcFile };
    await verifyInputs(item);
    const sm = await sharp(srcFile, { failOn: 'error' }).metadata();
    const rot = (sm.orientation ?? 1) >= 5;
    const srcW = rot ? sm.height : sm.width;
    const srcH = rot ? sm.width : sm.height;
    if (!srcW || !srcH || srcW !== row.width || srcH !== row.height) throw Error('Version size changed');
    plan.push({ ...item, srcW, srcH });
  }
  return plan;
}

async function verifyJpeg(outPath, srcW, srcH, longEdge) {
  const img = sharp(outPath, { failOn: 'error' });
  const m = await img.metadata();
  if (m.format !== 'jpeg' || !m.width || !m.height) throw new Error('invalid jpeg output');
  await img.clone().stats();
  const srcLong = Math.max(srcW, srcH);
  const expLong = longEdge === 0 ? srcLong : Math.min(longEdge, srcLong);
  const scale = expLong / srcLong;
  if (m.width !== Math.max(1, Math.round(srcW * scale)) || m.height !== Math.max(1, Math.round(srcH * scale)))
    throw Error('Unexpected JPEG dimensions');
  const icc = Buffer.isBuffer(m.icc) ? m.icc.toString('latin1').replace(/\0/g, '') : '';
  if (m.space !== 'srgb' || !icc || !/srgb|iec61966/i.test(icc)) throw new Error('missing sRGB ICC');
  if (m.exif?.length || m.xmp?.length || m.iptc?.length || m.xmpAsString) throw new Error('metadata not stripped');
  const [{ size: bytes }, sha256] = await Promise.all([fs.stat(outPath), hash(outPath)]);
  if (!bytes || !/^[a-f0-9]{64}$/i.test(String(sha256))) throw new Error('invalid jpeg sha256');
  return { width: m.width, height: m.height, bytes, sha256 };
}

export async function deliverBatch(book, p, job, dir) {
  if (!dir || typeof dir !== 'string') throw new Error('delivery dir required');
  const options = validateDelivery(job?.options);
  const rows = assertSnapshot(book, p, job?.snapshot);
  const plan = await resolvePlan(p, rows);
  const wmAsset = options.watermark ? book.watermarks.get(options.watermark.id) : null;
  const renderWatermark = wmAsset
    ? { file: wmAsset.file, position: options.watermark.position, scale: options.watermark.scale, opacity: options.watermark.opacity }
    : null;

  const render = book?.renderDelivery || renderJpeg;
  await fs.mkdir(dir);
  try {
    const pad = Math.max(4, String(plan.length).length);
    const files = [];
    for (const size of options.sizes) {
      const sub = size === 0 ? 'full' : String(size);
      const subDir = path.join(dir, sub);
      await fs.mkdir(subDir);
      for (let i = 0; i < plan.length; i++) {
        const { frame, srcFile, srcW, srcH } = plan[i];
        const name = `${String(i + 1).padStart(pad, '0')}.jpg`;
        const outPath = path.join(subDir, name);
        await render(srcFile, outPath, frame, {
          longEdge: size,
          border: options.border,
          info: options.info,
          brandIcon: options.brandIcon,
          cameraLabel: options.cameraLabel,
          watermark: renderWatermark,
        });
        const v = await verifyJpeg(outPath, srcW, srcH, size);
        files.push({
          file: `${sub}/${name}`,
          size,
          width: v.width,
          height: v.height,
          bytes: v.bytes,
          sha256: v.sha256,
          colorSpace: 'srgb',
          stripped: true,
        });
      }
    }
    for (const item of plan) await verifyInputs(item);
    assertSnapshot(book, p, job.snapshot);
    if (wmAsset && (await hash(wmAsset.file)) !== wmAsset.sha256) {
      throw Error('Watermark changed during delivery');
    }
    for (const file of files) {
      if (await hash(path.join(dir, file.file)) !== file.sha256) throw Error('Output hash mismatch');
    }
    const created = Date.now();
    // Keep manifest privacy-clean: never store local file paths or original watermark filenames.
    const manifestOptions = {
      sizes: options.sizes,
      border: options.border,
      info: options.info,
      ...(options.info && options.brandIcon !== 'auto' ? { brandIcon: options.brandIcon } : {}),
      ...(options.info && options.cameraLabel ? { cameraLabel: options.cameraLabel } : {}),
      ...(wmAsset
        ? {
            watermark: {
              position: options.watermark.position,
              scale: options.watermark.scale,
              opacity: options.watermark.opacity,
              sha256: wmAsset.sha256,
            },
          }
        : {}),
    };
    const manifest = { version: 1, created, count: plan.length, totalFiles: files.length, options: manifestOptions, files };
    const manifestPath = path.join(dir, 'manifest.json');
    await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const manifestSha256 = await hash(manifestPath);
    assertSnapshot(book, p, job.snapshot);
    const batch = { dir, count: plan.length, totalFiles: files.length, created, options: manifestOptions, manifestSha256 };
    (p.batches ||= []).unshift(batch);
    return batch;
  } catch (err) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}
