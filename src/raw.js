import { Worker } from 'node:worker_threads';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, parse, extname } from 'node:path';
import sharp from 'sharp';
import { page } from './review.js';
import { matchCameraLook } from './raw-color.js';
import { readSrgb16Raw, writeSrgb16Tiff } from './icc16.js';
import {
  assertSourceUnchanged, canBridgeRaw, canConvertDng, convertCopyToDng,
  decodeCopyWithLibRawCli, nativeLibRawBinary, sameFrameMeta, sameSensorDims,
  sha256File, snapshotSourceAndXmp
} from './raw-bridge.js';

export const formats = {
  Nikon: ['nef', 'nrw'], Canon: ['cr2', 'cr3', 'crw'], Sony: ['arw', 'sr2', 'srf'],
  Fujifilm: ['raf'], 'OM System / Olympus': ['orf'], Panasonic: ['rw2', 'raw'],
  Pentax: ['pef'], Leica: ['rwl'], Hasselblad: ['3fr', 'fff'], 'Phase One': ['iiq'],
  Samsung: ['srw'], Sigma: ['x3f'], 'Minolta': ['mrw'], DNG: ['dng']
};
const suffixes = new Set(Object.values(formats).flat());
export const isRaw = file => suffixes.has(extname(file).slice(1).toLowerCase());

function decode(file, preview, opts = {}) {
  return new Promise((accept, reject) => {
    const worker = new Worker(new URL('./decode-worker.js', import.meta.url), {
      workerData: {
        file,
        preview,
        noAutoBright: Boolean(opts.noAutoBright),
        wantPreview: Boolean(opts.wantPreview),
        hasExternalRef: Boolean(opts.hasExternalRef)
      },
      stdout: true, stderr: true, execArgv: []
    });
    // Do not let third-party codec output corrupt the MCP stdio stream.
    worker.stdout.resume();
    worker.stderr.resume();
    const timer = setTimeout(() => {
      reject(Object.assign(Error('RAW 解码超时'), { code: 'RAW_TIMEOUT' }));
      worker.terminate();
    }, 120000);
    let response;
    worker.once('message', msg => {
      clearTimeout(timer);
      // Release the decoder's WASM heap before libvips starts encoding the TIFF.
      response = msg;
      worker.terminate().catch(reject);
    });
    worker.once('error', err => { clearTimeout(timer); reject(err); });
    worker.once('exit', code => {
      clearTimeout(timer);
      if (response?.error) {
        return reject(Object.assign(Error(response.error), {
          code: response.code,
          ...(response.detail && { detail: response.detail }),
          ...(response.compression != null && { compression: response.compression })
        }));
      }
      if (response) return accept(response);
      reject(Object.assign(Error('解码器已退出 ' + code), { code: 'RAW_WORKER' }));
    });
  });
}

function rgb({ data, width, height }) {
  return sharp(data, { raw: { width, height, channels: 3 } });
}

async function saveDeveloped(file, out, pixels16, width, height, meta) {
  let cameraMatch = { applied: false, reason: 'disabled' };
  const colorProfile = meta.colorProfile ?? 'camera';
  if (colorProfile === 'camera' && meta.refInput) {
    cameraMatch = await matchCameraLook(pixels16, width, height, meta.refInput, { flip: meta.refFlip });
  } else if (colorProfile === 'camera') {
    cameraMatch = { applied: false, reason: 'no-preview' };
  }
  // A JPEG thumbnail is never used as pixel output for a TIFF.
  await writeSrgb16Tiff(pixels16, width, height, join(out, 'frame.tif'));
  const info = {
    source: parse(file).base,
    camera: meta.camera,
    width,
    height,
    decoder: meta.decoder,
    bits: 16,
    colorProfile,
    cameraMatch,
    ...(meta.rawCompression && { rawCompression: meta.rawCompression.code }),
    ...(meta.recovery && { recovery: meta.recovery })
  };
  await writeFile(join(out, 'develop.json'), JSON.stringify(info, null, 2));
  return info;
}

async function developViaBridge(file, out, colorProfile, externalRef) {
  const sums = await snapshotSourceAndXmp(file);
  const prev = await rawPreview(file);
  let refBuf = externalRef;
  let origW, origH;
  if (!refBuf && prev.data.kind === 'embedded') {
    const rendered = await prev.image.jpeg({ quality: 96 }).toBuffer({ resolveWithObject: true });
    refBuf = rendered.data;
    origW = rendered.info.width;
    origH = rendered.info.height;
  } else {
    const refMeta = await prev.image.clone().metadata();
    const hasExifOrient = Boolean(refMeta.orientation && refMeta.orientation !== 1);
    const rotated = prev.data.kind === 'embedded' && !hasExifOrient &&
      refMeta.width >= refMeta.height && (prev.data.flip === 5 || prev.data.flip === 6);
    origW = hasExifOrient ? (refMeta.autoOrient?.width ?? refMeta.width) : (rotated ? refMeta.height : refMeta.width);
    origH = hasExifOrient ? (refMeta.autoOrient?.height ?? refMeta.height) : (rotated ? refMeta.width : refMeta.height);
  }
  const origRef = {
    camera: prev.data.camera,
    exif: prev.data.exif,
    width: origW,
    height: origH
  };
  const workDir = await mkdtemp(join(out, '.bridge-'));
  try {
    // 1. Prefer user-configured native LibRaw 0.22+ (dcraw_emu) when available.
    if (nativeLibRawBinary()) {
      const tifFile = await decodeCopyWithLibRawCli(file, workDir, sums[0], colorProfile === 'camera' && Boolean(refBuf));
      const { pixels, width, height, channels } = await readSrgb16Raw(tifFile);
      if (channels !== 3) throw Error('原生 LibRaw 未返回 3 通道 16 位 RGB');
      if (!sameFrameMeta(origRef, prev.data.camera, prev.data.exif, width, height)) {
        throw Error('桥接输出画幅与原片不符');
      }
      await assertSourceUnchanged(file, sums);
      return await saveDeveloped(file, out, pixels, width, height, {
        camera: prev.data.camera,
        decoder: 'libraw-cli',
        colorProfile,
        rawCompression: prev.data.rawCompression,
        refInput: refBuf,
        refFlip: 0,
        recovery: { method: 'libraw-cli', sourceSha256: sums[0], at: Date.now() }
      });
    }

    // 2. Otherwise bridge safely via isolated Adobe DNG Converter lossless DNG copy.
    if (!canConvertDng()) throw Error('Missing converter');
    const dngFile = await convertCopyToDng(file, workDir, sums[0]);
    const dngSha = await sha256File(dngFile);
    const { data: dngMeta } = await rawPreview(dngFile);
    if (!sameFrameMeta(origRef, dngMeta.camera, dngMeta.exif, origRef.width, origRef.height) ||
        !sameSensorDims(prev.data.sensor, dngMeta.sensor)) {
      throw Error('Frame mismatch');
    }
    const decoded = await decode(dngFile, false, {
      noAutoBright: colorProfile === 'camera',
      wantPreview: colorProfile === 'camera' && !refBuf,
      hasExternalRef: Boolean(refBuf)
    });
    if (!sameFrameMeta(origRef, decoded.camera, decoded.exif ?? dngMeta.exif, decoded.width, decoded.height)) {
      throw Error('Aspect mismatch');
    }
    await assertSourceUnchanged(file, sums);
    if (await sha256File(dngFile) !== dngSha) throw Error('DNG changed');
    return await saveDeveloped(file, out, decoded.data, decoded.width, decoded.height, {
      camera: decoded.camera || prev.data.camera,
      decoder: 'adobe-dng+libraw-wasm',
      colorProfile,
      rawCompression: prev.data.rawCompression,
      refInput: refBuf || decoded.embeddedPreview || null,
      refFlip: refBuf ? 0 : decoded.flip,
      recovery: { method: 'auto-adobe', sourceSha256: sums[0], dngSha256: dngSha, at: Date.now() }
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function develop(file, out, opts = {}) {
  if (!isRaw(file)) throw Error('未登记的 RAW 后缀');
  const colorProfile = opts.colorProfile ?? 'camera';
  const bridge = opts.bridge ?? 'off';
  const externalRef = opts.referencePreview ?? null;
  try {
    const result = await decode(file, false, {
      noAutoBright: colorProfile === 'camera',
      wantPreview: colorProfile === 'camera' && !externalRef,
      hasExternalRef: Boolean(externalRef)
    });
    return await saveDeveloped(file, out, result.data, result.width, result.height, {
      camera: result.camera,
      decoder: 'libraw-wasm',
      colorProfile,
      rawCompression: result.rawCompression,
      refInput: externalRef || result.embeddedPreview || null,
      refFlip: externalRef ? 0 : result.flip
    });
  } catch (error) {
    const allowBridge = bridge === 'auto' && error?.code === 'RAW_DECODE' &&
      extname(file).toLowerCase() !== '.dng' && canBridgeRaw();
    if (!allowBridge) throw error;
    try {
      return await developViaBridge(file, out, colorProfile, externalRef);
    } catch {
      // Preserve the original RAW_DECODE error code so manual recovery stays available.
      throw error;
    }
  }
}

export async function rawPreview(file) {
  const data = await decode(file, true);
  if (data.kind !== 'embedded') return { data, image: rgb(data) };
  const image = sharp(data.data);
  const meta = await image.metadata();
  if (meta.orientation && meta.orientation !== 1) image.autoOrient();
  else if (meta.width >= meta.height && [3, 5, 6].includes(data.flip)) {
    image.rotate(({ 3: 180, 5: 270, 6: 90 })[data.flip]);
  }
  return { data, image };
}

export async function rawSheet(folder, out) {
  const entries = await readdir(folder, { withFileTypes: true });
  const candidates = entries.filter(e => e.isFile() && isRaw(e.name))
    .map(e => e.name).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!candidates.length) throw Error('未发现已登记的 RAW 文件，请按单个源目录操作');
  const grouped = new Map(), cards = [], skipped = [];
  for (const file of candidates) {
    const key = parse(file).name.normalize('NFC').toLowerCase();
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(file);
  }
  for (const group of grouped.values()) {
    if (group.length !== 1) {
      skipped.push({ files: group, reason: '同主名冲突，请分目录核对' });
      continue;
    }
    const [file] = group;
    try {
      const { data, image } = await rawPreview(join(folder, file));
      const thumb = cards.length + '.jpg';
      await image.resize({ width: 1400, height: 1400, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 92 }).toFile(join(out, thumb));
      cards.push({ file, stem: parse(file).name, thumb, camera: data.camera, kind: data.kind });
    } catch (error) {
      skipped.push({ files: group, reason: error.message });
    }
  }
  const report = { total: candidates.length, ready: cards.length, skipped, cards };
  await writeFile(join(out, 'manifest.json'), JSON.stringify(report, null, 2));
  if (!cards.length) throw Error('无可用预览，请检查 manifest.json，或从 Lightroom 导出 JPEG 预览');
  await page(out, 'cull', cards);
}
